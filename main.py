"""PyChess backend: lightweight FastAPI wrapper around the Stockfish 13 UCI engine."""

from __future__ import annotations

import asyncio
import os
import re
import shutil
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

import chess
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DEFAULT_ENGINE = BASE_DIR / "stockfish_13" / "stockfish_13_win_x64.exe"

ELO_MIN = 1350
ELO_MAX = 2850
ENGINE_MOVE_DEPTH = 14

EVAL_DEPTH_DEFAULT = 11
EVAL_DEPTH_MAX = 16


def find_engine() -> Optional[str]:
    env_path = os.environ.get("STOCKFISH_PATH")
    if env_path and Path(env_path).is_file():
        return str(Path(env_path).resolve())
    if DEFAULT_ENGINE.is_file():
        return str(DEFAULT_ENGINE)
    for name in ("stockfish", "stockfish.exe", "stockfish_13_win_x64.exe"):
        found = shutil.which(name)
        if found:
            return found
    return None


class Stockfish:
    """Small async UCI driver for a single persistent Stockfish process."""

    def __init__(self, path: Optional[str]) -> None:
        self.path = path
        self.proc: Optional[asyncio.subprocess.Process] = None
        self.lock = asyncio.Lock()
        self.options: dict[str, str] = {}

    @property
    def available(self) -> bool:
        return bool(self.path and Path(self.path).is_file())

    async def _send(self, command: str) -> None:
        assert self.proc is not None and self.proc.stdin is not None
        self.proc.stdin.write((command + "\n").encode("utf-8"))
        await self.proc.stdin.drain()

    async def _readline(self, timeout: float = 10.0) -> str:
        assert self.proc is not None and self.proc.stdout is not None
        raw = await asyncio.wait_for(self.proc.stdout.readline(), timeout=timeout)
        if not raw:
            raise RuntimeError("Stockfish exited unexpectedly")
        return raw.decode("utf-8", errors="replace").strip()

    async def start(self) -> None:
        if self.proc is not None and self.proc.returncode is None:
            return
        if not self.available:
            raise RuntimeError("Stockfish executable was not found")
        self.proc = await asyncio.create_subprocess_exec(
            self.path,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        self.options = {}
        await self._send("uci")
        while True:
            if await self._readline() == "uciok":
                break
        # Keep the engine light: one thread and a small hash table.
        await self.set_options({"Threads": 1, "Hash": 16})
        await self._send("isready")
        while True:
            if await self._readline() == "readyok":
                break

    async def stop(self) -> None:
        proc = self.proc
        self.proc = None
        if proc is None or proc.returncode is not None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.write(b"quit\n")
                await proc.stdin.drain()
            await asyncio.wait_for(proc.wait(), timeout=2)
        except Exception:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass

    async def _restart(self) -> None:
        await self.stop()
        await self.start()

    async def set_options(self, wanted: dict[str, object]) -> None:
        for name, value in wanted.items():
            value_str = str(value).lower() if isinstance(value, bool) else str(value)
            if self.options.get(name) != value_str:
                await self._send(f"setoption name {name} value {value_str}")
                self.options[name] = value_str

    async def search(
        self,
        fen: str,
        *,
        skill: int = 20,
        elo: Optional[int] = None,
        depth: int = EVAL_DEPTH_DEFAULT,
        timeout: float = 20.0,
    ) -> tuple[Optional[str], Optional[tuple[str, int]]]:
        """Run a single search and return (bestmove_uci, ("cp"|"mate", value)).

        When ``elo`` is provided Stockfish's UCI_LimitStrength/UCI_Elo weakening
        is used instead of a fixed Skill Level.
        """
        async with self.lock:
            if self.proc is None or self.proc.returncode is not None:
                await self.start()
            options: dict[str, object] = {"MultiPV": 1}
            if elo is not None:
                options["Skill Level"] = 20
                options["UCI_LimitStrength"] = True
                options["UCI_Elo"] = max(ELO_MIN, min(ELO_MAX, int(elo)))
            else:
                options["UCI_LimitStrength"] = False
                options["Skill Level"] = max(0, min(20, int(skill)))
            await self.set_options(options)
            safe_fen = fen.strip().replace("\n", " ").replace("\r", " ")
            await self._send(f"position fen {safe_fen}")
            await self._send(f"go depth {max(1, int(depth))}")

            loop = asyncio.get_running_loop()
            deadline = loop.time() + timeout
            timed_out = False
            last_score: Optional[tuple[str, int]] = None
            bestmove: Optional[str] = None

            while True:
                if not timed_out and loop.time() > deadline:
                    timed_out = True
                    await self._send("stop")
                    deadline = loop.time() + 3.0
                try:
                    line = await self._readline(
                        timeout=max(0.1, min(1.0, deadline - loop.time()))
                    )
                except asyncio.TimeoutError:
                    if timed_out or loop.time() >= deadline:
                        await self._restart()
                        raise RuntimeError("Stockfish search timed out")
                    continue
                except RuntimeError:
                    await self._restart()
                    raise

                if " score " in line:
                    match = re.search(r"score (cp|mate) (-?\d+)", line)
                    if match:
                        last_score = (match.group(1), int(match.group(2)))
                if line.startswith("bestmove"):
                    parts = line.split()
                    bestmove = parts[1] if len(parts) > 1 else None
                    break
            return bestmove, last_score


ENGINE = Stockfish(find_engine())


def parse_fen(fen: str) -> chess.Board:
    try:
        board = chess.Board(fen)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid FEN: {exc}") from exc
    if not board.is_valid():
        raise HTTPException(status_code=400, detail="Invalid chess position")
    return board


def board_state(board: chess.Board) -> dict:
    legal = [move.uci() for move in board.legal_moves]
    outcome = board.outcome(claim_draw=True) if board.is_game_over(claim_draw=True) else None
    return {
        "fen": board.fen(),
        "turn": "w" if board.turn == chess.WHITE else "b",
        "legal": legal,
        "check": board.is_check(),
        "game_over": outcome is not None,
        "result": outcome.result() if outcome else "*",
        "reason": outcome.termination.name.lower() if outcome else None,
    }


async def require_engine() -> None:
    if not ENGINE.available:
        raise HTTPException(
            status_code=503,
            detail="Stockfish executable not found. Set STOCKFISH_PATH or restore stockfish_13/.",
        )
    if ENGINE.proc is None or ENGINE.proc.returncode is not None:
        try:
            await ENGINE.start()
        except Exception as exc:
            raise HTTPException(status_code=503, detail=f"Could not start Stockfish: {exc}") from exc


class FENRequest(BaseModel):
    fen: str = Field(min_length=10, max_length=200)


class MoveRequest(FENRequest):
    from_sq: str = Field(alias="from", min_length=2, max_length=2)
    to_sq: str = Field(alias="to", min_length=2, max_length=2)
    promotion: Optional[str] = Field(default=None, max_length=1)

    model_config = {"populate_by_name": True}


class EngineMoveRequest(FENRequest):
    elo: int = Field(default=2000, ge=ELO_MIN, le=ELO_MAX)


class EvalRequest(FENRequest):
    depth: int = Field(default=EVAL_DEPTH_DEFAULT, ge=1, le=EVAL_DEPTH_MAX)


@asynccontextmanager
async def lifespan(_: FastAPI):
    if ENGINE.available:
        try:
            await ENGINE.start()
        except Exception as exc:  # keep the API up; endpoints will report the error
            print(f"[PyChess] Warning: could not start Stockfish: {exc}")
    else:
        print("[PyChess] Warning: Stockfish executable not found.")
    try:
        yield
    finally:
        await ENGINE.stop()


app = FastAPI(title="PyChess", version="1.0.0", lifespan=lifespan)
if STATIC_DIR.is_dir():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/health")
async def health() -> dict:
    await require_engine()
    return {"status": "ok", "engine": "Stockfish 13", "available": True}


@app.post("/api/state")
async def get_state(req: FENRequest) -> dict:
    return board_state(parse_fen(req.fen))


@app.post("/api/move")
async def make_move(req: MoveRequest) -> dict:
    board = parse_fen(req.fen)
    if board.is_game_over(claim_draw=True):
        raise HTTPException(status_code=400, detail="The game is already over")

    promotion = req.promotion.lower() if req.promotion else None
    candidates = [
        move
        for move in board.legal_moves
        if chess.square_name(move.from_square) == req.from_sq.lower()
        and chess.square_name(move.to_square) == req.to_sq.lower()
    ]
    if not candidates:
        raise HTTPException(status_code=400, detail="Illegal move")

    if promotion:
        matching = [
            move
            for move in candidates
            if move.promotion is not None
            and chess.piece_symbol(move.promotion).lower() == promotion
        ]
        if not matching:
            raise HTTPException(status_code=400, detail="Invalid promotion piece")
        move = matching[0]
    else:
        queens = [move for move in candidates if move.promotion == chess.QUEEN]
        move = queens[0] if queens else candidates[0]

    san = board.san(move)
    board.push(move)
    state = board_state(board)
    state["move"] = {
        "from": chess.square_name(move.from_square),
        "to": chess.square_name(move.to_square),
        "promotion": chess.piece_symbol(move.promotion).lower()
        if move.promotion
        else None,
        "uci": move.uci(),
        "san": san,
    }
    return state


@app.post("/api/engine/move")
async def engine_move(req: EngineMoveRequest) -> dict:
    await require_engine()
    board = parse_fen(req.fen)
    if board.is_game_over(claim_draw=True):
        raise HTTPException(status_code=400, detail="The game is already over")

    try:
        bestmove, _ = await ENGINE.search(
            req.fen, elo=req.elo, depth=ENGINE_MOVE_DEPTH
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Engine error: {exc}") from exc

    move: Optional[chess.Move] = None
    if bestmove and bestmove != "(none)":
        try:
            candidate = chess.Move.from_uci(bestmove)
            if candidate in board.legal_moves:
                move = candidate
        except ValueError:
            move = None
    if move is None:
        move = next(iter(board.legal_moves), None)
    if move is None:
        raise HTTPException(status_code=400, detail="No legal moves available")

    san = board.san(move)
    board.push(move)
    state = board_state(board)
    state["move"] = {
        "from": chess.square_name(move.from_square),
        "to": chess.square_name(move.to_square),
        "promotion": chess.piece_symbol(move.promotion).lower()
        if move.promotion
        else None,
        "uci": move.uci(),
        "san": san,
    }
    state["elo"] = req.elo
    return state


@app.post("/api/evaluate")
async def evaluate(req: EvalRequest) -> dict:
    board = parse_fen(req.fen)

    # Terminal positions need no engine search.
    if board.is_checkmate():
        # Side to move is checkmated; mate score is from White's perspective.
        value = -1 if board.turn == chess.WHITE else 1
        return {"type": "mate", "value": value, "depth": 0}
    if board.is_game_over(claim_draw=True) or board.is_stalemate() or board.is_insufficient_material():
        return {"type": "cp", "value": 0, "depth": 0}

    await require_engine()
    try:
        _, score = await ENGINE.search(req.fen, skill=20, depth=req.depth)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Engine error: {exc}") from exc

    if score is None:
        score = ("cp", 0)
    score_type, value = score
    if board.turn == chess.BLACK:
        value = -value
    return {"type": score_type, "value": value, "depth": req.depth}

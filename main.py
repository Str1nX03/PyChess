"""PyChess backend: lightweight FastAPI wrapper around the Stockfish 13 UCI engine."""

from __future__ import annotations

import asyncio
import errno
import os
import platform
import re
import shutil
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

import chess
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import coach

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DEFAULT_ENGINE = BASE_DIR / "stockfish_13" / "stockfish_13_win_x64.exe"

ELO_MIN = 1350
ELO_MAX = 2850
ENGINE_MOVE_DEPTH = 14

EVAL_DEPTH_DEFAULT = 11
EVAL_DEPTH_MAX = 16
RECOMMEND_DEPTH_DEFAULT = 16
RECOMMEND_DEPTH_MAX = 20
RECOMMEND_PV_PLIES = 6
COACH_DEPTH_DEFAULT = 14
COACH_DEPTH_MAX = 18
PRACTICE_DEPTH_DEFAULT = 12
ANALYSIS_CACHE_MAX = 256


def _is_usable_binary(path: Path) -> bool:
    """Return True if ``path`` looks like a runnable binary for the current OS."""
    if not path.is_file():
        return False
    if os.name != "nt":
        if path.suffix.lower() == ".exe":
            return False
        if not os.access(path, os.X_OK):
            try:
                path.chmod(path.stat().st_mode | 0o111)
            except OSError:
                return False
        return os.access(path, os.X_OK)
    return True


def find_engine() -> Optional[str]:
    env_path = os.environ.get("STOCKFISH_PATH")
    if env_path:
        candidate = Path(env_path).expanduser()
        if _is_usable_binary(candidate):
            return str(candidate.resolve())

    if os.name == "nt":
        if _is_usable_binary(DEFAULT_ENGINE):
            return str(DEFAULT_ENGINE)
        for name in ("stockfish", "stockfish.exe", "stockfish_13_win_x64.exe"):
            found = shutil.which(name)
            if found:
                return found
        return None

    # On Linux/macOS, never select the bundled Windows .exe (which raises Exec format error).
    unix_candidates = [
        BASE_DIR / "stockfish_13" / "stockfish",
        BASE_DIR / "stockfish_13" / "stockfish_13_linux_x64",
        BASE_DIR / "stockfish_13" / "sf_13" / "src" / "stockfish",
        BASE_DIR / "stockfish",
        *sorted((BASE_DIR / "stockfish_13").glob("stockfish*")),
    ]
    for candidate in unix_candidates:
        if _is_usable_binary(candidate):
            return str(candidate)

    found = shutil.which("stockfish")
    if found and _is_usable_binary(Path(found)):
        return found

    for system_path in (
        Path("/usr/games/stockfish"),
        Path("/usr/local/bin/stockfish"),
        Path("/usr/bin/stockfish"),
        Path("/opt/homebrew/bin/stockfish"),
    ):
        if _is_usable_binary(system_path):
            return str(system_path)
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
        return bool(self.path and _is_usable_binary(Path(self.path)))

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
        try:
            self.proc = await asyncio.create_subprocess_exec(
                self.path,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
        except OSError as exc:
            if exc.errno == errno.ENOEXEC:
                raise RuntimeError(
                    f"Exec format error running '{self.path}' on {platform.system()} ({platform.machine()}). "
                    "Install a native Stockfish binary (e.g. `apt install stockfish`) or set STOCKFISH_PATH."
                ) from exc
            raise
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

    async def _run(
        self,
        fen: str,
        options: dict[str, object],
        depth: int,
        timeout: float,
    ) -> tuple[Optional[str], dict[int, dict]]:
        """Run one UCI search and collect the latest info line per MultiPV slot."""
        async with self.lock:
            if self.proc is None or self.proc.returncode is not None:
                await self.start()
            await self.set_options(options)
            safe_fen = fen.strip().replace("\n", " ").replace("\r", " ")
            await self._send(f"position fen {safe_fen}")
            await self._send(f"go depth {max(1, int(depth))}")

            loop = asyncio.get_running_loop()
            deadline = loop.time() + timeout
            timed_out = False
            lines: dict[int, dict] = {}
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

                if line.startswith("info "):
                    mpv_match = re.search(r"\bmultipv (\d+)", line)
                    mpv = int(mpv_match.group(1)) if mpv_match else 1
                    entry = lines.setdefault(mpv, {"type": None, "value": None, "pv": []})
                    score_match = re.search(r"\bscore (cp|mate) (-?\d+)", line)
                    if score_match:
                        entry["type"] = score_match.group(1)
                        entry["value"] = int(score_match.group(2))
                    pv_match = re.search(
                        r"\bpv ([a-h][1-8][a-h][1-8][qrbn]?(?: [a-h][1-8][a-h][1-8][qrbn]?)*)",
                        line,
                    )
                    if pv_match:
                        entry["pv"] = pv_match.group(1).split()
                elif line.startswith("bestmove"):
                    parts = line.split()
                    bestmove = parts[1] if len(parts) > 1 else None
                    break
            return bestmove, lines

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
        options: dict[str, object] = {"MultiPV": 1}
        if elo is not None:
            options["Skill Level"] = 20
            options["UCI_LimitStrength"] = True
            options["UCI_Elo"] = max(ELO_MIN, min(ELO_MAX, int(elo)))
        else:
            options["UCI_LimitStrength"] = False
            options["Skill Level"] = max(0, min(20, int(skill)))
        bestmove, lines = await self._run(fen, options, depth, timeout)
        first = lines.get(1)
        score: Optional[tuple[str, int]] = None
        if first and first["type"] is not None:
            score = (first["type"], first["value"])
        return bestmove, score

    async def analyse(
        self,
        fen: str,
        *,
        depth: int = RECOMMEND_DEPTH_DEFAULT,
        multipv: int = 3,
        timeout: float = 30.0,
    ) -> list[dict]:
        """Full-strength MultiPV analysis, returning each ranked line."""
        options: dict[str, object] = {
            "MultiPV": max(1, min(5, int(multipv))),
            "UCI_LimitStrength": False,
            "Skill Level": 20,
        }
        _, lines = await self._run(fen, options, depth, timeout)
        return [
            lines[index]
            for index in sorted(lines)
            if lines[index]["type"] is not None and lines[index]["pv"]
        ]


ENGINE = Stockfish(find_engine())
ANALYZER = Stockfish(find_engine())
ANALYSIS_CACHE: OrderedDict[tuple[str, int, int], list[dict]] = OrderedDict()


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


async def _require_stockfish(engine: Stockfish, label: str) -> None:
    if not engine.available:
        raise HTTPException(
            status_code=503,
            detail="Stockfish executable not found. Set STOCKFISH_PATH or restore stockfish_13/.",
        )
    if engine.proc is None or engine.proc.returncode is not None:
        try:
            await engine.start()
        except Exception as exc:
            raise HTTPException(
                status_code=503, detail=f"Could not start {label}: {exc}"
            ) from exc


async def require_engine() -> None:
    await _require_stockfish(ENGINE, "Stockfish")


async def require_analyzer() -> None:
    await _require_stockfish(ANALYZER, "analysis engine")


def pv_to_info(board: chess.Board, pv_ucis: list[str], max_plies: int) -> tuple[list[str], str]:
    """Convert a UCI principal variation to SAN moves and a numbered line."""
    return coach.pv_to_info(board, pv_ucis, max_plies)


def eval_label(score_type: str, value: int) -> str:
    return coach.eval_label(score_type, value)


def resolve_legal_move(
    board: chess.Board,
    *,
    from_sq: Optional[str] = None,
    to_sq: Optional[str] = None,
    promotion: Optional[str] = None,
    uci: Optional[str] = None,
) -> chess.Move:
    """Resolve and validate a legal chess.Move from UCI or square coordinates."""
    if board.is_game_over(claim_draw=True):
        raise HTTPException(status_code=400, detail="The game is already over")

    if uci:
        try:
            move = chess.Move.from_uci(uci.strip().lower())
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid UCI move") from exc
        if move not in board.legal_moves:
            raise HTTPException(status_code=400, detail="Illegal move")
        return move

    if not from_sq or not to_sq:
        raise HTTPException(status_code=400, detail="Missing move coordinates")

    promo = promotion.lower() if promotion else None
    candidates = [
        move
        for move in board.legal_moves
        if chess.square_name(move.from_square) == from_sq.lower()
        and chess.square_name(move.to_square) == to_sq.lower()
    ]
    if not candidates:
        raise HTTPException(status_code=400, detail="Illegal move")

    if promo:
        matching = [
            move
            for move in candidates
            if move.promotion is not None
            and chess.piece_symbol(move.promotion).lower() == promo
        ]
        if not matching:
            raise HTTPException(status_code=400, detail="Invalid promotion piece")
        return matching[0]

    queens = [move for move in candidates if move.promotion == chess.QUEEN]
    return queens[0] if queens else candidates[0]


async def run_cached_analysis(
    fen: str,
    *,
    depth: int,
    multipv: int,
    timeout: float = 10.0,
) -> list[dict]:
    """Run MultiPV analysis on ANALYZER with an in-memory LRU cache."""
    key = (fen.strip(), depth, multipv)
    cached = ANALYSIS_CACHE.get(key)
    if cached is not None:
        ANALYSIS_CACHE.move_to_end(key)
        return cached

    await require_analyzer()
    try:
        lines = await ANALYZER.analyse(
            fen, depth=depth, multipv=multipv, timeout=timeout
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Analysis error: {exc}") from exc

    ANALYSIS_CACHE[key] = lines
    while len(ANALYSIS_CACHE) > ANALYSIS_CACHE_MAX:
        ANALYSIS_CACHE.popitem(last=False)
    return lines


def terminal_eval(board: chess.Board) -> Optional[tuple[str, int]]:
    """Return White-perspective score if ``board`` is terminal, else None."""
    if board.is_checkmate():
        return ("mate", -1 if board.turn == chess.WHITE else 1)
    if (
        board.is_game_over(claim_draw=True)
        or board.is_stalemate()
        or board.is_insufficient_material()
    ):
        return ("cp", 0)
    return None


def build_coach_analysis(
    board_before: chess.Board,
    move: chess.Move,
    lines_before: list[dict],
    lines_after: Optional[list[dict]] = None,
) -> dict:
    """Build Coach classification and commentary from pre-computed engine lines."""
    mover = board_before.turn
    sign_before = -1 if mover == chess.BLACK else 1
    fen_before = board_before.fen()
    played_uci = move.uci()
    played_san = board_before.san(move)

    if lines_before:
        top = lines_before[0]
        eval_before = (top["type"], int(top["value"]) * sign_before)
        best_pv = list(top.get("pv") or [])
        best_uci = best_pv[0] if best_pv else None
    else:
        eval_before = ("cp", 0)
        best_pv = []
        best_uci = None

    second_eval: Optional[tuple[str, int]] = None
    if len(lines_before) > 1 and lines_before[1].get("type") is not None:
        sec = lines_before[1]
        second_eval = (sec["type"], int(sec["value"]) * sign_before)

    best_san: Optional[str] = None
    best_pv_text = ""
    if best_pv:
        best_sans, best_pv_text = pv_to_info(board_before, best_pv, RECOMMEND_PV_PLIES)
        best_san = best_sans[0] if best_sans else None

    board_after = board_before.copy(stack=False)
    board_after.push(move)
    fen_after = board_after.fen()

    term = terminal_eval(board_after)
    refutation_pv: list[str] = []
    if term is not None:
        eval_after = term
    elif lines_after:
        sign_after = -1 if board_after.turn == chess.BLACK else 1
        after_top = lines_after[0]
        eval_after = (after_top["type"], int(after_top["value"]) * sign_after)
        refutation_pv = list(after_top.get("pv") or [])
    elif played_uci == best_uci and len(best_pv) >= 2:
        eval_after = eval_before
        refutation_pv = best_pv[1:]
    else:
        eval_after = ("cp", 0)

    _, refutation_pv_text = (
        pv_to_info(board_after, refutation_pv, RECOMMEND_PV_PLIES)
        if refutation_pv
        else ([], "")
    )

    motifs, positive_notes, vulnerability_notes = coach.detect_motifs(
        board_before, move, board_after, mover
    )
    classification, wp_loss, cp_loss = coach.classify_move(
        board_before=board_before,
        move=move,
        board_after=board_after,
        mover=mover,
        played_uci=played_uci,
        best_uci=best_uci,
        eval_before=eval_before,
        eval_after=eval_after,
        second_eval=second_eval,
        refutation_pv=refutation_pv,
        motifs=motifs,
    )

    commentary = coach.build_commentary(
        board_before=board_before,
        move=move,
        board_after=board_after,
        played_san=played_san,
        classification=classification,
        eval_before=eval_before,
        eval_after=eval_after,
        best_san=best_san,
        best_pv_text=best_pv_text,
        refutation_pv=refutation_pv,
        refutation_pv_text=refutation_pv_text,
        motifs=motifs,
        positive_notes=positive_notes,
        vulnerability_notes=vulnerability_notes,
    )

    meta = coach.CLASSIFICATION_META[classification]
    return {
        "fen_before": fen_before,
        "fen_after": fen_after,
        "turn": "w" if mover == chess.WHITE else "b",
        "move": {
            "from": chess.square_name(move.from_square),
            "to": chess.square_name(move.to_square),
            "promotion": chess.piece_symbol(move.promotion).lower()
            if move.promotion
            else None,
            "uci": played_uci,
            "san": played_san,
        },
        "classification": classification,
        "label": meta["label"],
        "symbol": meta["symbol"],
        "wp_loss": round(wp_loss, 4),
        "cp_loss": cp_loss,
        "eval_before": {
            "type": eval_before[0],
            "value": eval_before[1],
            "label": eval_label(eval_before[0], eval_before[1]),
        },
        "eval_after": {
            "type": eval_after[0],
            "value": eval_after[1],
            "label": eval_label(eval_after[0], eval_after[1]),
        },
        "best_move": {
            "uci": best_uci,
            "san": best_san,
            "from": best_uci[:2],
            "to": best_uci[2:4],
            "promotion": best_uci[4:5] or None,
        }
        if best_uci
        else None,
        "motifs": motifs,
        "headline": commentary["headline"],
        "explanation": commentary["explanation"],
        "line_label": commentary["line_label"],
        "line_text": commentary["line_text"],
        "best_line": best_pv_text,
        "refutation_pv": refutation_pv,
        "state_after": board_state(board_after),
    }


async def analyze_move_with_coach(
    board_before: chess.Board,
    move: chess.Move,
    *,
    depth: int = COACH_DEPTH_DEFAULT,
) -> dict:
    """Evaluate a played move against MultiPV engine lines and generate coach commentary."""
    fen_before = board_before.fen()
    played_uci = move.uci()
    lines_before = await run_cached_analysis(
        fen_before, depth=depth, multipv=3, timeout=10.0
    )

    best_pv = list(lines_before[0].get("pv") or []) if lines_before else []
    best_uci = best_pv[0] if best_pv else None

    board_after = board_before.copy(stack=False)
    board_after.push(move)
    term = terminal_eval(board_after)

    lines_after: Optional[list[dict]] = None
    if term is None and not (played_uci == best_uci and len(best_pv) >= 2):
        lines_after = await run_cached_analysis(
            board_after.fen(),
            depth=min(depth, COACH_DEPTH_DEFAULT),
            multipv=1,
            timeout=8.0,
        )

    return build_coach_analysis(board_before, move, lines_before, lines_after)


def format_recommendations(
    board: chess.Board, lines: list[dict], depth: int
) -> dict:
    """Convert raw MultiPV engine lines into White-perspective SAN recommendations."""
    turn = "w" if board.turn == chess.WHITE else "b"
    if board.is_game_over(claim_draw=True):
        return {"moves": [], "game_over": True, "turn": turn, "depth": 0}

    sign = -1 if board.turn == chess.BLACK else 1
    recommendations: list[dict] = []
    for rank, line in enumerate(lines[:3], start=1):
        pv_ucis = line.get("pv") or []
        if not pv_ucis or line.get("type") is None or line.get("value") is None:
            continue
        sans, pv_text = pv_to_info(board, pv_ucis, RECOMMEND_PV_PLIES)
        if not sans:
            continue
        first_uci = pv_ucis[0]
        score_type = str(line["type"])
        score_value = int(line["value"]) * sign
        recommendations.append(
            {
                "rank": rank,
                "san": sans[0],
                "uci": first_uci,
                "from": first_uci[:2],
                "to": first_uci[2:4],
                "promotion": first_uci[4:5] or None,
                "score_type": score_type,
                "score_value": score_value,
                "score_label": eval_label(score_type, score_value),
                "pv": sans,
                "pv_text": pv_text,
            }
        )

    return {
        "moves": recommendations,
        "game_over": False,
        "turn": turn,
        "depth": depth,
    }


def grade_practice_analysis(
    board_before: chess.Board, analysis: dict, free_play: bool
) -> dict:
    """Grade a Coach analysis response for Practice mode and include opponent reply."""
    refutation_pv = analysis.pop("refutation_pv", [])
    mover = board_before.turn
    wp_after = coach.mover_win_prob(
        analysis["eval_after"]["type"],
        analysis["eval_after"]["value"],
        mover,
    )
    cls = analysis["classification"]
    board_after = chess.Board(analysis["fen_after"])

    passed = (
        board_after.is_checkmate()
        or cls in ("brilliant", "best", "excellent")
        or (cls == "good" and wp_after >= 0.85)
    )

    reply_move: Optional[dict] = None
    state_after_reply: Optional[dict] = None
    continue_combo = False

    if (passed or free_play) and not board_after.is_game_over(claim_draw=True):
        a_type = analysis["eval_after"]["type"]
        a_val = analysis["eval_after"]["value"]
        is_short_mate = (
            a_type == "mate"
            and ((a_val > 0 and mover == chess.WHITE) or (a_val < 0 and mover == chess.BLACK))
            and abs(a_val) <= 3
        )

        reply_uci = refutation_pv[0] if refutation_pv else None
        if reply_uci:
            try:
                reply_mv = chess.Move.from_uci(reply_uci)
                if reply_mv in board_after.legal_moves:
                    reply_san = board_after.san(reply_mv)
                    board_reply = board_after.copy(stack=False)
                    board_reply.push(reply_mv)
                    reply_move = {
                        "from": chess.square_name(reply_mv.from_square),
                        "to": chess.square_name(reply_mv.to_square),
                        "promotion": chess.piece_symbol(reply_mv.promotion).lower()
                        if reply_mv.promotion
                        else None,
                        "uci": reply_mv.uci(),
                        "san": reply_san,
                    }
                    state_after_reply = board_state(board_reply)
                    if passed and is_short_mate and not board_reply.is_game_over(claim_draw=True):
                        continue_combo = True
            except ValueError:
                pass

    return {
        **analysis,
        "passed": passed,
        "solved": passed and not continue_combo,
        "continue_combo": continue_combo,
        "reply_move": reply_move,
        "state_after_reply": state_after_reply,
    }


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


class RecommendRequest(FENRequest):
    depth: int = Field(default=RECOMMEND_DEPTH_DEFAULT, ge=8, le=RECOMMEND_DEPTH_MAX)


class CoachAnalyzeRequest(FENRequest):
    uci: Optional[str] = Field(default=None, min_length=4, max_length=5)
    from_sq: Optional[str] = Field(default=None, alias="from", min_length=2, max_length=2)
    to_sq: Optional[str] = Field(default=None, alias="to", min_length=2, max_length=2)
    promotion: Optional[str] = Field(default=None, max_length=1)
    depth: int = Field(default=COACH_DEPTH_DEFAULT, ge=8, le=COACH_DEPTH_MAX)

    model_config = {"populate_by_name": True}


class PracticeCheckRequest(FENRequest):
    from_sq: str = Field(alias="from", min_length=2, max_length=2)
    to_sq: str = Field(alias="to", min_length=2, max_length=2)
    promotion: Optional[str] = Field(default=None, max_length=1)
    depth: int = Field(default=PRACTICE_DEPTH_DEFAULT, ge=8, le=COACH_DEPTH_MAX)
    free_play: bool = False

    model_config = {"populate_by_name": True}


class PracticeWarmRequest(FENRequest):
    depth: int = Field(default=PRACTICE_DEPTH_DEFAULT, ge=8, le=COACH_DEPTH_MAX)


class EngineLinePayload(BaseModel):
    type: str = Field(pattern="^(cp|mate)$")
    value: int
    pv: list[str] = Field(default_factory=list)


class RecommendFormatRequest(FENRequest):
    lines: list[EngineLinePayload] = Field(default_factory=list)
    depth: int = Field(default=12, ge=1, le=20)


class CoachLinesRequest(FENRequest):
    uci: Optional[str] = Field(default=None, min_length=4, max_length=5)
    from_sq: Optional[str] = Field(default=None, alias="from", min_length=2, max_length=2)
    to_sq: Optional[str] = Field(default=None, alias="to", min_length=2, max_length=2)
    promotion: Optional[str] = Field(default=None, max_length=1)
    lines_before: list[EngineLinePayload] = Field(default_factory=list)
    lines_after: Optional[list[EngineLinePayload]] = None

    model_config = {"populate_by_name": True}


class PracticeLinesRequest(FENRequest):
    from_sq: str = Field(alias="from", min_length=2, max_length=2)
    to_sq: str = Field(alias="to", min_length=2, max_length=2)
    promotion: Optional[str] = Field(default=None, max_length=1)
    free_play: bool = False
    lines_before: list[EngineLinePayload] = Field(default_factory=list)
    lines_after: Optional[list[EngineLinePayload]] = None

    model_config = {"populate_by_name": True}


@asynccontextmanager
async def lifespan(_: FastAPI):
    if ENGINE.available:
        try:
            await ENGINE.start()
        except Exception as exc:  # keep the API up; endpoints will report the error
            print(f"[PyChess] Warning: could not start Stockfish: {exc}")
        try:
            await ANALYZER.start()
        except Exception as exc:
            print(f"[PyChess] Warning: could not start analysis engine: {exc}")
    else:
        print("[PyChess] Warning: Stockfish executable not found.")
    try:
        yield
    finally:
        await ENGINE.stop()
        await ANALYZER.stop()


app = FastAPI(title="PyChess", version="1.0.0", lifespan=lifespan)
if STATIC_DIR.is_dir():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/health")
async def health() -> dict:
    if ENGINE.available:
        try:
            await require_engine()
            return {
                "status": "ok",
                "engine": "Stockfish 13",
                "available": True,
                "mode": "native",
            }
        except HTTPException:
            pass
    return {
        "status": "ok",
        "engine": "Stockfish WASM",
        "available": False,
        "mode": "wasm",
    }


@app.post("/api/state")
async def get_state(req: FENRequest) -> dict:
    return board_state(parse_fen(req.fen))


@app.post("/api/move")
async def make_move(req: MoveRequest) -> dict:
    board = parse_fen(req.fen)
    move = resolve_legal_move(
        board,
        from_sq=req.from_sq,
        to_sq=req.to_sq,
        promotion=req.promotion,
    )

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


@app.post("/api/recommend")
async def recommend(req: RecommendRequest) -> dict:
    board = parse_fen(req.fen)
    if board.is_game_over(claim_draw=True):
        return format_recommendations(board, [], 0)

    lines = await run_cached_analysis(
        req.fen, depth=req.depth, multipv=3, timeout=8.0
    )
    return format_recommendations(board, lines, req.depth)


@app.post("/api/recommend/format")
async def recommend_format(req: RecommendFormatRequest) -> dict:
    board = parse_fen(req.fen)
    raw_lines = [line.model_dump() for line in req.lines]
    return format_recommendations(board, raw_lines, req.depth)


@app.post("/api/coach/analyze")
async def coach_analyze(req: CoachAnalyzeRequest) -> dict:
    board = parse_fen(req.fen)
    move = resolve_legal_move(
        board,
        from_sq=req.from_sq,
        to_sq=req.to_sq,
        promotion=req.promotion,
        uci=req.uci,
    )
    result = await analyze_move_with_coach(board, move, depth=req.depth)
    result.pop("refutation_pv", None)
    return result


@app.post("/api/coach/analyze_lines")
async def coach_analyze_lines(req: CoachLinesRequest) -> dict:
    board = parse_fen(req.fen)
    move = resolve_legal_move(
        board,
        from_sq=req.from_sq,
        to_sq=req.to_sq,
        promotion=req.promotion,
        uci=req.uci,
    )
    lines_before = [line.model_dump() for line in req.lines_before]
    lines_after = (
        [line.model_dump() for line in req.lines_after]
        if req.lines_after is not None
        else None
    )
    result = build_coach_analysis(board, move, lines_before, lines_after)
    result.pop("refutation_pv", None)
    return result


@app.get("/api/practice/drills")
async def practice_drills() -> dict:
    drills: list[dict] = []
    for drill in coach.PRACTICE_DRILLS:
        board = chess.Board(drill["fen"])
        drills.append({**drill, **board_state(board)})
    return {"drills": drills}


@app.post("/api/practice/warm")
async def practice_warm(req: PracticeWarmRequest) -> dict:
    board = parse_fen(req.fen)
    if ENGINE.available and not board.is_game_over(claim_draw=True):
        await run_cached_analysis(req.fen, depth=req.depth, multipv=3, timeout=8.0)
    return {"ok": True}


@app.post("/api/practice/check")
async def practice_check(req: PracticeCheckRequest) -> dict:
    board_before = parse_fen(req.fen)
    move = resolve_legal_move(
        board_before,
        from_sq=req.from_sq,
        to_sq=req.to_sq,
        promotion=req.promotion,
    )
    analysis = await analyze_move_with_coach(board_before, move, depth=req.depth)
    return grade_practice_analysis(board_before, analysis, req.free_play)


@app.post("/api/practice/check_lines")
async def practice_check_lines(req: PracticeLinesRequest) -> dict:
    board_before = parse_fen(req.fen)
    move = resolve_legal_move(
        board_before,
        from_sq=req.from_sq,
        to_sq=req.to_sq,
        promotion=req.promotion,
    )
    lines_before = [line.model_dump() for line in req.lines_before]
    lines_after = (
        [line.model_dump() for line in req.lines_after]
        if req.lines_after is not None
        else None
    )
    analysis = build_coach_analysis(board_before, move, lines_before, lines_after)
    return grade_practice_analysis(board_before, analysis, req.free_play)

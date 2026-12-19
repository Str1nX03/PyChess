"""Lightweight deterministic chess coach, tactical motif detector, and practice drills."""

from __future__ import annotations

import math
from typing import Optional

import chess

PIECE_VALUES: dict[chess.PieceType, int] = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
    chess.KING: 0,
}

PIECE_NAMES: dict[chess.PieceType, str] = {
    chess.PAWN: "pawn",
    chess.KNIGHT: "knight",
    chess.BISHOP: "bishop",
    chess.ROOK: "rook",
    chess.QUEEN: "queen",
    chess.KING: "king",
}

CLASSIFICATION_META: dict[str, dict[str, str]] = {
    "brilliant": {"label": "Brilliant", "symbol": "!!"},
    "best": {"label": "Best", "symbol": "★"},
    "excellent": {"label": "Excellent", "symbol": "!"},
    "good": {"label": "Good", "symbol": "✓"},
    "inaccuracy": {"label": "Inaccuracy", "symbol": "?!"},
    "mistake": {"label": "Mistake", "symbol": "?"},
    "blunder": {"label": "Blunder", "symbol": "??"},
}

PRACTICE_DRILLS: list[dict] = [
    {
        "id": "knight-fork",
        "title": "Royal Knight Fork",
        "category": "Tactics",
        "difficulty": "Beginner",
        "fen": "r3k3/pp3ppp/4q3/1N6/8/7P/PPP2PP1/3R2K1 w - - 0 1",
        "goal": "Win material with a devastating knight fork.",
        "hint": "Look for a square where the knight attacks the king, queen, and rook at once.",
    },
    {
        "id": "pin-win",
        "title": "Exploit the Pin",
        "category": "Tactics",
        "difficulty": "Intermediate",
        "fen": "r1bq1rk1/ppp2ppp/2np1n2/2b1p1B1/2B1P3/2NP1N2/PPP2PPP/R2Q1RK1 w - - 0 8",
        "goal": "Pile pressure onto the pinned knight on f6.",
        "hint": "Use a knight jump to attack the pinned piece a second time.",
    },
    {
        "id": "discovered-attack",
        "title": "Discovered Attack",
        "category": "Tactics",
        "difficulty": "Intermediate",
        "fen": "3r2k1/4qppp/8/8/4B3/7P/2N2PP1/4R1K1 w - - 0 1",
        "goal": "Unleash a discovered attack on Black's queen.",
        "hint": "Move the e4 bishop with check to clear the e-file.",
    },
    {
        "id": "back-rank-2",
        "title": "Back Rank Deflection",
        "category": "Checkmate",
        "difficulty": "Beginner",
        "fen": "2r3k1/5ppp/8/8/8/4Q3/5PPP/4R1K1 w - - 0 1",
        "goal": "Deliver forced checkmate in 2 moves.",
        "hint": "Sacrifice on the back rank to deflect the defending rook.",
    },
    {
        "id": "smothered-mate",
        "title": "Smothered Mate",
        "category": "Checkmate",
        "difficulty": "Intermediate",
        "fen": "5r1k/6pp/7N/8/8/1Q6/7P/6K1 w - - 0 1",
        "goal": "Force checkmate in 2 moves.",
        "hint": "Force Black's rook onto g8 so the king has no escape square.",
    },
    {
        "id": "greek-gift",
        "title": "Greek Gift Sacrifice",
        "category": "Tactics",
        "difficulty": "Intermediate",
        "fen": "r1bq1rk1/pppn1ppp/4p3/3pP3/3P4/2NB1N2/PP3PPP/R1BQ1RK1 w - - 0 10",
        "goal": "Launch a classic kingside sacrifice.",
        "hint": "Look at the h7 pawn with your light-squared bishop.",
    },
    {
        "id": "endgame-opposition",
        "title": "Outflank & Opposition",
        "category": "Endgame",
        "difficulty": "Intermediate",
        "fen": "8/3k4/8/8/3PK3/8/8/8 w - - 0 1",
        "goal": "Find the only winning king move to escort the d4 pawn.",
        "hint": "Step forward in front of your pawn and seize diagonal opposition.",
    },
    {
        "id": "lucena-bridge",
        "title": "Lucena Endgame",
        "category": "Endgame",
        "difficulty": "Advanced",
        "fen": "1K1k4/1P6/8/8/8/8/r7/2R5 w - - 0 1",
        "goal": "Find the winning rook endgame technique.",
        "hint": "Cut off or push the Black king away with a check before freeing your king.",
    },
]


def eval_label(score_type: str, value: int) -> str:
    if score_type == "mate":
        return f"+M{abs(value)}" if value > 0 else f"-M{abs(value)}"
    pawns = value / 100.0
    return f"{'+' if value > 0 else ''}{pawns:.2f}"


def score_to_white_win_prob(score_type: str, value: int) -> float:
    if score_type == "mate":
        if value > 0:
            return 1.0
        if value < 0:
            return 0.0
        return 0.5
    clamped = max(-1500, min(1500, value))
    return 1.0 / (1.0 + math.exp(-0.00368208 * clamped))


def mover_win_prob(score_type: str, value: int, mover: chess.Color) -> float:
    wp_white = score_to_white_win_prob(score_type, value)
    return wp_white if mover == chess.WHITE else 1.0 - wp_white


def score_to_cp_equiv(score_type: str, value: int) -> int:
    if score_type == "mate":
        mag = 3000 - min(50, abs(value)) * 20
        return mag if value >= 0 else -mag
    return value


def material_balance(board: chess.Board, color: chess.Color) -> int:
    total = 0
    for piece_type, val in PIECE_VALUES.items():
        if val == 0:
            continue
        total += len(board.pieces(piece_type, color)) * val
        total -= len(board.pieces(piece_type, not color)) * val
    return total


def pv_to_info(board: chess.Board, pv_ucis: list[str], max_plies: int = 6) -> tuple[list[str], str]:
    """Convert a UCI principal variation to SAN moves and a numbered line."""
    temp = board.copy(stack=False)
    sans: list[str] = []
    parts: list[str] = []
    for uci in pv_ucis[:max_plies]:
        try:
            move = chess.Move.from_uci(uci)
        except ValueError:
            break
        if move not in temp.legal_moves:
            break
        san = temp.san(move)
        if temp.turn == chess.WHITE:
            parts.append(f"{temp.fullmove_number}. {san}")
        elif not parts:
            parts.append(f"{temp.fullmove_number}... {san}")
        else:
            parts.append(san)
        sans.append(san)
        temp.push(move)
    return sans, " ".join(parts)


def detect_motifs(
    board_before: chess.Board,
    move: chess.Move,
    board_after: chess.Board,
    mover: chess.Color,
) -> tuple[list[str], list[str], list[str]]:
    """Return (motif_tags, positive_notes, vulnerability_notes) for ``move``."""
    opponent = not mover
    tags: list[str] = []
    positive_notes: list[str] = []
    vulnerability_notes: list[str] = []

    moved_piece = board_after.piece_at(move.to_square)
    moved_val = PIECE_VALUES.get(moved_piece.piece_type, 0) if moved_piece else 0
    moved_name = PIECE_NAMES.get(moved_piece.piece_type, "piece") if moved_piece else "piece"

    if board_after.is_checkmate():
        tags.append("Checkmate")
        return tags, ["Delivers checkmate!"], vulnerability_notes

    if board_after.is_check():
        tags.append("Check")

    # 1. Fork detection: moved piece attacks >= 2 high-value or undefended enemy pieces.
    if moved_piece is not None:
        fork_targets: list[str] = []
        for sq in board_after.attacks(move.to_square):
            target = board_after.piece_at(sq)
            if not target or target.color != opponent:
                continue
            target_val = PIECE_VALUES[target.piece_type]
            if target.piece_type != chess.KING and target_val < 3:
                continue
            is_undefended = not board_after.is_attacked_by(opponent, sq)
            if (
                target.piece_type == chess.KING
                or target_val > moved_val
                or is_undefended
                or len(board_after.attackers(mover, sq)) > len(board_after.attackers(opponent, sq))
            ):
                fork_targets.append(f"the {PIECE_NAMES[target.piece_type]} on {chess.square_name(sq)}")
        if len(fork_targets) >= 2:
            tags.append("Fork")
            positive_notes.append(f"Forks {fork_targets[0]} and {fork_targets[1]}.")

    # 2. Pin detection: new absolute pins created by the moved sliding piece.
    if moved_piece is not None and moved_piece.piece_type in (chess.BISHOP, chess.ROOK, chess.QUEEN):
        for sq in chess.SQUARES:
            target = board_after.piece_at(sq)
            if not target or target.color != opponent or target.piece_type == chess.KING:
                continue
            if board_after.is_pinned(opponent, sq) and not board_before.is_pinned(opponent, sq):
                ray = board_after.pin(opponent, sq)
                if ray & chess.BB_SQUARES[move.to_square]:
                    tags.append("Pin")
                    positive_notes.append(
                        f"Pins the {PIECE_NAMES[target.piece_type]} on {chess.square_name(sq)} to the king."
                    )
                    break

    # 3. Discovered attack / discovered check detection.
    for slider_type in (chess.BISHOP, chess.ROOK, chess.QUEEN):
        for slider_sq in board_after.pieces(slider_type, mover):
            if slider_sq == move.to_square:
                continue
            newly_attacked = board_after.attacks(slider_sq) & ~board_before.attacks(slider_sq)
            if not newly_attacked:
                continue
            slider_name = PIECE_NAMES[slider_type]
            slider_sq_name = chess.square_name(slider_sq)
            for target_sq in newly_attacked:
                between = chess.between(slider_sq, target_sq)
                if not (between & chess.BB_SQUARES[move.from_square]):
                    continue
                target = board_after.piece_at(target_sq)
                if not target or target.color != opponent:
                    continue
                if target.piece_type == chess.KING:
                    tags.append("Discovered check")
                    positive_notes.append(
                        f"Discovers check from the {slider_name} on {slider_sq_name}."
                    )
                    break
                target_val = PIECE_VALUES[target.piece_type]
                if target_val >= 3 and (
                    target_val > PIECE_VALUES[slider_type]
                    or not board_after.is_attacked_by(opponent, target_sq)
                ):
                    tags.append("Discovered attack")
                    positive_notes.append(
                        f"Uncovers an attack from the {slider_name} on {slider_sq_name} against the {PIECE_NAMES[target.piece_type]} on {chess.square_name(target_sq)}."
                    )
                    break

    # 4. Hanging / exposed pieces left en prise after the move.
    hanging_candidates: list[tuple[int, bool, str]] = []
    for sq in chess.SQUARES:
        piece = board_after.piece_at(sq)
        if not piece or piece.color != mover or piece.piece_type == chess.KING:
            continue
        pval = PIECE_VALUES[piece.piece_type]
        if pval < 3 and sq != move.to_square:
            continue
        attackers = board_after.attackers(opponent, sq)
        if not attackers:
            continue
        defenders = board_after.attackers(mover, sq)
        min_att_val = min(
            PIECE_VALUES[board_after.piece_at(att_sq).piece_type]
            for att_sq in attackers
            if board_after.piece_at(att_sq) is not None
        )
        if not defenders or min_att_val < pval:
            sq_name = chess.square_name(sq)
            pname = PIECE_NAMES[piece.piece_type]
            is_moved_sq = sq == move.to_square
            if not defenders:
                msg = f"Leaves the {pname} on {sq_name} undefended."
            else:
                msg = f"Places the {pname} on {sq_name} where a lesser piece can win it."
            hanging_candidates.append((pval, is_moved_sq, msg))

    if hanging_candidates:
        hanging_candidates.sort(key=lambda item: (item[1], item[0]), reverse=True)
        vulnerability_notes.append(hanging_candidates[0][2])

    return tags, positive_notes, vulnerability_notes


def analyze_pv_material_drop(
    board_after: chess.Board,
    pv_ucis: list[str],
    mover: chess.Color,
) -> tuple[int, Optional[str]]:
    """Simulate up to 4 plies of ``pv_ucis`` and detect net material lost by ``mover``."""
    if not pv_ucis:
        return 0, None

    temp = board_after.copy(stack=False)
    base_balance = material_balance(temp, mover)
    worst_drop = 0
    lost_desc: Optional[str] = None
    first_captured_desc: Optional[str] = None

    for ply, uci in enumerate(pv_ucis[:4]):
        try:
            mv = chess.Move.from_uci(uci)
        except ValueError:
            break
        if mv not in temp.legal_moves:
            break
        if temp.turn != mover and temp.is_capture(mv):
            captured = temp.piece_at(mv.to_square)
            if captured is None and temp.is_en_passant(mv):
                captured_type = chess.PAWN
            elif captured is not None:
                captured_type = captured.piece_type
            else:
                captured_type = None
            if captured_type is not None and PIECE_VALUES[captured_type] >= 3 and first_captured_desc is None:
                first_captured_desc = f"{PIECE_NAMES[captured_type]} on {chess.square_name(mv.to_square)}"
        temp.push(mv)
        drop = base_balance - material_balance(temp, mover)
        if drop > worst_drop:
            worst_drop = drop
            if first_captured_desc:
                lost_desc = first_captured_desc

    return worst_drop, lost_desc


def is_brilliant_sacrifice(
    board_before: chess.Board,
    move: chess.Move,
    board_after: chess.Board,
    mover: chess.Color,
    played_uci: str,
    best_uci: Optional[str],
    wp_before: float,
    wp_after: float,
    wp_loss: float,
    second_wp: Optional[float],
    refutation_pv: list[str],
    motifs: list[str],
) -> bool:
    """Heuristic check for a Brilliant (!!) move: sound sacrifice or narrow tactical shot."""
    if board_after.is_checkmate():
        return False
    if len(list(board_before.legal_moves)) < 4:
        return False
    if wp_loss > 0.025 or wp_after < 0.45:
        return False

    # Check if the move sacrifices material (opponent's best reply wins >= 2 pts of material
    # relative to before the move, yet the engine confirms the mover stays clearly good/winning).
    mat_before = material_balance(board_before, mover)
    if refutation_pv:
        temp = board_after.copy(stack=False)
        try:
            reply = chess.Move.from_uci(refutation_pv[0])
            if reply in temp.legal_moves and temp.is_capture(reply):
                temp.push(reply)
                if material_balance(temp, mover) <= mat_before - 2 and wp_after >= 0.58:
                    return True
        except ValueError:
            pass

    # Also check direct under-value capture / leaving a non-pawn piece en prise profitably.
    moved_piece = board_after.piece_at(move.to_square)
    if moved_piece and PIECE_VALUES[moved_piece.piece_type] >= 3:
        opponent = not mover
        attackers = board_after.attackers(opponent, move.to_square)
        defenders = board_after.attackers(mover, move.to_square)
        if attackers and (not defenders) and wp_after >= 0.62 and not board_before.is_capture(move):
            return True

    # Narrow "only-move" tactical resource (big gap to 2nd best + tactical motif).
    if (
        played_uci == best_uci
        and second_wp is not None
        and (wp_after - second_wp) >= 0.16
        and wp_after >= 0.52
        and (board_after.is_check() or any(m in motifs for m in ("Fork", "Pin", "Discovered check", "Discovered attack")))
    ):
        return True

    return False


def classify_move(
    *,
    board_before: chess.Board,
    move: chess.Move,
    board_after: chess.Board,
    mover: chess.Color,
    played_uci: str,
    best_uci: Optional[str],
    eval_before: tuple[str, int],
    eval_after: tuple[str, int],
    second_eval: Optional[tuple[str, int]],
    refutation_pv: list[str],
    motifs: list[str],
) -> tuple[str, float, int]:
    """Classify a move and return (classification, wp_loss, cp_loss)."""
    b_type, b_val = eval_before
    a_type, a_val = eval_after
    wp_before = mover_win_prob(b_type, b_val, mover)
    wp_after = mover_win_prob(a_type, a_val, mover)
    wp_loss = max(0.0, wp_before - wp_after)

    sign = 1 if mover == chess.WHITE else -1
    cp_before = score_to_cp_equiv(b_type, b_val) * sign
    cp_after = score_to_cp_equiv(a_type, a_val) * sign
    cp_loss = max(0, cp_before - cp_after)

    second_wp = (
        mover_win_prob(second_eval[0], second_eval[1], mover)
        if second_eval is not None
        else None
    )

    if board_after.is_checkmate():
        return "best", 0.0, 0

    # Check forced mate transitions.
    mate_for_mover_before = (b_type == "mate") and ((b_val > 0) if mover == chess.WHITE else (b_val < 0))
    mate_for_opp_before = (b_type == "mate") and ((b_val < 0) if mover == chess.WHITE else (b_val > 0))
    mate_for_mover_after = (a_type == "mate") and ((a_val > 0) if mover == chess.WHITE else (a_val < 0))
    mate_for_opp_after = (a_type == "mate") and ((a_val < 0) if mover == chess.WHITE else (a_val > 0))

    if mate_for_opp_after and not mate_for_opp_before:
        return "blunder", max(wp_loss, 0.35), max(cp_loss, 500)
    if mate_for_mover_before and not mate_for_mover_after and wp_after < 0.85:
        return "blunder" if wp_after < 0.6 else "mistake", max(wp_loss, 0.15), max(cp_loss, 200)

    if is_brilliant_sacrifice(
        board_before=board_before,
        move=move,
        board_after=board_after,
        mover=mover,
        played_uci=played_uci,
        best_uci=best_uci,
        wp_before=wp_before,
        wp_after=wp_after,
        wp_loss=wp_loss,
        second_wp=second_wp,
        refutation_pv=refutation_pv,
        motifs=motifs,
    ):
        return "brilliant", wp_loss, cp_loss

    if played_uci == best_uci or (wp_loss <= 0.005 and cp_loss <= 10):
        return "best", wp_loss, cp_loss
    if wp_loss <= 0.02 and cp_loss <= 35:
        return "excellent", wp_loss, cp_loss
    if wp_loss <= 0.055 and cp_loss <= 75:
        return "good", wp_loss, cp_loss
    if wp_loss <= 0.105:
        return "inaccuracy", wp_loss, cp_loss
    if wp_loss <= 0.21:
        return "mistake", wp_loss, cp_loss
    return "blunder", wp_loss, cp_loss


def build_commentary(
    *,
    board_before: chess.Board,
    move: chess.Move,
    board_after: chess.Board,
    played_san: str,
    classification: str,
    eval_before: tuple[str, int],
    eval_after: tuple[str, int],
    best_san: Optional[str],
    best_pv_text: str,
    refutation_pv: list[str],
    refutation_pv_text: str,
    motifs: list[str],
    positive_notes: list[str],
    vulnerability_notes: list[str],
) -> dict:
    """Build deterministic natural-language coach commentary from engine and board data."""
    mover = board_before.turn
    b_type, b_val = eval_before
    a_type, a_val = eval_after
    before_lbl = eval_label(b_type, b_val)
    after_lbl = eval_label(a_type, a_val)

    mate_for_opp_after = (a_type == "mate") and ((a_val < 0) if mover == chess.WHITE else (a_val > 0))
    mate_for_opp_before = (b_type == "mate") and ((b_val < 0) if mover == chess.WHITE else (b_val > 0))
    mate_for_mover_after = (a_type == "mate") and ((a_val > 0) if mover == chess.WHITE else (a_val < 0))
    mate_for_mover_before = (b_type == "mate") and ((b_val > 0) if mover == chess.WHITE else (b_val < 0))

    sentences: list[str] = []
    meta = CLASSIFICATION_META[classification]

    if board_after.is_checkmate():
        sentences.append(f"{played_san} delivers checkmate!")
        return {
            "headline": f"{meta['label']}! Checkmate.",
            "explanation": " ".join(sentences),
            "line_label": "",
            "line_text": "",
        }

    if board_after.is_stalemate():
        sentences.append(f"{played_san} results in stalemate ({before_lbl} → 0.00).")
        if best_san and classification in ("inaccuracy", "mistake", "blunder"):
            sentences.append(f"The winning/stronger try was {best_san}.")
        return {
            "headline": f"{meta['label']}: Stalemate",
            "explanation": " ".join(sentences),
            "line_label": "Best line" if best_pv_text and classification in ("inaccuracy", "mistake", "blunder") else "",
            "line_text": best_pv_text if classification in ("inaccuracy", "mistake", "blunder") else "",
        }

    # Positive / strong moves
    if classification in ("brilliant", "best", "excellent", "good"):
        if classification == "brilliant":
            headline = f"Brilliant!! {played_san}"
            sentences.append(f"{played_san} is a brilliant tactical resource ({before_lbl} → {after_lbl}).")
        elif classification == "best":
            headline = f"Best move: {played_san}"
            if mate_for_mover_after:
                sentences.append(f"{played_san} forces checkmate in {abs(a_val)}.")
            else:
                sentences.append(f"{played_san} matches Stockfish's top choice ({after_lbl}).")
        elif classification == "excellent":
            headline = f"Excellent: {played_san}"
            sentences.append(f"{played_san} keeps virtually the full evaluation ({before_lbl} → {after_lbl}).")
        else:
            headline = f"Good move: {played_san}"
            sentences.append(f"{played_san} is solid ({before_lbl} → {after_lbl}).")

        if positive_notes:
            sentences.append(positive_notes[0])
        elif board_before.is_castling(move):
            sentences.append("Gets the king to safety and activates the rook.")
        elif move.promotion:
            sentences.append(f"Promotes a pawn to a {PIECE_NAMES[move.promotion]}.")
        elif board_after.is_check():
            sentences.append("Keeps the initiative with check.")

        if classification == "good" and best_san and best_san != played_san:
            sentences.append(f"Engine slightly preferred {best_san}.")

        line_label = "Main line" if best_pv_text else ""
        line_text = best_pv_text if classification in ("brilliant", "best") else (refutation_pv_text or best_pv_text)
        return {
            "headline": headline,
            "explanation": " ".join(sentences),
            "line_label": line_label,
            "line_text": line_text,
        }

    # Inaccuracy / Mistake / Blunder
    headline = f"{meta['label']}: {played_san}"

    if mate_for_opp_after and not mate_for_opp_before:
        sentences.append(
            f"This is a blunder because it allows mate in {abs(a_val)}"
            + (f": {refutation_pv_text}." if refutation_pv_text else ".")
        )
    elif mate_for_mover_before and not mate_for_mover_after:
        sentences.append(
            f"Missed forced mate in {abs(b_val)}! Evaluation dropped from {before_lbl} to {after_lbl}."
        )
    else:
        drop_count, dropped_desc = analyze_pv_material_drop(board_after, refutation_pv, mover)
        if drop_count >= 3 and dropped_desc and refutation_pv_text:
            sentences.append(
                f"This drops material ({before_lbl} → {after_lbl}): after {refutation_pv_text}, you lose the {dropped_desc}."
            )
        elif vulnerability_notes:
            sentences.append(f"{meta['label']} ({before_lbl} → {after_lbl}). {vulnerability_notes[0]}")
        else:
            sentences.append(f"{meta['label']}: evaluation shifted from {before_lbl} to {after_lbl}.")

    if best_san and best_san != played_san:
        sentences.append(f"The best move was {best_san}.")

    if refutation_pv_text and not (mate_for_opp_after and refutation_pv_text in sentences[0]):
        line_label = "Refutation"
        line_text = refutation_pv_text
    elif best_pv_text:
        line_label = "Best line"
        line_text = best_pv_text
    else:
        line_label = ""
        line_text = ""

    return {
        "headline": headline,
        "explanation": " ".join(sentences),
        "line_label": line_label,
        "line_text": line_text,
        "best_line": best_pv_text,
    }

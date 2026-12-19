(() => {
  "use strict";

  const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  const FILES = "abcdefgh";
  const GLYPHS = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
  const PROMO_ORDER = ["q", "r", "b", "n"];
  const PROMO_GLYPHS = { q: "♛", r: "♜", b: "♝", n: "♞" };
  const PROMO_NAMES = { q: "Queen", r: "Rook", b: "Bishop", n: "Knight" };
  const ELO_MIN = 1350;
  const ELO_MAX = 2850;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const ARROW_COLOR = "#b7e878";

  const TIME_CONTROLS = {
    "1+0": { base: 60, inc: 0 },
    "3+0": { base: 180, inc: 0 },
    "3+2": { base: 180, inc: 2 },
    "5+0": { base: 300, inc: 0 },
    "10+0": { base: 600, inc: 0 },
    "10+5": { base: 600, inc: 5 },
    "15+10": { base: 900, inc: 10 },
    unlimited: null,
  };

  const els = {
    board: document.getElementById("board"),
    evalBar: document.getElementById("eval-bar"),
    evalFill: document.getElementById("eval-fill"),
    evalValue: document.getElementById("eval-value"),
    evalDetail: document.getElementById("eval-detail"),
    topStrip: document.getElementById("top-strip"),
    topAvatar: document.getElementById("top-avatar"),
    topName: document.getElementById("top-name"),
    topSub: document.getElementById("top-sub"),
    topClock: document.getElementById("top-clock"),
    bottomStrip: document.getElementById("bottom-strip"),
    bottomAvatar: document.getElementById("bottom-avatar"),
    bottomName: document.getElementById("bottom-name"),
    bottomSub: document.getElementById("bottom-sub"),
    bottomClock: document.getElementById("bottom-clock"),
    moves: document.getElementById("moves"),
    statusPill: document.getElementById("status-pill"),
    hint: document.getElementById("hint"),
    arrowLayer: document.getElementById("arrow-layer"),
    promotion: document.getElementById("promotion"),
    promotionOptions: document.getElementById("promotion-options"),
    gameOver: document.getElementById("game-over"),
    gameOverTitle: document.getElementById("game-over-title"),
    gameOverSub: document.getElementById("game-over-sub"),
    timeSelect: document.getElementById("time-select"),
    sideSelect: document.getElementById("side-select"),
    eloSlider: document.getElementById("elo-slider"),
    eloOutput: document.getElementById("elo-output"),
    newGame: document.getElementById("new-game"),
    rematch: document.getElementById("rematch"),
    flipBoard: document.getElementById("flip-board"),
  };

  const state = {
    fen: START_FEN,
    turn: "w",
    legal: [],
    selected: null,
    orientation: "w",
    playerColor: "w",
    elo: 2000,
    highlights: new Set(),
    arrows: [],
    history: [],
    lastMove: null,
    check: false,
    gameOver: false,
    thinking: false,
    busy: false,
    pendingPromotion: null,
    gameToken: 0,
    eval: { type: "cp", value: 0 },
    tc: { base: 600000, inc: 0 },
    remaining: { w: 600000, b: 600000 },
    started: false,
    activeClock: null,
    lastTick: 0,
    result: null,
    reason: null,
    error: null,
  };

  let evalSeq = 0;
  let rightDrag = null;
  let pendingAnimations = [];

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  const opposite = (color) => (color === "w" ? "b" : "w");

  async function api(path, body) {
    let response;
    try {
      response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new Error("Cannot reach the server. Is the backend running?");
    }
    let data = null;
    try {
      data = await response.json();
    } catch (err) {
      data = null;
    }
    if (!response.ok) {
      const detail = data && typeof data.detail === "string" ? data.detail : `Request failed (${response.status})`;
      throw new Error(detail);
    }
    return data;
  }

  function parseFen(fen) {
    const placement = fen.split(" ")[0];
    const pieces = {};
    let rank = 7;
    let file = 0;
    for (const ch of placement) {
      if (ch === "/") {
        rank -= 1;
        file = 0;
      } else if (ch >= "1" && ch <= "8") {
        file += Number(ch);
      } else {
        if (file < 8 && rank >= 0) {
          pieces[FILES[file] + String(rank + 1)] = {
            type: ch.toLowerCase(),
            color: ch === ch.toUpperCase() ? "w" : "b",
          };
        }
        file += 1;
      }
    }
    return pieces;
  }

  function legalTargets() {
    const targets = new Map();
    for (const uci of state.legal) {
      const from = uci.slice(0, 2);
      const to = uci.slice(2, 4);
      const promo = uci[4] || null;
      if (!targets.has(from)) targets.set(from, new Map());
      const byTo = targets.get(from);
      if (!byTo.has(to)) byTo.set(to, []);
      if (promo) byTo.get(to).push(promo);
    }
    return targets;
  }

  function squareToPoint(square) {
    const fileIndex = FILES.indexOf(square[0]);
    const rank = Number(square[1]);
    const col = state.orientation === "w" ? fileIndex : 7 - fileIndex;
    const row = state.orientation === "w" ? 8 - rank : rank - 1;
    return { x: col + 0.5, y: row + 0.5 };
  }

  function clientToPoint(clientX, clientY) {
    const rect = els.board.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / rect.width) * 8,
      y: ((clientY - rect.top) / rect.height) * 8,
    };
  }

  function squareAtClient(clientX, clientY) {
    const rect = els.board.getBoundingClientRect();
    const x = (clientX - rect.left) / rect.width;
    const y = (clientY - rect.top) / rect.height;
    if (x < 0 || x >= 1 || y < 0 || y >= 1) return null;
    const col = Math.floor(x * 8);
    const row = Math.floor(y * 8);
    const fileIndex = state.orientation === "w" ? col : 7 - col;
    const rank = state.orientation === "w" ? 8 - row : row + 1;
    return FILES[fileIndex] + String(rank);
  }

  function createArrowElement(from, to, temporary) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    if (length < 0.05) return null;
    const ux = dx / length;
    const uy = dy / length;
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", from.x.toFixed(3));
    line.setAttribute("y1", from.y.toFixed(3));
    line.setAttribute("x2", (to.x - ux * 0.24).toFixed(3));
    line.setAttribute("y2", (to.y - uy * 0.24).toFixed(3));
    line.setAttribute("stroke", ARROW_COLOR);
    line.setAttribute("stroke-width", "0.135");
    line.setAttribute("stroke-linecap", "round");
    line.setAttribute("marker-end", "url(#arrowhead)");
    line.setAttribute("opacity", temporary ? "0.55" : "0.86");
    return line;
  }

  function renderArrows() {
    const layer = els.arrowLayer;
    layer.replaceChildren();

    for (const arrow of state.arrows) {
      if (arrow.from === arrow.to) continue;
      const line = createArrowElement(
        squareToPoint(arrow.from),
        squareToPoint(arrow.to),
        false
      );
      if (line) layer.appendChild(line);
    }

    if (rightDrag && rightDrag.moved && rightDrag.to) {
      const line = createArrowElement(
        squareToPoint(rightDrag.from),
        rightDrag.to,
        true
      );
      if (line) layer.appendChild(line);
    }
  }

  function updateEloUI() {
    const value = Number(state.elo);
    if (els.eloSlider) els.eloSlider.value = String(value);
    if (els.eloOutput) els.eloOutput.textContent = String(value);
    const fill = ((value - ELO_MIN) / (ELO_MAX - ELO_MIN)) * 100;
    if (els.eloSlider) els.eloSlider.style.setProperty("--fill", `${fill}%`);
  }

  function formatClock(ms) {
    if (ms <= 0) return "0:00.0";
    if (ms < 10000) {
      const tenths = Math.floor(ms / 100);
      const minutes = Math.floor(tenths / 600);
      const seconds = Math.floor((tenths % 600) / 10);
      const rem = tenths % 10;
      return `${minutes}:${String(seconds).padStart(2, "0")}.${rem}`;
    }
    const totalSeconds = Math.ceil(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */

  function animateMoves(animations) {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const squareSize = els.board.getBoundingClientRect().width / 8;
    for (const anim of animations) {
      if (anim.from === anim.to) continue;
      const pieceEl = els.board.querySelector(
        `.square[data-square="${anim.to}"] .piece`
      );
      if (!pieceEl) continue;
      const fromPoint = squareToPoint(anim.from);
      const toPoint = squareToPoint(anim.to);
      const dx = (fromPoint.x - toPoint.x) * squareSize;
      const dy = (fromPoint.y - toPoint.y) * squareSize;
      pieceEl.animate(
        [
          { transform: `translate(${dx}px, ${dy}px)` },
          { transform: "translate(0px, 0px)" },
        ],
        {
          duration: 230,
          easing: "cubic-bezier(0.2, 0.85, 0.25, 1)",
        }
      );
    }
  }

  function renderBoard() {
    const animations = pendingAnimations;
    pendingAnimations = [];
    const pieces = parseFen(state.fen);
    const targets = legalTargets();
    const selectedTargets = state.selected ? targets.get(state.selected) : null;
    const playerCanMove =
      !state.gameOver &&
      !state.thinking &&
      !state.busy &&
      !state.pendingPromotion &&
      state.turn === state.playerColor;

    els.board.classList.toggle("playable", playerCanMove);

    let checkSquare = null;
    if (state.check) {
      for (const [square, piece] of Object.entries(pieces)) {
        if (piece.type === "k" && piece.color === state.turn) {
          checkSquare = square;
          break;
        }
      }
    }

    const files = state.orientation === "w" ? [...FILES] : [...FILES].reverse();
    const ranks = state.orientation === "w" ? [8, 7, 6, 5, 4, 3, 2, 1] : [1, 2, 3, 4, 5, 6, 7, 8];

    const fragment = document.createDocumentFragment();

    for (let row = 0; row < 8; row += 1) {
      for (let col = 0; col < 8; col += 1) {
        const file = files[col];
        const rank = ranks[row];
        const square = file + String(rank);
        const fileIndex = FILES.indexOf(file);
        const isLight = (fileIndex + rank) % 2 === 0;

        const squareEl = document.createElement("div");
        squareEl.className = `square ${isLight ? "light" : "dark"}`;
        squareEl.dataset.square = square;

        const piece = pieces[square];
        if (piece) {
          squareEl.classList.add("has-piece");
          if (piece.color === state.playerColor) squareEl.classList.add("has-player-piece");
          const pieceEl = document.createElement("span");
          pieceEl.className = `piece ${piece.color}`;
          pieceEl.textContent = GLYPHS[piece.type];
          squareEl.appendChild(pieceEl);
        }

        if (state.lastMove && (square === state.lastMove.from || square === state.lastMove.to)) {
          squareEl.classList.add("last-move");
        }
        if (state.selected === square) squareEl.classList.add("selected");
        if (checkSquare === square) squareEl.classList.add("check");
        if (state.highlights.has(square)) squareEl.classList.add("highlighted");

        if (selectedTargets && selectedTargets.has(square)) {
          squareEl.classList.add("target");
          if (piece) squareEl.classList.add("capture");
        }

        if (row === 7) {
          const label = document.createElement("span");
          label.className = "coord file";
          label.textContent = file;
          squareEl.appendChild(label);
        }
        if (col === 0) {
          const label = document.createElement("span");
          label.className = "coord rank";
          label.textContent = String(rank);
          squareEl.appendChild(label);
        }

        fragment.appendChild(squareEl);
      }
    }

    els.board.replaceChildren(fragment);
    if (animations.length > 0) animateMoves(animations);
  }

  function renderPlayers() {
    const bottomColor = state.orientation;
    const topColor = opposite(bottomColor);

    const configure = (color, side) => {
      const isPlayer = color === state.playerColor;
      const colorName = color === "w" ? "White" : "Black";
      const avatar = els[`${side}Avatar`];
      avatar.textContent = color === "w" ? "♔" : "♚";
      avatar.className = `avatar ${color}`;
      els[`${side}Name`].textContent = isPlayer ? "You" : "Stockfish 13";
      if (isPlayer) {
        els[`${side}Sub`].textContent = `Playing ${colorName}${state.tc.base == null ? " · Unlimited" : ""}`;
      } else {
        els[`${side}Sub`].textContent = state.thinking
          ? `Elo ${state.elo} · Thinking…`
          : `Elo ${state.elo}`;
      }
    };

    configure(topColor, "top");
    configure(bottomColor, "bottom");
  }

  function updateClocksUI() {
    const bottomColor = state.orientation;
    const topColor = opposite(bottomColor);
    const unlimited = state.tc.base == null;

    const update = (color, strip, clock) => {
      const active = state.started && !state.gameOver && state.activeClock === color;
      clock.textContent = unlimited ? "∞" : formatClock(state.remaining[color]);
      clock.classList.toggle("active", active);
      clock.classList.toggle("low", !unlimited && state.remaining[color] <= 10000);
      strip.classList.toggle("active", active);
    };

    update(topColor, els.topStrip, els.topClock);
    update(bottomColor, els.bottomStrip, els.bottomClock);
  }

  function renderMoves() {
    els.moves.replaceChildren();
    if (state.history.length === 0) {
      const empty = document.createElement("div");
      empty.className = "moves-empty";
      empty.textContent = "No moves yet";
      els.moves.appendChild(empty);
      return;
    }

    const lastIndex = state.history.length - 1;
    let index = 0;
    let moveNumber = 1;

    while (index < state.history.length) {
      const row = document.createElement("div");
      row.className = "move-row";

      const num = document.createElement("span");
      num.className = "move-num";
      num.textContent = `${moveNumber}.`;
      row.appendChild(num);

      for (let slot = 0; slot < 2; slot += 1) {
        const san = document.createElement("span");
        san.className = "move-san";
        const entry = state.history[index];
        if (entry) {
          san.textContent = entry.san;
          if (index === lastIndex) san.classList.add("latest");
          index += 1;
        }
        row.appendChild(san);
      }

      els.moves.appendChild(row);
      moveNumber += 1;
    }

    els.moves.scrollTop = els.moves.scrollHeight;
  }

  function reasonTitle() {
    switch (state.reason) {
      case "timeout":
        return "Time out";
      case "checkmate":
        return "Checkmate";
      case "stalemate":
        return "Stalemate";
      case "insufficient_material":
        return "Insufficient material";
      case "seventyfive_moves":
      case "fivefold_repetition":
      case "fifty_moves":
      case "threefold_repetition":
        return "Draw";
      default:
        return "Game over";
    }
  }

  function resultText() {
    if (state.result === "1-0") return "White wins";
    if (state.result === "0-1") return "Black wins";
    if (state.result === "1/2-1/2") return "Draw";
    return "";
  }

  function updateStatus() {
    let text = "Ready";
    let kind = "ready";
    let hint = "Left-click to move. Right-click to highlight, right-drag to draw arrows.";

    if (state.error) {
      text = "Error";
      kind = "error";
      hint = state.error;
    } else if (state.gameOver) {
      text = "Finished";
      kind = "over";
      const sub = resultText();
      hint = `${reasonTitle()}${sub ? ` · ${sub}` : ""}`;
    } else if (state.thinking) {
      text = "Thinking";
      kind = "thinking";
      hint = "Stockfish is calculating its reply…";
    } else if (state.busy) {
      text = "Moving";
      kind = "thinking";
      hint = "Applying your move…";
    } else if (state.turn === state.playerColor) {
      if (state.check) {
        text = "Check";
        kind = "check";
        hint = "Your king is in check — find a way out.";
      } else {
        text = "Your move";
        kind = "your-turn";
      }
    } else {
      text = "Engine";
      kind = "thinking";
    }

    els.statusPill.textContent = text;
    els.statusPill.className = `status-pill ${kind}`;
    els.hint.textContent = hint;
  }

  function updateEvalUI() {
    const { type, value } = state.eval;
    let whitePercent;
    let label;

    if (type === "mate") {
      const moves = Math.abs(value);
      if (value > 0) {
        whitePercent = 100;
        label = `+M${moves}`;
      } else {
        whitePercent = 0;
        label = `-M${moves}`;
      }
    } else {
      const clamped = Math.max(-1500, Math.min(1500, value));
      const winProbability = 1 / (1 + Math.exp(-0.00368208 * clamped));
      whitePercent = Math.max(1, Math.min(99, winProbability * 100));
      const pawns = value / 100;
      label = `${value > 0 ? "+" : ""}${pawns.toFixed(2)}`;
    }

    els.evalFill.style.height = `${whitePercent}%`;
    els.evalBar.classList.toggle("flipped", state.orientation === "b");
    els.evalValue.textContent = label;
    els.evalDetail.textContent = label;

    const whiteAdv = type === "mate" ? value > 0 : value > 30;
    const blackAdv = type === "mate" ? value < 0 : value < -30;
    els.evalValue.classList.toggle("white-adv", whiteAdv);
    els.evalValue.classList.toggle("black-adv", blackAdv);
  }

  function renderAll() {
    renderBoard();
    renderPlayers();
    updateClocksUI();
    renderMoves();
    updateStatus();
    updateEvalUI();
  }

  /* ------------------------------------------------------------------ */
  /* Overlays                                                            */
  /* ------------------------------------------------------------------ */

  function openPromotion(from, to, promos) {
    state.pendingPromotion = { from, to, promos };
    els.promotionOptions.replaceChildren();

    for (const promo of PROMO_ORDER) {
      if (!promos.includes(promo)) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "promo-btn";
      button.title = PROMO_NAMES[promo];
      button.setAttribute("aria-label", PROMO_NAMES[promo]);
      const glyph = document.createElement("span");
      glyph.className = `glyph ${state.playerColor}`;
      glyph.textContent = PROMO_GLYPHS[promo];
      button.appendChild(glyph);
      button.addEventListener("click", () => {
        const pending = state.pendingPromotion;
        closePromotion();
        if (pending) submitPlayerMove(pending.from, pending.to, promo);
      });
      els.promotionOptions.appendChild(button);
    }

    els.promotion.hidden = false;
    renderBoard();
  }

  function closePromotion() {
    state.pendingPromotion = null;
    els.promotion.hidden = true;
    els.promotionOptions.replaceChildren();
  }

  function showGameOver() {
    els.gameOverTitle.textContent = reasonTitle();
    let sub = resultText();
    if (state.reason === "timeout") {
      const loser = state.result === "1-0" ? "Black" : "White";
      sub += ` · ${loser} ran out of time`;
    }
    els.gameOverSub.textContent = sub;
    els.gameOver.hidden = false;

    if (state.result === "1-0") state.eval = { type: "mate", value: 1 };
    else if (state.result === "0-1") state.eval = { type: "mate", value: -1 };
    else state.eval = { type: "cp", value: 0 };

    updateEvalUI();
    updateClocksUI();
  }

  /* ------------------------------------------------------------------ */
  /* Game flow                                                           */
  /* ------------------------------------------------------------------ */

  function applyState(res, move, moverColor) {
    let animations = [];
    if (move) {
      const before = parseFen(state.fen);
      const movingPiece = before[move.from];
      animations.push({ from: move.from, to: move.to });
      if (
        movingPiece &&
        movingPiece.type === "k" &&
        Math.abs(FILES.indexOf(move.from[0]) - FILES.indexOf(move.to[0])) === 2
      ) {
        const rank = move.from[1];
        if (move.to[0] === "g") {
          animations.push({ from: `h${rank}`, to: `f${rank}` });
        } else if (move.to[0] === "c") {
          animations.push({ from: `a${rank}`, to: `d${rank}` });
        }
      }
    }
    pendingAnimations = animations;

    state.fen = res.fen;
    state.turn = res.turn;
    state.legal = res.legal || [];
    state.check = Boolean(res.check);
    state.gameOver = Boolean(res.game_over);
    state.result = res.result || "*";
    state.reason = res.reason || null;

    if (move) {
      state.lastMove = { from: move.from, to: move.to };
      state.history.push({ san: move.san, color: moverColor });
      state.highlights.clear();
      state.arrows = [];
      rightDrag = null;
      renderArrows();
      onMoveApplied(moverColor);
    }

    evalSeq += 1; // invalidate any evaluation requested for an older position
    renderAll();

    if (state.gameOver) showGameOver();
  }

  function onMoveApplied(moverColor) {
    if (state.tc.base == null) {
      state.started = false;
      state.activeClock = null;
      return;
    }

    state.started = true;
    if (state.tc.inc > 0) state.remaining[moverColor] += state.tc.inc;
    state.lastTick = performance.now();
    state.activeClock = state.gameOver ? null : state.turn;
  }

  function flag(color) {
    if (state.gameOver) return;
    state.remaining[color] = 0;
    state.gameOver = true;
    state.activeClock = null;
    state.thinking = false;
    state.busy = false;
    state.selected = null;
    state.result = color === "w" ? "0-1" : "1-0";
    state.reason = "timeout";
    evalSeq += 1;
    closePromotion();
    renderAll();
    showGameOver();
  }

  function tick() {
    if (!state.started || state.gameOver || !state.activeClock || state.tc.base == null) return;
    const now = performance.now();
    const elapsed = now - state.lastTick;
    if (elapsed <= 0) return;
    state.lastTick = now;

    const color = state.activeClock;
    state.remaining[color] = Math.max(0, state.remaining[color] - elapsed);
    if (state.remaining[color] <= 0) {
      state.remaining[color] = 0;
      flag(color);
      return;
    }
    updateClocksUI();
  }

  async function submitPlayerMove(from, to, promotion) {
    if (state.busy || state.gameOver || state.thinking) return;
    const token = state.gameToken;
    const mover = state.turn;
    state.busy = true;
    state.error = null;
    state.selected = null;
    renderBoard();
    updateStatus();
    updateClocksUI();

    try {
      const res = await api("/api/move", { fen: state.fen, from, to, promotion });
      if (token !== state.gameToken) return;
      state.busy = false;
      if (state.gameOver) {
        renderAll();
        return;
      }
      applyState(res, res.move, mover);
      if (!res.game_over) {
        await engineTurn(token);
      }
    } catch (err) {
      if (token !== state.gameToken) return;
      state.busy = false;
      state.error = err.message;
      renderAll();
    }
  }

  // Kept as a thin wrapper so the Elo slider value is used for every reply.
  async function engineTurn(token) {
    if (token !== state.gameToken) return;
    state.thinking = true;
    state.selected = null;
    state.error = null;
    closePromotion();
    // Update only the side UI here — re-rendering the board would cancel the
    // player's piece slide animation that was just started by applyState().
    renderPlayers();
    updateClocksUI();
    updateStatus();

    try {
      const res = await api("/api/engine/move", {
        fen: state.fen,
        elo: state.elo,
      });
      if (token !== state.gameToken) return;
      if (state.gameOver) {
        state.thinking = false;
        renderAll();
        return;
      }
      // Note: applyState() below renders the board once with the slide animation.
      const mover = state.turn;
      state.thinking = false;
      applyState(res, res.move, mover);
      if (!res.game_over) requestEval(token);
    } catch (err) {
      if (token !== state.gameToken) return;
      state.thinking = false;
      state.error = err.message;
      renderAll();
    }
  }

  async function requestEval(token) {
    const seq = (evalSeq += 1);
    const fen = state.fen;
    try {
      const res = await api("/api/evaluate", { fen });
      if (seq !== evalSeq || token !== state.gameToken) return;
      state.eval = { type: res.type, value: res.value };
      updateEvalUI();
    } catch (err) {
      console.error("Evaluation failed:", err);
    }
  }

  async function newGame() {
    const token = (state.gameToken += 1);
    evalSeq += 1;
    closePromotion();
    els.gameOver.hidden = true;

    state.playerColor = els.sideSelect.value;
    state.orientation = state.playerColor;
    state.elo = Number(els.eloSlider.value);
    state.highlights.clear();
    state.arrows = [];
    rightDrag = null;
    renderArrows();

    const tcDef = TIME_CONTROLS[els.timeSelect.value];
    if (tcDef) {
      state.tc = { base: tcDef.base * 1000, inc: tcDef.inc * 1000 };
      state.remaining = { w: state.tc.base, b: state.tc.base };
    } else {
      state.tc = { base: null, inc: 0 };
      state.remaining = { w: 0, b: 0 };
    }

    state.fen = START_FEN;
    state.turn = "w";
    state.legal = [];
    state.selected = null;
    state.history = [];
    state.lastMove = null;
    state.check = false;
    state.gameOver = false;
    state.thinking = false;
    state.busy = false;
    state.pendingPromotion = null;
    state.started = false;
    state.activeClock = null;
    state.lastTick = performance.now();
    state.eval = { type: "cp", value: 0 };
    state.result = null;
    state.reason = null;
    state.error = null;

    renderAll();

    try {
      const res = await api("/api/state", { fen: START_FEN });
      if (token !== state.gameToken) return;
      applyState(res, null, null);

      if (state.playerColor === "b") {
        if (state.tc.base != null) {
          state.started = true;
          state.activeClock = "w";
          state.lastTick = performance.now();
        }
        renderAll();
        await engineTurn(token);
      } else {
        requestEval(token);
      }
    } catch (err) {
      if (token !== state.gameToken) return;
      state.error = err.message;
      renderAll();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Events                                                              */
  /* ------------------------------------------------------------------ */

  function onSquareClick(square) {
    if (state.gameOver || state.thinking || state.busy || state.pendingPromotion) return;
    if (state.turn !== state.playerColor) return;

    const pieces = parseFen(state.fen);
    const piece = pieces[square];
    const targets = legalTargets();

    if (state.selected) {
      const destinations = targets.get(state.selected);
      if (destinations && destinations.has(square)) {
        const from = state.selected;
        const promos = destinations.get(square);
        if (promos && promos.length > 0) {
          openPromotion(from, square, promos);
          return;
        }
        state.selected = null;
        renderBoard();
        submitPlayerMove(from, square, null);
        return;
      }

      if (piece && piece.color === state.playerColor) {
        state.selected = square;
      } else {
        state.selected = null;
      }
      renderBoard();
      return;
    }

    if (piece && piece.color === state.playerColor) {
      state.selected = square;
      renderBoard();
    }
  }

  els.board.addEventListener("click", (event) => {
    const squareEl = event.target.closest(".square");
    if (!squareEl) return;
    onSquareClick(squareEl.dataset.square);
  });

  // Any left click anywhere clears square highlights and arrows.
  document.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (state.highlights.size === 0 && state.arrows.length === 0) return;
    state.highlights.clear();
    state.arrows = [];
    els.board
      .querySelectorAll(".square.highlighted")
      .forEach((el) => el.classList.remove("highlighted"));
    renderArrows();
  });

  // Right-click / right-drag annotation layer.
  els.board.parentElement.addEventListener("contextmenu", (event) => {
    event.preventDefault();
  });

  els.board.addEventListener("pointerdown", (event) => {
    if (event.button !== 2) return;
    const squareEl = event.target.closest(".square");
    if (!squareEl) return;
    event.preventDefault();
    if (state.pendingPromotion) return;

    rightDrag = {
      from: squareEl.dataset.square,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      to: null,
    };
    try {
      els.board.setPointerCapture(event.pointerId);
    } catch (err) {
      /* pointer capture is best-effort */
    }
  });

  els.board.addEventListener("pointermove", (event) => {
    if (!rightDrag || event.pointerId !== rightDrag.pointerId) return;
    event.preventDefault();

    const distance = Math.hypot(
      event.clientX - rightDrag.startX,
      event.clientY - rightDrag.startY
    );
    rightDrag.moved = distance > 8;

    const overSquare = squareAtClient(event.clientX, event.clientY);
    if (overSquare && overSquare !== rightDrag.from) {
      rightDrag.to = squareToPoint(overSquare);
    } else if (rightDrag.moved) {
      const point = clientToPoint(event.clientX, event.clientY);
      const origin = squareToPoint(rightDrag.from);
      const target =
        overSquare === rightDrag.from ||
        Math.hypot(point.x - origin.x, point.y - origin.y) < 0.2
          ? null
          : point;
      rightDrag.to = target;
    } else {
      rightDrag.to = null;
    }
    renderArrows();
  });

  function finishRightDrag(event, cancelled) {
    if (!rightDrag || event.pointerId !== rightDrag.pointerId) return;
    const drag = rightDrag;
    rightDrag = null;
    try {
      els.board.releasePointerCapture(event.pointerId);
    } catch (err) {
      /* ignore */
    }

    if (!cancelled) {
      const overSquare = squareAtClient(event.clientX, event.clientY);
      if (drag.moved && overSquare && overSquare !== drag.from) {
        const index = state.arrows.findIndex(
          (arrow) => arrow.from === drag.from && arrow.to === overSquare
        );
        if (index >= 0) {
          state.arrows.splice(index, 1);
        } else {
          state.arrows.push({ from: drag.from, to: overSquare });
        }
      } else if (!drag.moved || overSquare === drag.from) {
        if (state.highlights.has(drag.from)) {
          state.highlights.delete(drag.from);
        } else {
          state.highlights.add(drag.from);
        }
        renderBoard();
      }
    }
    renderArrows();
  }

  els.board.addEventListener("pointerup", (event) => {
    if (event.button === 2 || rightDrag) finishRightDrag(event, false);
  });

  els.board.addEventListener("pointercancel", (event) => {
    if (rightDrag) finishRightDrag(event, true);
  });

  els.eloSlider.addEventListener("input", () => {
    state.elo = Number(els.eloSlider.value);
    updateEloUI();
    renderPlayers();
  });

  els.promotion.addEventListener("click", (event) => {
    if (event.target === els.promotion) {
      closePromotion();
      state.selected = null;
      renderBoard();
    }
  });

  els.newGame.addEventListener("click", () => {
    newGame();
  });

  els.rematch.addEventListener("click", () => {
    newGame();
  });

  els.flipBoard.addEventListener("click", () => {
    state.orientation = opposite(state.orientation);
    state.selected = null;
    renderAll();
  });

  // Changing time / side only takes effect on New Game; Elo applies live.
  updateEloUI();
  renderAll();
  setInterval(tick, 100);
  newGame();
})();

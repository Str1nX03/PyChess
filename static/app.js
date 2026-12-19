(() => {
  "use strict";

  const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  const FILES = "abcdefgh";
  const GLYPHS = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
  const PROMO_ORDER = ["q", "r", "b", "n"];
  const PROMO_GLYPHS = { q: "♛", r: "♜", b: "♝", n: "♞" };
  const PROMO_NAMES = { q: "Queen", r: "Rook", b: "Bishop", n: "Knight" };
  const LEVEL_NAMES = { easy: "Easy", medium: "Medium", hard: "Hard", max: "Maximum" };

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
    promotion: document.getElementById("promotion"),
    promotionOptions: document.getElementById("promotion-options"),
    gameOver: document.getElementById("game-over"),
    gameOverTitle: document.getElementById("game-over-title"),
    gameOverSub: document.getElementById("game-over-sub"),
    timeSelect: document.getElementById("time-select"),
    sideSelect: document.getElementById("side-select"),
    levelSelect: document.getElementById("level-select"),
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
    difficulty: "medium",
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

  function renderBoard() {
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
        const level = LEVEL_NAMES[state.difficulty] || state.difficulty;
        els[`${side}Sub`].textContent = state.thinking
          ? `Level: ${level} · Thinking…`
          : `Level: ${level}`;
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
    let hint = "Click a piece, then a highlighted square to move.";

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

  async function engineTurn(token) {
    if (token !== state.gameToken) return;
    state.thinking = true;
    state.selected = null;
    state.error = null;
    closePromotion();
    renderAll();

    try {
      const res = await api("/api/engine/move", {
        fen: state.fen,
        difficulty: state.difficulty,
      });
      if (token !== state.gameToken) return;
      if (state.gameOver) {
        state.thinking = false;
        renderAll();
        return;
      }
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
    state.difficulty = els.levelSelect.value;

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

  // Changing time / side / difficulty only takes effect on New Game.
  renderAll();
  setInterval(tick, 100);
  newGame();
})();

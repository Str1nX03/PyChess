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
  const ARROW_HINT_COLOR = "#68b5ff";
  const ARROW_BEST_COLOR = "#f5b841";
  const MISTAKE_CLASSES = new Set(["inaccuracy", "mistake", "blunder"]);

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

    recommender: document.getElementById("recommender"),
    recToggle: document.getElementById("rec-toggle"),
    recMeta: document.getElementById("rec-meta"),
    recRefresh: document.getElementById("rec-refresh"),
    recList: document.getElementById("rec-list"),

    tabBtns: Array.from(document.querySelectorAll(".tab-btn")),
    tabPanes: {
      moves: document.getElementById("tab-moves"),
      coach: document.getElementById("tab-coach"),
      practice: document.getElementById("tab-practice"),
    },
    coachBadge: document.getElementById("coach-badge"),
    coachSummary: document.getElementById("coach-summary"),
    coachReviewAll: document.getElementById("coach-review-all"),
    coachActive: document.getElementById("coach-active"),
    coachFeed: document.getElementById("coach-feed"),

    practiceSelect: document.getElementById("practice-select"),
    practiceStart: document.getElementById("practice-start"),
    practiceFromGame: document.getElementById("practice-from-game"),
    practiceExit: document.getElementById("practice-exit"),
    practiceCard: document.getElementById("practice-card"),
    practiceMistakes: document.getElementById("practice-mistakes"),
  };

  const state = {
    mode: "game", // "game" | "practice"
    activeTab: "moves", // "moves" | "coach" | "practice"
    engineMode: "native", // "native" | "wasm" (auto-detected via /api/health)

    fen: START_FEN,
    turn: "w",
    legal: [],
    selected: null,
    orientation: "w",
    playerColor: "w",
    elo: 2000,
    highlights: new Set(),
    arrows: [],
    previewArrow: null,
    hoverArrow: null,
    hintSquare: null,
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

    recOpen: true,
    recMoves: [],
    recDepth: 16,
    recLoading: false,
    recError: null,
    recExpandedIndex: null,

    coachReviews: new Map(), // historyIndex -> analysis payload
    selectedCoachIndex: null,
    coachReviewingAll: false,

    drills: [],
    practice: null, // active practice session state
    gameSnapshot: null, // preserved live game when in practice mode
  };

  let evalSeq = 0;
  let recommendSeq = 0;
  let rightDrag = null;
  let pendingAnimations = [];

  /* ------------------------------------------------------------------ */
  /* Browser Stockfish WASM fallback (used on serverless hosts like Vercel) */
  /* ------------------------------------------------------------------ */

  const wasmSupported =
    typeof WebAssembly === "object" &&
    WebAssembly.validate(
      Uint8Array.of(0x0, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00)
    );
  const WASM_WORKER_URL = wasmSupported
    ? "/static/vendor/stockfish.wasm.js"
    : "/static/vendor/stockfish.js";
  const wasmAnalysisCache = new Map();

  class WasmStockfish {
    constructor() {
      this.worker = null;
      this.readyPromise = null;
      this.queue = Promise.resolve();
      this.options = {};
      this.listener = null;
    }

    init() {
      if (this.readyPromise) return this.readyPromise;
      this.readyPromise = new Promise((resolve, reject) => {
        try {
          const worker = new Worker(WASM_WORKER_URL);
          this.worker = worker;
          const onMsg = (ev) => {
            const line = String(ev.data || "").trim();
            if (!line) return;
            if (this.listener) this.listener(line);
            if (line === "uciok") {
              worker.postMessage("isready");
            } else if (line === "readyok") {
              resolve();
            }
          };
          worker.addEventListener("message", onMsg);
          worker.addEventListener("error", (err) => {
            reject(new Error(err.message || "Failed to load browser Stockfish worker"));
          });
          worker.postMessage("uci");
        } catch (err) {
          reject(err);
        }
      });
      return this.readyPromise;
    }

    run(fen, { skill = 20, multipv = 1, depth = 11, timeoutMs = 4000 } = {}) {
      const task = async () => {
        await this.init();
        const worker = this.worker;

        const wanted = {
          MultiPV: Math.max(1, Math.min(5, multipv)),
          "Skill Level": Math.max(0, Math.min(20, skill)),
        };
        for (const [name, val] of Object.entries(wanted)) {
          if (this.options[name] !== val) {
            worker.postMessage(`setoption name ${name} value ${val}`);
            this.options[name] = val;
          }
        }

        return new Promise((resolve) => {
          const slots = new Map();
          let settled = false;
          let timer = null;

          const finish = (bestmove) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            this.listener = null;
            const lines = Array.from(slots.keys())
              .sort((a, b) => a - b)
              .map((idx) => slots.get(idx))
              .filter((entry) => entry.type && entry.pv.length > 0);
            resolve({ bestmove, lines });
          };

          this.listener = (line) => {
            if (line.startsWith("info ")) {
              const mpvMatch = line.match(/\bmultipv (\d+)/);
              const mpv = mpvMatch ? Number(mpvMatch[1]) : 1;
              let entry = slots.get(mpv);
              if (!entry) {
                entry = { type: null, value: null, pv: [] };
                slots.set(mpv, entry);
              }
              const scoreMatch = line.match(/\bscore (cp|mate) (-?\d+)/);
              if (scoreMatch) {
                entry.type = scoreMatch[1];
                entry.value = Number(scoreMatch[2]);
              }
              const pvMatch = line.match(
                /\bpv ([a-h][1-8][a-h][1-8][qrbn]?(?: [a-h][1-8][a-h][1-8][qrbn]?)*)/
              );
              if (pvMatch) {
                entry.pv = pvMatch[1].split(" ");
              }
            } else if (line.startsWith("bestmove")) {
              const parts = line.split(/\s+/);
              finish(parts[1] || null);
            }
          };

          timer = setTimeout(() => {
            if (!settled) worker.postMessage("stop");
          }, timeoutMs);

          worker.postMessage(`position fen ${fen}`);
          worker.postMessage(`go depth ${Math.max(1, depth)}`);
        });
      };

      const chained = this.queue.then(task, task);
      this.queue = chained.catch(() => {});
      return chained;
    }
  }

  const wasmEngine = new WasmStockfish();
  const wasmAnalyzer = new WasmStockfish();

  function eloToSkill(elo) {
    return Math.max(0, Math.min(20, Math.round(((elo - ELO_MIN) / (ELO_MAX - ELO_MIN)) * 20)));
  }

  async function wasmCachedAnalysis(fen, { depth = 11, multipv = 3, timeoutMs = 2500 } = {}) {
    const key = `${fen.trim()}|${depth}|${multipv}`;
    if (wasmAnalysisCache.has(key)) {
      const hit = wasmAnalysisCache.get(key);
      wasmAnalysisCache.delete(key);
      wasmAnalysisCache.set(key, hit);
      return hit;
    }
    const { lines } = await wasmAnalyzer.run(fen, {
      skill: 20,
      multipv,
      depth,
      timeoutMs,
    });
    wasmAnalysisCache.set(key, lines);
    if (wasmAnalysisCache.size > 200) {
      const oldest = wasmAnalysisCache.keys().next().value;
      wasmAnalysisCache.delete(oldest);
    }
    return lines;
  }

  async function detectEngineMode() {
    try {
      const health = await api("/api/health", null, "GET");
      state.engineMode = health && health.available ? "native" : "wasm";
    } catch (err) {
      state.engineMode = "wasm";
    }
    if (state.engineMode === "wasm") {
      // Warm up Web Workers silently in the background.
      wasmEngine.init().catch(() => {});
      wasmAnalyzer.init().catch(() => {});
    }
  }

  const engineModeReady = detectEngineMode();

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  const opposite = (color) => (color === "w" ? "b" : "w");

  async function api(path, body = null, method = "POST") {
    let response;
    try {
      const options = { method, headers: {} };
      if (method !== "GET" && body !== null) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
      }
      response = await fetch(path, options);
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
      const detail =
        data && typeof data.detail === "string"
          ? data.detail
          : `Request failed (${response.status})`;
      throw new Error(detail);
    }
    return data;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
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

  function createArrowElement(from, to, opts = {}) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    if (length < 0.05) return null;
    const ux = dx / length;
    const uy = dy / length;
    const kind = opts.kind || "user";
    const color =
      kind === "hint"
        ? ARROW_HINT_COLOR
        : kind === "best"
        ? ARROW_BEST_COLOR
        : ARROW_COLOR;
    const marker =
      kind === "hint"
        ? "url(#arrowhead-hint)"
        : kind === "best"
        ? "url(#arrowhead-best)"
        : "url(#arrowhead)";

    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", from.x.toFixed(3));
    line.setAttribute("y1", from.y.toFixed(3));
    line.setAttribute("x2", (to.x - ux * 0.24).toFixed(3));
    line.setAttribute("y2", (to.y - uy * 0.24).toFixed(3));
    line.setAttribute("stroke", color);
    line.setAttribute("stroke-width", opts.width || "0.135");
    line.setAttribute("stroke-linecap", "round");
    line.setAttribute("marker-end", marker);
    line.setAttribute("opacity", opts.temporary ? "0.55" : "0.86");
    return line;
  }

  function renderArrows() {
    const layer = els.arrowLayer;
    layer.replaceChildren();

    const activePreview = state.hoverArrow || state.previewArrow;
    if (activePreview && activePreview.from !== activePreview.to) {
      const previewLine = createArrowElement(
        squareToPoint(activePreview.from),
        squareToPoint(activePreview.to),
        { kind: activePreview.kind || "best", temporary: true, width: "0.15" }
      );
      if (previewLine) layer.appendChild(previewLine);
    }

    for (const arrow of state.arrows) {
      if (arrow.from === arrow.to) continue;
      const line = createArrowElement(
        squareToPoint(arrow.from),
        squareToPoint(arrow.to),
        { kind: "user", temporary: false }
      );
      if (line) layer.appendChild(line);
    }

    if (rightDrag && rightDrag.moved && rightDrag.to) {
      const line = createArrowElement(
        squareToPoint(rightDrag.from),
        rightDrag.to,
        { kind: "user", temporary: true }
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

  function activeMoveColor() {
    return state.mode === "practice" && state.practice
      ? state.practice.moverColor
      : state.playerColor;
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
    const moverColor = activeMoveColor();
    const playerCanMove =
      !state.gameOver &&
      !state.thinking &&
      !state.busy &&
      !state.pendingPromotion &&
      state.turn === moverColor &&
      (state.mode !== "practice" || !state.practice?.awaitingRetry);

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
    const ranks =
      state.orientation === "w"
        ? [8, 7, 6, 5, 4, 3, 2, 1]
        : [1, 2, 3, 4, 5, 6, 7, 8];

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
          if (piece.color === moverColor) squareEl.classList.add("has-player-piece");
          const pieceEl = document.createElement("span");
          pieceEl.className = `piece ${piece.color}`;
          pieceEl.textContent = GLYPHS[piece.type];
          squareEl.appendChild(pieceEl);
        }

        if (
          state.lastMove &&
          (square === state.lastMove.from || square === state.lastMove.to)
        ) {
          squareEl.classList.add("last-move");
        }
        if (state.selected === square) squareEl.classList.add("selected");
        if (checkSquare === square) squareEl.classList.add("check");
        if (state.highlights.has(square)) squareEl.classList.add("highlighted");
        if (state.hintSquare === square) squareEl.classList.add("hint-square");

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
    renderArrows();
  }

  function renderPlayers() {
    const bottomColor = state.orientation;
    const topColor = opposite(bottomColor);

    if (state.mode === "practice" && state.practice) {
      const configurePractice = (color, side) => {
        const isMover = color === state.practice.moverColor;
        const colorName = color === "w" ? "White" : "Black";
        const avatar = els[`${side}Avatar`];
        avatar.textContent = color === "w" ? "♔" : "♚";
        avatar.className = `avatar ${color}`;
        els[`${side}Name`].textContent = isMover ? "Practice (You)" : "Coach Target";
        els[`${side}Sub`].textContent = isMover
          ? `${colorName} to play`
          : state.practice.title;
      };
      configurePractice(topColor, "top");
      configurePractice(bottomColor, "bottom");
      return;
    }

    const configure = (color, side) => {
      const isPlayer = color === state.playerColor;
      const colorName = color === "w" ? "White" : "Black";
      const avatar = els[`${side}Avatar`];
      avatar.textContent = color === "w" ? "♔" : "♚";
      avatar.className = `avatar ${color}`;
      els[`${side}Name`].textContent = isPlayer ? "You" : "Stockfish 13";
      if (isPlayer) {
        els[`${side}Sub`].textContent = `Playing ${colorName}${
          state.tc.base == null ? " · Unlimited" : ""
        }`;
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

    if (state.mode === "practice") {
      [
        [topColor, els.topStrip, els.topClock],
        [bottomColor, els.bottomStrip, els.bottomClock],
      ].forEach(([color, strip, clock]) => {
        const active = !state.gameOver && state.turn === color;
        clock.textContent = active ? "DRILL" : "—";
        clock.classList.toggle("active", active);
        clock.classList.remove("low");
        strip.classList.toggle("active", active);
      });
      return;
    }

    const unlimited = state.tc.base == null;
    const update = (color, strip, clock) => {
      const active =
        state.started && !state.gameOver && state.activeClock === color;
      clock.textContent = unlimited ? "∞" : formatClock(state.remaining[color]);
      clock.classList.toggle("active", active);
      clock.classList.toggle(
        "low",
        !unlimited && state.remaining[color] <= 10000
      );
      strip.classList.toggle("active", active);
    };

    update(topColor, els.topStrip, els.topClock);
    update(bottomColor, els.bottomStrip, els.bottomClock);
  }

  function getActiveHistory() {
    if (state.mode === "practice" && state.gameSnapshot) {
      return state.gameSnapshot.history;
    }
    return state.history;
  }

  function getActiveReviews() {
    if (state.mode === "practice" && state.gameSnapshot) {
      return state.gameSnapshot.coachReviews;
    }
    return state.coachReviews;
  }

  function renderMoves() {
    const history = getActiveHistory();
    const reviews = getActiveReviews();

    els.moves.replaceChildren();
    if (history.length === 0) {
      els.moves.appendChild(el("div", "moves-empty", "No moves yet"));
      return;
    }

    const lastIndex = history.length - 1;
    let index = 0;
    let moveNumber = 1;

    while (index < history.length) {
      const row = el("div", "move-row");
      row.appendChild(el("span", "move-num", `${moveNumber}.`));

      for (let slot = 0; slot < 2; slot += 1) {
        const entryIndex = index;
        const entry = history[entryIndex];
        const cell = el("span", "move-san");
        if (entry) {
          cell.classList.add("clickable");
          if (entryIndex === lastIndex) cell.classList.add("latest");
          cell.appendChild(el("span", null, entry.san));

          const review = reviews.get(entryIndex);
          if (review) {
            const badge = el(
              "span",
              `move-badge cls-${review.classification}`,
              review.symbol
            );
            badge.title = `${review.label} (${review.eval_before.label} → ${review.eval_after.label})`;
            cell.appendChild(badge);
          }

          cell.title = "Inspect move with AI Coach";
          cell.addEventListener("click", () => {
            inspectMoveWithCoach(entryIndex);
          });
          index += 1;
        }
        row.appendChild(cell);
      }

      els.moves.appendChild(row);
      moveNumber += 1;
    }

    els.moves.scrollTop = els.moves.scrollHeight;
  }

  function renderRecommender() {
    els.recommender.classList.toggle("collapsed", !state.recOpen);
    els.recToggle.setAttribute("aria-expanded", String(state.recOpen));

    const drillHidden =
      state.mode === "practice" &&
      state.practice &&
      state.practice.kind !== "free" &&
      !state.practice.solved &&
      !state.practice.revealed;

    if (state.recLoading) {
      els.recMeta.textContent = "Analyzing…";
      els.recMeta.classList.add("busy");
    } else {
      els.recMeta.textContent = `d${state.recDepth}`;
      els.recMeta.classList.remove("busy");
    }

    els.recList.replaceChildren();

    if (!state.recOpen) return;

    if (drillHidden) {
      els.recList.appendChild(
        el("div", "rec-empty", "Hidden during drill — click ↻ to peek.")
      );
      return;
    }

    if (state.recError) {
      els.recList.appendChild(el("div", "rec-empty", state.recError));
      return;
    }

    if (state.gameOver) {
      els.recList.appendChild(
        el("div", "rec-empty", "Game over — no further moves.")
      );
      return;
    }

    if (state.recMoves.length === 0) {
      els.recList.appendChild(
        el(
          "div",
          "rec-empty",
          state.recLoading ? "Calculating top 3 moves…" : "Click ↻ to analyze position."
        )
      );
      return;
    }

    const canPlay =
      !state.gameOver &&
      !state.thinking &&
      !state.busy &&
      !state.pendingPromotion &&
      state.turn === activeMoveColor() &&
      (state.mode !== "practice" || !state.practice?.awaitingRetry);

    state.recMoves.forEach((item, idx) => {
      const expanded = state.recExpandedIndex === idx;
      const row = el("div", `rec-row${expanded ? " expanded" : ""}`);

      const main = el("div", "rec-row-main");
      main.appendChild(el("span", "rec-rank", `${item.rank}.`));
      main.appendChild(el("span", "rec-san", item.san));

      const scoreCls =
        item.score_value > 25
          ? "pos"
          : item.score_value < -25
          ? "neg"
          : "";
      main.appendChild(
        el("span", `rec-score ${scoreCls}`, item.score_label)
      );

      const playBtn = el("button", "rec-play", "▶");
      playBtn.type = "button";
      playBtn.title = canPlay ? `Play ${item.san}` : "Wait for your turn";
      playBtn.disabled = !canPlay;
      playBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (!canPlay) return;
        state.hoverArrow = null;
        if (state.mode === "practice") {
          submitPracticeMove(item.from, item.to, item.promotion);
        } else {
          submitPlayerMove(item.from, item.to, item.promotion);
        }
      });
      main.appendChild(playBtn);

      main.addEventListener("mouseenter", () => {
        state.hoverArrow = { from: item.from, to: item.to, kind: "hint" };
        renderArrows();
      });
      main.addEventListener("mouseleave", () => {
        state.hoverArrow = null;
        renderArrows();
      });
      main.addEventListener("click", () => {
        if (state.recExpandedIndex === idx) {
          state.recExpandedIndex = null;
          state.previewArrow = null;
        } else {
          state.recExpandedIndex = idx;
          state.previewArrow = { from: item.from, to: item.to, kind: "best" };
        }
        renderRecommender();
        renderArrows();
      });

      row.appendChild(main);
      row.appendChild(el("div", "rec-pv", item.pv_text || item.san));
      els.recList.appendChild(row);
    });
  }

  function renderCoachTab() {
    const history = getActiveHistory();
    const reviews = getActiveReviews();

    let mistakeCount = 0;
    for (const review of reviews.values()) {
      if (MISTAKE_CLASSES.has(review.classification)) mistakeCount += 1;
    }

    if (mistakeCount > 0) {
      els.coachBadge.hidden = false;
      els.coachBadge.textContent = String(mistakeCount);
    } else {
      els.coachBadge.hidden = true;
    }

    const playerMoveCount = history.filter(
      (h) => h.color === (state.mode === "practice" && state.gameSnapshot ? state.gameSnapshot.playerColor : state.playerColor)
    ).length;

    if (state.coachReviewingAll) {
      els.coachSummary.textContent = "Reviewing game moves…";
    } else if (reviews.size === 0) {
      els.coachSummary.textContent = "Play a move for live feedback";
    } else {
      els.coachSummary.textContent = `${reviews.size} move${
        reviews.size === 1 ? "" : "s"
      } reviewed · ${mistakeCount} issue${mistakeCount === 1 ? "" : "s"}`;
    }

    els.coachReviewAll.disabled =
      state.coachReviewingAll || history.length === 0 || playerMoveCount === 0;

    els.coachActive.replaceChildren();
    els.coachFeed.replaceChildren();

    if (reviews.size === 0) {
      els.coachActive.appendChild(
        el(
          "div",
          "coach-empty",
          "Make a move to get engine-backed classification, tactical motif detection, and line explanations."
        )
      );
      return;
    }

    const sortedKeys = Array.from(reviews.keys()).sort((a, b) => b - a);
    const activeKey =
      state.selectedCoachIndex !== null && reviews.has(state.selectedCoachIndex)
        ? state.selectedCoachIndex
        : sortedKeys[0];
    const active = reviews.get(activeKey);

    if (active) {
      const card = el("div", "coach-card");
      const top = el("div", "coach-card-top");
      const pill = el(
        "span",
        `coach-class-pill cls-${active.classification}`,
        `${active.symbol} ${active.label}`
      );
      const shift = el(
        "span",
        "coach-eval-shift",
        `${active.eval_before.label} → ${active.eval_after.label}`
      );
      top.appendChild(pill);
      top.appendChild(shift);
      card.appendChild(top);

      const moveNum = Math.floor(activeKey / 2) + 1;
      const prefix = active.turn === "w" ? `${moveNum}. ` : `${moveNum}... `;
      card.appendChild(el("div", "coach-headline", `${prefix}${active.headline}`));
      card.appendChild(el("div", "coach-text", active.explanation));

      if (active.motifs && active.motifs.length > 0) {
        const motifsRow = el("div", "coach-motifs");
        active.motifs.forEach((m) => {
          motifsRow.appendChild(el("span", "motif-chip", m));
        });
        card.appendChild(motifsRow);
      }

      if (active.line_text) {
        card.appendChild(
          el("div", "coach-line", `${active.line_label || "Line"}: ${active.line_text}`)
        );
      }

      const actions = el("div", "coach-card-actions");
      if (active.best_move) {
        const showBtn = el("button", "btn-mini", "Show best arrow");
        showBtn.type = "button";
        showBtn.addEventListener("click", () => {
          state.previewArrow = {
            from: active.best_move.from,
            to: active.best_move.to,
            kind: "best",
          };
          renderArrows();
        });
        actions.appendChild(showBtn);
      }

      const practiceBtn = el(
        "button",
        `btn-mini${MISTAKE_CLASSES.has(active.classification) ? " primary-soft" : ""}`,
        MISTAKE_CLASSES.has(active.classification) ? "Retry in Practice" : "Practice position"
      );
      practiceBtn.type = "button";
      practiceBtn.addEventListener("click", () => {
        startMistakePractice(active, activeKey);
      });
      actions.appendChild(practiceBtn);

      card.appendChild(actions);
      els.coachActive.appendChild(card);
    }

    sortedKeys.forEach((idx) => {
      const item = reviews.get(idx);
      const btn = el(
        "button",
        `coach-feed-item${idx === activeKey ? " active" : ""}`
      );
      btn.type = "button";

      const badge = el(
        "span",
        `move-badge cls-${item.classification}`,
        item.symbol
      );
      const moveNum = Math.floor(idx / 2) + 1;
      const prefix = item.turn === "w" ? `${moveNum}. ` : `${moveNum}... `;
      const moveText = el(
        "span",
        "coach-feed-move",
        `${prefix}${item.move.san} · ${item.label}`
      );
      const evalSpan = el("span", "coach-eval-shift", item.eval_after.label);

      btn.appendChild(badge);
      btn.appendChild(moveText);
      btn.appendChild(evalSpan);
      btn.addEventListener("click", () => {
        state.selectedCoachIndex = idx;
        renderCoachTab();
      });
      els.coachFeed.appendChild(btn);
    });
  }

  function renderPracticeTab() {
    els.practiceExit.hidden = state.mode !== "practice";
    els.practiceFromGame.disabled = state.mode === "practice" && state.practice?.kind === "free";

    els.practiceCard.replaceChildren();
    if (state.mode === "practice" && state.practice) {
      const p = state.practice;
      const box = el("div", "practice-box");

      const kicker = el("div", "practice-kicker");
      kicker.appendChild(el("span", null, p.category || "Practice"));
      kicker.appendChild(
        el("span", null, p.solved ? "Solved" : p.moverColor === "w" ? "White to move" : "Black to move")
      );
      box.appendChild(kicker);

      box.appendChild(el("div", "practice-title", p.title));
      box.appendChild(el("div", "practice-goal", p.goal));

      if (p.hintText) {
        const fb = el("div", "practice-feedback", p.hintText);
        box.appendChild(fb);
      }

      if (p.feedback) {
        const fb = el(
          "div",
          `practice-feedback ${p.feedback.passed ? "pass" : "fail"}`
        );
        fb.appendChild(
          el("div", "coach-headline", p.feedback.headline)
        );
        fb.appendChild(
          el("div", "coach-text", p.feedback.explanation)
        );
        if (p.feedback.motifs && p.feedback.motifs.length > 0) {
          const row = el("div", "coach-motifs");
          p.feedback.motifs.forEach((m) => row.appendChild(el("span", "motif-chip", m)));
          fb.appendChild(row);
        }
        if (p.feedback.line_text && (p.feedback.passed || p.revealed)) {
          fb.appendChild(
            el("div", "coach-line", `${p.feedback.line_label || "Line"}: ${p.feedback.line_text}`)
          );
        }
        box.appendChild(fb);
      }

      const actions = el("div", "practice-card-actions");

      if (p.awaitingRetry) {
        const retryBtn = el("button", "btn-mini primary-soft", "Undo now");
        retryBtn.type = "button";
        retryBtn.addEventListener("click", () => retryPracticePosition({ keepFeedback: true }));
        actions.appendChild(retryBtn);
      }

      if (p.kind === "free" && p.undoStack && p.undoStack.length > 0 && !state.thinking && !state.busy) {
        const undoBtn = el("button", "btn-mini", "Undo");
        undoBtn.type = "button";
        undoBtn.addEventListener("click", undoFreePractice);
        actions.appendChild(undoBtn);
      }

      if (!p.solved && !p.awaitingRetry && !state.thinking) {
        const hintBtn = el("button", "btn-mini", p.hintLevel > 0 ? "Show arrow" : "Hint");
        hintBtn.type = "button";
        hintBtn.addEventListener("click", triggerPracticeHint);
        actions.appendChild(hintBtn);
      }

      if (!p.solved && !p.revealed && !state.thinking) {
        const solBtn = el("button", "btn-mini", "Solution");
        solBtn.type = "button";
        solBtn.addEventListener("click", revealPracticeSolution);
        actions.appendChild(solBtn);
      }

      if (p.solved && p.kind !== "free" && !state.gameOver) {
        const keepBtn = el("button", "btn-mini", "Keep playing");
        keepBtn.type = "button";
        keepBtn.addEventListener("click", switchPracticeToFreePlay);
        actions.appendChild(keepBtn);
      }

      if (p.kind === "drill" && state.drills.length > 1) {
        const nextBtn = el(
          "button",
          `btn-mini${p.solved ? " primary-soft" : ""}`,
          "Next drill →"
        );
        nextBtn.type = "button";
        nextBtn.addEventListener("click", startNextDrill);
        actions.appendChild(nextBtn);
      }

      const resetBtn = el("button", "btn-mini", "Reset");
      resetBtn.type = "button";
      resetBtn.addEventListener("click", resetPracticePosition);
      actions.appendChild(resetBtn);

      box.appendChild(actions);
      els.practiceCard.appendChild(box);
    } else {
      els.practiceCard.appendChild(
        el(
          "div",
          "practice-empty",
          "Choose a curated drill above, click Current board, or retry a mistake from your game below."
        )
      );
    }

    // Mistakes from the active game
    els.practiceMistakes.replaceChildren();
    const reviews = getActiveReviews();
    const mistakes = [];
    for (const [idx, review] of reviews.entries()) {
      if (MISTAKE_CLASSES.has(review.classification)) {
        mistakes.push({ idx, review });
      }
    }
    mistakes.sort((a, b) => a.idx - b.idx);

    if (mistakes.length > 0) {
      els.practiceMistakes.appendChild(
        el("div", "practice-mistakes-title", "Mistakes from this game")
      );
      mistakes.forEach(({ idx, review }) => {
        const row = el("div", "practice-mistake-row");
        const moveNum = Math.floor(idx / 2) + 1;
        const prefix = review.turn === "w" ? `${moveNum}. ` : `${moveNum}... `;
        const info = el(
          "div",
          "practice-mistake-info",
          `${prefix}${review.move.san} (${review.label} · ${review.eval_after.label})`
        );
        const btn = el("button", "btn-mini primary-soft", "Retry");
        btn.type = "button";
        btn.addEventListener("click", () => {
          startMistakePractice(review, idx);
        });
        row.appendChild(info);
        row.appendChild(btn);
        els.practiceMistakes.appendChild(row);
      });
    }
  }

  function renderTabs() {
    els.tabBtns.forEach((btn) => {
      const tab = btn.dataset.tab;
      const active = tab === state.activeTab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    Object.entries(els.tabPanes).forEach(([tab, pane]) => {
      const active = tab === state.activeTab;
      pane.classList.toggle("active", active);
      pane.hidden = !active;
    });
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
    let hint =
      "Left-click to move. Right-click to highlight, right-drag to draw arrows.";

    if (state.error) {
      text = "Error";
      kind = "error";
      hint = state.error;
    } else if (state.mode === "practice" && state.practice) {
      if (state.thinking || state.busy) {
        text = "Analyzing";
        kind = "thinking";
        hint = "Coach is evaluating your move…";
      } else if (state.practice.solved) {
        text = "Solved";
        kind = "over";
        hint = "Drill complete! Try Keep playing, Next drill, or Back to game.";
      } else if (state.practice.awaitingRetry) {
        text = "Try again";
        kind = "check";
        hint = "Not quite — sliding piece back for your next try.";
      } else {
        text = "Practice";
        kind = "your-turn";
        hint = state.practice.goal;
      }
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
    renderRecommender();
    renderTabs();
    renderMoves();
    renderCoachTab();
    renderPracticeTab();
    updateStatus();
    updateEvalUI();
  }

  /* ------------------------------------------------------------------ */
  /* Overlays                                                            */
  /* ------------------------------------------------------------------ */

  function openPromotion(from, to, promos) {
    state.pendingPromotion = { from, to, promos };
    els.promotionOptions.replaceChildren();
    const color = activeMoveColor();

    for (const promo of PROMO_ORDER) {
      if (!promos.includes(promo)) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "promo-btn";
      button.title = PROMO_NAMES[promo];
      button.setAttribute("aria-label", PROMO_NAMES[promo]);
      const glyph = document.createElement("span");
      glyph.className = `glyph ${color}`;
      glyph.textContent = PROMO_GLYPHS[promo];
      button.appendChild(glyph);
      button.addEventListener("click", () => {
        const pending = state.pendingPromotion;
        closePromotion();
        if (pending) {
          if (state.mode === "practice") {
            submitPracticeMove(pending.from, pending.to, promo);
          } else {
            submitPlayerMove(pending.from, pending.to, promo);
          }
        }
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
    if (state.mode === "practice") return;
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
  /* Recommender & AI Coach                                              */
  /* ------------------------------------------------------------------ */

  async function requestRecommend(token, force = false) {
    if (state.gameOver) {
      state.recMoves = [];
      state.recLoading = false;
      renderRecommender();
      return;
    }
    if (!state.recOpen && !force) return;
    if (
      state.mode === "practice" &&
      state.practice &&
      state.practice.kind !== "free" &&
      !state.practice.solved &&
      !state.practice.revealed &&
      !force
    ) {
      state.recMoves = [];
      state.recLoading = false;
      renderRecommender();
      return;
    }

    const seq = (recommendSeq += 1);
    const fen = state.fen;
    state.recLoading = true;
    state.recError = null;
    state.recExpandedIndex = null;
    renderRecommender();

    try {
      let res;
      if (state.engineMode === "wasm") {
        const wasmDepth = Math.min(12, state.recDepth);
        const lines = await wasmCachedAnalysis(fen, {
          depth: wasmDepth,
          multipv: 3,
          timeoutMs: 2500,
        });
        res = await api("/api/recommend/format", {
          fen,
          lines,
          depth: wasmDepth,
        });
      } else {
        res = await api("/api/recommend", {
          fen,
          depth: state.recDepth,
        });
      }
      if (seq !== recommendSeq || token !== state.gameToken) return;
      state.recLoading = false;
      state.recMoves = res.moves || [];
      renderRecommender();
    } catch (err) {
      if (seq !== recommendSeq || token !== state.gameToken) return;
      state.recLoading = false;
      state.recError = err.message;
      renderRecommender();
    }
  }

  async function analyzeHistoryMove(historyIndex, token, { focus = false } = {}) {
    const history = getActiveHistory();
    const reviews = getActiveReviews();
    const entry = history[historyIndex];
    if (!entry || !entry.fenBefore || !entry.move) return null;

    if (reviews.has(historyIndex)) {
      if (focus) {
        state.selectedCoachIndex = historyIndex;
        renderCoachTab();
      }
      return reviews.get(historyIndex);
    }

    try {
      let res;
      if (state.engineMode === "wasm") {
        const linesBefore = await wasmCachedAnalysis(entry.fenBefore, {
          depth: 11,
          multipv: 3,
          timeoutMs: 2200,
        });
        const bestPv = (linesBefore[0] && linesBefore[0].pv) || [];
        const bestUci = bestPv[0] || null;
        let fenAfter = entry.fenAfter;
        if (!fenAfter) {
          const mvRes = await api("/api/move", {
            fen: entry.fenBefore,
            from: entry.move.from,
            to: entry.move.to,
            promotion: entry.move.promotion,
          });
          fenAfter = mvRes.fen;
        }
        let linesAfter = null;
        if (!(entry.move.uci === bestUci && bestPv.length >= 2)) {
          linesAfter = await wasmCachedAnalysis(fenAfter, {
            depth: 10,
            multipv: 1,
            timeoutMs: 1800,
          });
        }
        res = await api("/api/coach/analyze_lines", {
          fen: entry.fenBefore,
          from: entry.move.from,
          to: entry.move.to,
          promotion: entry.move.promotion,
          lines_before: linesBefore,
          lines_after: linesAfter,
        });
      } else {
        res = await api("/api/coach/analyze", {
          fen: entry.fenBefore,
          from: entry.move.from,
          to: entry.move.to,
          promotion: entry.move.promotion,
        });
      }
      const expectedToken =
        state.mode === "practice" && state.gameSnapshot
          ? state.gameSnapshot.originToken
          : state.gameToken;
      if (token !== expectedToken) return null;
      reviews.set(historyIndex, res);
      if (focus || state.selectedCoachIndex === null || historyIndex >= state.selectedCoachIndex) {
        state.selectedCoachIndex = historyIndex;
      }
      renderMoves();
      renderCoachTab();
      renderPracticeTab();
      return res;
    } catch (err) {
      console.error("Coach analysis failed:", err);
      return null;
    }
  }

  async function inspectMoveWithCoach(historyIndex) {
    state.activeTab = "coach";
    state.selectedCoachIndex = historyIndex;
    renderTabs();
    const reviews = getActiveReviews();
    if (reviews.has(historyIndex)) {
      renderCoachTab();
      return;
    }
    const token =
      state.mode === "practice" && state.gameSnapshot
        ? state.gameSnapshot.originToken
        : state.gameToken;
    els.coachSummary.textContent = "Analyzing move…";
    await analyzeHistoryMove(historyIndex, token, { focus: true });
  }

  async function reviewAllMoves() {
    if (state.coachReviewingAll) return;
    const history = getActiveHistory();
    const reviews = getActiveReviews();
    const targetColor =
      state.mode === "practice" && state.gameSnapshot
        ? state.gameSnapshot.playerColor
        : state.playerColor;
    const token =
      state.mode === "practice" && state.gameSnapshot
        ? state.gameSnapshot.originToken
        : state.gameToken;

    state.coachReviewingAll = true;
    renderCoachTab();
    try {
      for (let i = 0; i < history.length; i += 1) {
        if (history[i].color !== targetColor) continue;
        if (reviews.has(i)) continue;
        await analyzeHistoryMove(i, token, { focus: false });
      }
    } finally {
      state.coachReviewingAll = false;
      renderCoachTab();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Game flow                                                           */
  /* ------------------------------------------------------------------ */

  function buildAnimationsForMove(move) {
    const animations = [];
    if (!move) return animations;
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
    return animations;
  }

  function applyState(res, move, moverColor, fenBefore = null) {
    pendingAnimations = buildAnimationsForMove(move);

    state.fen = res.fen;
    state.turn = res.turn;
    state.legal = res.legal || [];
    state.check = Boolean(res.check);
    state.gameOver = Boolean(res.game_over);
    state.result = res.result || "*";
    state.reason = res.reason || null;
    state.previewArrow = null;
    state.hoverArrow = null;
    state.hintSquare = null;

    if (move) {
      state.lastMove = { from: move.from, to: move.to };
      if (state.mode === "game") {
        state.history.push({
          san: move.san,
          color: moverColor,
          fenBefore,
          fenAfter: res.fen,
          move,
        });
        onMoveApplied(moverColor);
      }
      state.highlights.clear();
      state.arrows = [];
      rightDrag = null;
    }

    evalSeq += 1;
    recommendSeq += 1;
    state.recMoves = [];
    state.recExpandedIndex = null;
    renderAll();

    if (state.gameOver && state.mode === "game") showGameOver();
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
    if (state.gameOver || state.mode !== "game") return;
    state.remaining[color] = 0;
    state.gameOver = true;
    state.activeClock = null;
    state.thinking = false;
    state.busy = false;
    state.selected = null;
    state.result = color === "w" ? "0-1" : "1-0";
    state.reason = "timeout";
    evalSeq += 1;
    recommendSeq += 1;
    closePromotion();
    renderAll();
    showGameOver();
  }

  function tick() {
    if (
      state.mode !== "game" ||
      !state.started ||
      state.gameOver ||
      !state.activeClock ||
      state.tc.base == null
    ) {
      return;
    }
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
    if (state.mode !== "game" || state.busy || state.gameOver || state.thinking) return;
    const token = state.gameToken;
    const mover = state.turn;
    const fenBefore = state.fen;
    state.busy = true;
    state.error = null;
    state.selected = null;
    renderBoard();
    updateStatus();
    updateClocksUI();

    try {
      const res = await api("/api/move", { fen: fenBefore, from, to, promotion });
      if (token !== state.gameToken || state.mode !== "game") return;
      state.busy = false;
      if (state.gameOver) {
        renderAll();
        return;
      }
      applyState(res, res.move, mover, fenBefore);
      const historyIndex = state.history.length - 1;
      // Run Coach commentary on ANALYZER in parallel while ENGINE computes its reply.
      analyzeHistoryMove(historyIndex, token, { focus: true });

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
    if (token !== state.gameToken || state.mode !== "game") return;
    const fenBefore = state.fen;
    state.thinking = true;
    state.selected = null;
    state.error = null;
    closePromotion();
    renderPlayers();
    updateClocksUI();
    updateStatus();

    try {
      let res;
      if (state.engineMode === "wasm") {
        const { bestmove } = await wasmEngine.run(fenBefore, {
          skill: eloToSkill(state.elo),
          multipv: 1,
          depth: 11,
          timeoutMs: 2500,
        });
        const chosen =
          bestmove && bestmove !== "(none)" && state.legal.includes(bestmove)
            ? bestmove
            : state.legal[0];
        if (!chosen) throw new Error("No legal moves available");
        res = await api("/api/move", {
          fen: fenBefore,
          from: chosen.slice(0, 2),
          to: chosen.slice(2, 4),
          promotion: chosen[4] || null,
        });
      } else {
        res = await api("/api/engine/move", {
          fen: fenBefore,
          elo: state.elo,
        });
      }
      if (token !== state.gameToken || state.mode !== "game") return;
      if (state.gameOver) {
        state.thinking = false;
        renderAll();
        return;
      }
      const mover = state.turn;
      state.thinking = false;
      applyState(res, res.move, mover, fenBefore);
      if (!res.game_over) {
        requestEval(token);
        requestRecommend(token);
      }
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
      let res;
      if (state.engineMode === "wasm") {
        if (state.gameOver) {
          res = await api("/api/evaluate", { fen, depth: 1 });
        } else {
          const lines = await wasmCachedAnalysis(fen, {
            depth: 10,
            multipv: 1,
            timeoutMs: 2000,
          });
          const top = lines[0] || { type: "cp", value: 0 };
          const turn = fen.split(" ")[1] || "w";
          const val = turn === "b" ? -top.value : top.value;
          res = { type: top.type, value: val };
        }
      } else {
        res = await api("/api/evaluate", { fen });
      }
      if (seq !== evalSeq || token !== state.gameToken) return;
      state.eval = { type: res.type, value: res.value };
      updateEvalUI();
    } catch (err) {
      console.error("Evaluation failed:", err);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Practice mode                                                       */
  /* ------------------------------------------------------------------ */

  function saveGameSnapshot() {
    if (state.mode === "practice" && state.gameSnapshot) return;
    state.gameSnapshot = {
      originToken: state.gameToken,
      fen: state.fen,
      turn: state.turn,
      legal: [...state.legal],
      orientation: state.orientation,
      playerColor: state.playerColor,
      history: [...state.history],
      lastMove: state.lastMove ? { ...state.lastMove } : null,
      check: state.check,
      gameOver: state.gameOver,
      result: state.result,
      reason: state.reason,
      eval: { ...state.eval },
      started: state.started,
      activeClock: state.activeClock,
      remaining: { ...state.remaining },
      coachReviews: state.coachReviews,
      selectedCoachIndex: state.selectedCoachIndex,
      recMoves: [...state.recMoves],
    };
  }

  async function enterPracticeSession(config) {
    if (state.practice && state.practice.rewindTimer) {
      clearTimeout(state.practice.rewindTimer);
    }
    saveGameSnapshot();
    const token = (state.gameToken += 1);
    evalSeq += 1;
    recommendSeq += 1;
    closePromotion();
    els.gameOver.hidden = true;

    state.mode = "practice";
    state.activeTab = "practice";
    state.thinking = false;
    state.busy = false;
    state.error = null;
    state.selected = null;
    state.highlights.clear();
    state.arrows = [];
    state.previewArrow = null;
    state.hoverArrow = null;
    state.hintSquare = null;
    state.recMoves = [];
    state.recExpandedIndex = null;

    state.practice = {
      kind: config.kind, // "drill" | "mistake" | "free"
      drillId: config.drillId || null,
      title: config.title,
      category: config.category || "Practice",
      goal: config.goal,
      initialFen: config.fen,
      moverColor: config.turn || "w",
      preAttemptState: null,
      undoStack: [],
      rewindTimer: null,
      pendingReply: null,
      hintClue: config.hintClue || "",
      hintText: null,
      hintLevel: 0,
      solved: false,
      revealed: false,
      awaitingRetry: false,
      feedback: null,
      cachedSolution: null,
    };

    state.fen = config.fen;
    state.turn = config.turn || "w";
    state.legal = config.legal || [];
    state.orientation = state.turn;
    state.lastMove = null;
    state.check = Boolean(config.check);
    state.gameOver = Boolean(config.game_over);
    state.result = config.result || "*";
    state.reason = config.reason || null;
    state.eval = { type: "cp", value: 0 };

    if (!config.legal) {
      try {
        const res = await api("/api/state", { fen: config.fen });
        if (token !== state.gameToken || state.mode !== "practice") return;
        state.turn = res.turn;
        state.legal = res.legal || [];
        state.check = Boolean(res.check);
        state.gameOver = Boolean(res.game_over);
        state.practice.moverColor = res.turn;
        state.orientation = res.turn;
      } catch (err) {
        if (token !== state.gameToken) return;
        state.error = err.message;
      }
    }

    renderAll();
    requestEval(token);
    if (!state.gameOver) {
      warmPracticePosition(state.fen);
    }
    if (config.kind === "free") {
      requestRecommend(token);
    }
  }

  function exitPracticeMode() {
    if (state.mode !== "practice" || !state.gameSnapshot) return;
    if (state.practice && state.practice.rewindTimer) {
      clearTimeout(state.practice.rewindTimer);
    }
    const snap = state.gameSnapshot;
    state.gameSnapshot = null;
    state.mode = "game";
    state.practice = null;
    const token = (state.gameToken += 1);
    evalSeq += 1;
    recommendSeq += 1;
    closePromotion();

    state.fen = snap.fen;
    state.turn = snap.turn;
    state.legal = snap.legal;
    state.orientation = snap.orientation;
    state.playerColor = snap.playerColor;
    state.history = snap.history;
    state.lastMove = snap.lastMove;
    state.check = snap.check;
    state.gameOver = snap.gameOver;
    state.result = snap.result;
    state.reason = snap.reason;
    state.eval = snap.eval;
    state.started = snap.started;
    state.activeClock = snap.activeClock;
    state.remaining = snap.remaining;
    state.lastTick = performance.now();
    state.coachReviews = snap.coachReviews;
    state.selectedCoachIndex = snap.selectedCoachIndex;
    state.recMoves = snap.recMoves;
    state.selected = null;
    state.busy = false;
    state.thinking = false;
    state.error = null;
    state.previewArrow = null;
    state.hoverArrow = null;
    state.hintSquare = null;

    if (state.activeTab === "practice") {
      state.activeTab = "moves";
    }

    renderAll();
    if (state.gameOver) {
      showGameOver();
    } else if (state.turn !== state.playerColor) {
      engineTurn(token);
    } else if (state.recOpen && state.recMoves.length === 0) {
      requestRecommend(token);
    }
  }

  function startDrillById(drillId) {
    const drill = state.drills.find((d) => d.id === drillId) || state.drills[0];
    if (!drill) return;
    els.practiceSelect.value = drill.id;
    enterPracticeSession({
      kind: "drill",
      drillId: drill.id,
      title: drill.title,
      category: `${drill.category} · ${drill.difficulty}`,
      goal: drill.goal,
      hintClue: drill.hint,
      fen: drill.fen,
      turn: drill.turn,
      legal: drill.legal,
      check: drill.check,
      game_over: drill.game_over,
      result: drill.result,
      reason: drill.reason,
    });
  }

  function startNextDrill() {
    if (!state.drills.length) return;
    const currentId = state.practice?.drillId;
    const idx = state.drills.findIndex((d) => d.id === currentId);
    const next = state.drills[(idx + 1) % state.drills.length];
    startDrillById(next.id);
  }

  function startMistakePractice(review, historyIndex) {
    const moveNum = Math.floor(historyIndex / 2) + 1;
    const prefix = review.turn === "w" ? `${moveNum}. ` : `${moveNum}... `;
    enterPracticeSession({
      kind: "mistake",
      title: `Fix ${prefix}${review.move.san}`,
      category: `Game ${review.label}`,
      goal: `You played ${review.move.san} (${review.eval_before.label} → ${review.eval_after.label}). Find a stronger move!`,
      hintClue: review.best_move
        ? `Consider moving the piece on ${review.best_move.from.toUpperCase()}.`
        : "",
      fen: review.fen_before,
      turn: review.turn,
    });
  }

  function startCurrentBoardPractice() {
    const source =
      state.mode === "practice" && state.gameSnapshot ? state.gameSnapshot : state;
    enterPracticeSession({
      kind: "free",
      title: "Current Position",
      category: "Free Practice",
      goal: "Play moves for the side to move and get instant Coach feedback.",
      fen: source.fen,
      turn: source.turn,
      legal: source.legal,
      check: source.check,
      game_over: source.gameOver,
      result: source.result,
      reason: source.reason,
    });
  }

  function resetPracticePosition() {
    if (!state.practice) return;
    if (state.practice.kind === "drill" && state.practice.drillId) {
      startDrillById(state.practice.drillId);
      return;
    }
    enterPracticeSession({
      kind: state.practice.kind,
      drillId: state.practice.drillId,
      title: state.practice.title,
      category: state.practice.category,
      goal: state.practice.goal,
      hintClue: state.practice.hintClue,
      fen: state.practice.initialFen,
      turn: state.practice.moverColor,
    });
  }

  function buildReverseAnimations(move, targetFen) {
    if (!move) return [];
    const anims = [{ from: move.to, to: move.from }];
    const targetPieces = parseFen(targetFen);
    const piece = targetPieces[move.from];
    if (
      piece &&
      piece.type === "k" &&
      Math.abs(FILES.indexOf(move.from[0]) - FILES.indexOf(move.to[0])) === 2
    ) {
      const rank = move.from[1];
      if (move.to[0] === "g") {
        anims.push({ from: `f${rank}`, to: `h${rank}` });
      } else if (move.to[0] === "c") {
        anims.push({ from: `d${rank}`, to: `a${rank}` });
      }
    }
    return anims;
  }

  function restorePracticeSnapshot(prev, reverseMove) {
    pendingAnimations = buildReverseAnimations(reverseMove, prev.fen);
    state.fen = prev.fen;
    state.turn = prev.turn;
    state.legal = prev.legal;
    state.lastMove = prev.lastMove;
    state.check = prev.check;
    state.gameOver = prev.gameOver;
    state.eval = prev.eval;
    state.selected = null;
    state.previewArrow = null;
    state.hintSquare = null;
    renderAll();
  }

  function retryPracticePosition({ keepFeedback = false } = {}) {
    const p = state.practice;
    if (!p || !p.preAttemptState) return;
    if (p.rewindTimer) {
      clearTimeout(p.rewindTimer);
      p.rewindTimer = null;
    }
    const prev = p.preAttemptState;
    const failedMove = p.failedMove || state.lastMove;
    p.preAttemptState = null;
    p.failedMove = null;
    p.awaitingRetry = false;
    if (!keepFeedback) p.feedback = null;
    restorePracticeSnapshot(prev, failedMove);
  }

  function undoFreePractice() {
    const p = state.practice;
    if (!p || !p.undoStack || p.undoStack.length === 0 || state.thinking || state.busy) return;
    const entry = p.undoStack.pop();
    p.feedback = null;
    p.solved = false;
    p.awaitingRetry = false;
    const anims = [
      ...buildReverseAnimations(entry.playerMove, entry.snapshot.fen),
      ...(entry.opponentMove ? buildReverseAnimations(entry.opponentMove, entry.snapshot.fen) : []),
    ];
    pendingAnimations = anims;
    state.fen = entry.snapshot.fen;
    state.turn = entry.snapshot.turn;
    state.legal = entry.snapshot.legal;
    state.lastMove = entry.snapshot.lastMove;
    state.check = entry.snapshot.check;
    state.gameOver = entry.snapshot.gameOver;
    state.eval = entry.snapshot.eval;
    state.selected = null;
    state.previewArrow = null;
    state.hintSquare = null;
    renderAll();
    requestRecommend(state.gameToken);
  }

  function switchPracticeToFreePlay() {
    const p = state.practice;
    if (!p) return;
    p.kind = "free";
    p.solved = false;
    p.awaitingRetry = false;
    p.category = "Free Practice";
    p.goal = "Play moves continuously against Stockfish with live Coach feedback.";

    if (p.pendingReply && p.pendingReply.replyMove && p.pendingReply.stateAfterReply) {
      const { replyMove, stateAfterReply } = p.pendingReply;
      p.pendingReply = null;
      applyState(stateAfterReply, replyMove, opposite(p.moverColor));
      warmPracticePosition(stateAfterReply.fen);
    } else {
      p.moverColor = state.turn;
      renderAll();
    }
    requestRecommend(state.gameToken);
  }

  function warmPracticePosition(fen) {
    if (state.engineMode === "wasm") {
      wasmCachedAnalysis(fen, { depth: 11, multipv: 3, timeoutMs: 2200 }).catch(() => {});
    } else {
      api("/api/practice/warm", { fen }).catch(() => {});
    }
  }

  async function ensurePracticeBestMove(token) {
    const p = state.practice;
    if (!p) return null;
    if (p.cachedSolution && p.cachedSolution.fen === state.fen) {
      return p.cachedSolution.move;
    }
    let res;
    if (state.engineMode === "wasm") {
      const lines = await wasmCachedAnalysis(state.fen, {
        depth: 11,
        multipv: 3,
        timeoutMs: 2500,
      });
      res = await api("/api/recommend/format", { fen: state.fen, lines, depth: 11 });
    } else {
      res = await api("/api/recommend", { fen: state.fen, depth: 14 });
    }
    if (token !== state.gameToken || state.mode !== "practice") return null;
    const top = res.moves && res.moves[0];
    if (top) {
      p.cachedSolution = { fen: state.fen, move: top };
    }
    return top || null;
  }

  async function triggerPracticeHint() {
    const p = state.practice;
    if (!p || p.solved || p.awaitingRetry) return;
    const token = state.gameToken;

    if (p.hintLevel === 0 && p.hintClue) {
      p.hintText = `Hint: ${p.hintClue}`;
      p.hintLevel = 1;
      renderPracticeTab();
    }

    const best = await ensurePracticeBestMove(token);
    if (!best || token !== state.gameToken || state.mode !== "practice") return;

    if (p.hintLevel <= 1) {
      p.hintLevel = 2;
      state.hintSquare = best.from;
      if (!p.hintText) {
        p.hintText = `Hint: Look at the piece on ${best.from.toUpperCase()}.`;
      }
      renderBoard();
      renderPracticeTab();
    } else {
      state.previewArrow = { from: best.from, to: best.to, kind: "hint" };
      p.hintText = `Hint: Consider ${best.san}.`;
      renderArrows();
      renderPracticeTab();
    }
  }

  async function revealPracticeSolution() {
    const p = state.practice;
    if (!p) return;
    const token = state.gameToken;
    const best = await ensurePracticeBestMove(token);
    if (!best || token !== state.gameToken || state.mode !== "practice") return;

    p.revealed = true;
    p.awaitingRetry = false;
    state.hintSquare = best.from;
    state.previewArrow = { from: best.from, to: best.to, kind: "best" };
    p.feedback = {
      passed: true,
      headline: `Solution: ${best.san} (${best.score_label})`,
      explanation: `Best continuation: ${best.pv_text}`,
      motifs: [],
      line_label: "",
      line_text: "",
    };
    renderAll();
    requestRecommend(token, true);
  }

  async function submitPracticeMove(from, to, promotion) {
    const p = state.practice;
    if (!p || state.busy || state.thinking || state.gameOver || p.awaitingRetry) return;
    const token = state.gameToken;

    const preSnapshot = {
      fen: state.fen,
      turn: state.turn,
      legal: [...state.legal],
      lastMove: state.lastMove ? { ...state.lastMove } : null,
      check: state.check,
      gameOver: state.gameOver,
      eval: { ...state.eval },
    };

    const fenBefore = state.fen;
    state.busy = true;
    state.selected = null;
    state.error = null;
    state.hintSquare = null;
    state.previewArrow = null;
    renderBoard();
    updateStatus();

    try {
      // 1. Apply and animate the player's move immediately, just like in a live game.
      const moveRes = await api("/api/move", { fen: fenBefore, from, to, promotion });
      if (token !== state.gameToken || state.mode !== "practice") return;

      state.busy = false;
      p.preAttemptState = preSnapshot;
      p.failedMove = moveRes.move;
      applyState(moveRes, moveRes.move, p.moverColor);

      // 2. Keep the piece slide animation intact while the Coach evaluates in the background.
      state.thinking = true;
      renderPlayers();
      updateClocksUI();
      updateStatus();

      const checkStartedAt = performance.now();
      let res;
      if (state.engineMode === "wasm") {
        const linesBefore = await wasmCachedAnalysis(fenBefore, {
          depth: 11,
          multipv: 3,
          timeoutMs: 2200,
        });
        const bestPv = (linesBefore[0] && linesBefore[0].pv) || [];
        const bestUci = bestPv[0] || null;
        let linesAfter = null;
        if (!moveRes.game_over && !(moveRes.move.uci === bestUci && bestPv.length >= 2)) {
          linesAfter = await wasmCachedAnalysis(moveRes.fen, {
            depth: 10,
            multipv: 1,
            timeoutMs: 1800,
          });
        }
        res = await api("/api/practice/check_lines", {
          fen: fenBefore,
          from,
          to,
          promotion,
          free_play: p.kind === "free",
          lines_before: linesBefore,
          lines_after: linesAfter,
        });
      } else {
        res = await api("/api/practice/check", {
          fen: fenBefore,
          from,
          to,
          promotion,
          free_play: p.kind === "free",
        });
      }
      if (token !== state.gameToken || state.mode !== "practice") return;

      state.thinking = false;
      state.eval = {
        type: res.eval_after.type,
        value: res.eval_after.value,
      };
      updateEvalUI();

      p.feedback = {
        passed: res.passed,
        headline: res.headline,
        explanation: res.explanation,
        motifs: res.motifs || [],
        line_label: res.line_label,
        line_text: res.line_text,
      };

      const elapsed = performance.now() - checkStartedAt;

      if (p.kind === "free") {
        p.preAttemptState = null;
        p.failedMove = null;
        const undoEntry = {
          snapshot: preSnapshot,
          playerMove: moveRes.move,
          opponentMove: res.reply_move || null,
        };
        p.undoStack.push(undoEntry);

        if (!moveRes.game_over && res.reply_move && res.state_after_reply) {
          renderPlayers();
          updateClocksUI();
          renderPracticeTab();
          updateStatus();
          const waitMs = Math.max(0, 260 - elapsed);
          setTimeout(() => {
            if (token !== state.gameToken || state.mode !== "practice") return;
            applyState(
              res.state_after_reply,
              res.reply_move,
              opposite(p.moverColor)
            );
            if (res.state_after_reply.game_over) {
              p.solved = true;
              renderPracticeTab();
              updateStatus();
            } else {
              warmPracticePosition(res.state_after_reply.fen);
              requestRecommend(token);
            }
          }, waitMs);
          return;
        }

        if (moveRes.game_over) p.solved = true;
        renderPlayers();
        updateClocksUI();
        renderPracticeTab();
        updateStatus();
        requestRecommend(token);
        return;
      }

      if (res.passed) {
        p.preAttemptState = null;
        p.failedMove = null;
        p.hintText = null;
        p.hintLevel = 0;

        if (res.continue_combo && res.reply_move && res.state_after_reply) {
          p.feedback.headline = `${res.headline} — Keep going!`;
          renderPlayers();
          updateClocksUI();
          renderPracticeTab();
          updateStatus();
          const waitMs = Math.max(60, 280 - elapsed);
          setTimeout(() => {
            if (token !== state.gameToken || state.mode !== "practice") return;
            applyState(
              res.state_after_reply,
              res.reply_move,
              opposite(p.moverColor)
            );
            p.goal = `Opponent played ${res.reply_move.san}. Finish the combination!`;
            warmPracticePosition(res.state_after_reply.fen);
            renderPracticeTab();
            updateStatus();
          }, waitMs);
          return;
        }

        p.solved = true;
        p.pendingReply = res.reply_move && res.state_after_reply
          ? { replyMove: res.reply_move, stateAfterReply: res.state_after_reply }
          : null;
        renderPlayers();
        updateClocksUI();
        renderPracticeTab();
        updateStatus();
        requestRecommend(token);
      } else {
        p.awaitingRetry = true;
        renderPlayers();
        updateClocksUI();
        renderPracticeTab();
        updateStatus();

        const rewindDelay = Math.max(420, 720 - elapsed);
        p.rewindTimer = setTimeout(() => {
          if (token !== state.gameToken || state.mode !== "practice") return;
          retryPracticePosition({ keepFeedback: true });
        }, rewindDelay);
      }
    } catch (err) {
      if (token !== state.gameToken) return;
      state.busy = false;
      state.thinking = false;
      state.error = err.message;
      renderAll();
    }
  }

  async function loadPracticeDrills() {
    try {
      const res = await api("/api/practice/drills", null, "GET");
      state.drills = res.drills || [];
      els.practiceSelect.replaceChildren();
      if (state.drills.length === 0) {
        els.practiceSelect.appendChild(el("option", null, "No drills available"));
        return;
      }
      state.drills.forEach((drill) => {
        const opt = el(
          "option",
          null,
          `${drill.category}: ${drill.title} (${drill.difficulty})`
        );
        opt.value = drill.id;
        els.practiceSelect.appendChild(opt);
      });
    } catch (err) {
      els.practiceSelect.replaceChildren();
      els.practiceSelect.appendChild(el("option", null, "Could not load drills"));
    }
  }

  async function newGame() {
    if (state.practice && state.practice.rewindTimer) {
      clearTimeout(state.practice.rewindTimer);
    }
    const token = (state.gameToken += 1);
    evalSeq += 1;
    recommendSeq += 1;
    closePromotion();
    els.gameOver.hidden = true;

    state.mode = "game";
    state.practice = null;
    state.gameSnapshot = null;
    state.playerColor = els.sideSelect.value;
    state.orientation = state.playerColor;
    state.elo = Number(els.eloSlider.value);
    state.highlights.clear();
    state.arrows = [];
    state.previewArrow = null;
    state.hoverArrow = null;
    state.hintSquare = null;
    rightDrag = null;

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
    state.recMoves = [];
    state.recExpandedIndex = null;
    state.recError = null;
    state.coachReviews = new Map();
    state.selectedCoachIndex = null;
    state.coachReviewingAll = false;

    if (state.activeTab === "practice") {
      state.activeTab = "moves";
    }

    renderAll();

    try {
      await engineModeReady;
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
        requestRecommend(token);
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
    const moverColor = activeMoveColor();
    if (state.turn !== moverColor) return;
    if (state.mode === "practice" && state.practice?.awaitingRetry) return;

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
        if (state.mode === "practice") {
          submitPracticeMove(from, square, null);
        } else {
          submitPlayerMove(from, square, null);
        }
        return;
      }

      if (piece && piece.color === moverColor) {
        state.selected = square;
      } else {
        state.selected = null;
      }
      renderBoard();
      return;
    }

    if (piece && piece.color === moverColor) {
      state.selected = square;
      renderBoard();
    }
  }

  els.board.addEventListener("click", (event) => {
    const squareEl = event.target.closest(".square");
    if (!squareEl) return;
    onSquareClick(squareEl.dataset.square);
  });

  // Any left click anywhere clears manual highlights and arrows.
  document.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (state.highlights.size === 0 && state.arrows.length === 0) return;
    state.highlights.clear();
    state.arrows = [];
    els.board
      .querySelectorAll(".square.highlighted")
      .forEach((elNode) => elNode.classList.remove("highlighted"));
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

  // Recommender events
  els.recToggle.addEventListener("click", () => {
    state.recOpen = !state.recOpen;
    renderRecommender();
    if (state.recOpen && state.recMoves.length === 0 && !state.recLoading) {
      requestRecommend(state.gameToken);
    }
  });

  els.recRefresh.addEventListener("click", () => {
    state.recOpen = true;
    requestRecommend(state.gameToken, true);
  });

  // Tab switching
  els.tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeTab = btn.dataset.tab;
      renderTabs();
      if (state.activeTab === "coach") renderCoachTab();
      if (state.activeTab === "practice") renderPracticeTab();
    });
  });

  // Coach events
  els.coachReviewAll.addEventListener("click", () => {
    reviewAllMoves();
  });

  // Practice events
  els.practiceStart.addEventListener("click", () => {
    if (els.practiceSelect.value) {
      startDrillById(els.practiceSelect.value);
    }
  });

  els.practiceFromGame.addEventListener("click", () => {
    startCurrentBoardPractice();
  });

  els.practiceExit.addEventListener("click", () => {
    exitPracticeMode();
  });

  // Init
  updateEloUI();
  renderAll();
  setInterval(tick, 100);
  loadPracticeDrills();
  newGame();
})();

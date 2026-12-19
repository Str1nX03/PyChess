# PyChess

A lightweight chess app: **FastAPI** backend + vanilla HTML/CSS/JS frontend powered by the bundled **Stockfish 13** engine.

## Features

- Play against Stockfish 13 as White or Black with an Elo slider (1350–2850, via `UCI_LimitStrength` + `UCI_Elo`)
- Live evaluation bar (white advantage from the engine's point of view)
- Move list with standard algebraic notation (SAN)
- Clocks with time controls and increments: `1+0`, `3+0`, `3+2`, `5+0`, `10+0`, `10+5`, `15+10`, and unlimited
- Click-to-move board with legal-move hints, last-move highlight, check highlight, and promotion picker
- Right-click a square to highlight it; hold right-click and drag to draw arrows (right-click the same arrow/square to remove it)
- Flip board, board automatically orients for your side
- Lightweight: no frontend build step, no external fonts/CDNs, pure Python dependencies

## Requirements

- Python 3.10+
- Stockfish executable at `stockfish_13/stockfish_13_win_x64.exe` (already included)

## Setup & run

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m uvicorn main:app --host 127.0.0.1 --port 8000
```

Then open <http://127.0.0.1:8000>.

To use a different Stockfish binary, set the `STOCKFISH_PATH` environment variable before starting the server.

## Project structure

```
main.py                 FastAPI app + async Stockfish UCI driver
requirements.txt        Python dependencies (FastAPI, Uvicorn, Pydantic, python-chess)
static/
  index.html            App shell
  style.css             Styling and responsive layout
  app.js                Board rendering, clocks, moves, evaluation, game flow
stockfish_13/
  stockfish_13_win_x64.exe   Bundled engine
  sf_13/                Stockfish 13 source code
```

## API

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/health` | GET | Check engine availability |
| `/api/state` | POST | Legal moves and status for a FEN position |
| `/api/move` | POST | Validate and apply a player move |
| `/api/engine/move` | POST | Ask Stockfish for its best move at a chosen Elo (1350–2850) |
| `/api/evaluate` | POST | Evaluate a position for the eval bar |

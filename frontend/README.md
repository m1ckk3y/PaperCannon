# Arbitrage — frontend

React + TypeScript + Vite dashboard for the cross-exchange arbitrage bot.
Paper trading only — this UI observes market data and detected spreads; it
never triggers trades.

## Stack

- React 19, TypeScript, Vite 8
- Flat, modern design with a persistent **dark / light** theme toggle
- Polls the backend `/api/state` endpoint every second

## Run

From this directory:

```bash
npm install
npm run dev
```

The dev server runs on `http://localhost:5173` and proxies `/api` and
`/health` to the backend at `http://127.0.0.1:8000` (see `vite.config.ts`).
Start the backend first:

```bash
# from the repo root
venv/bin/python -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8000
```

## Build

```bash
npm run build   # type-check (tsc) + production bundle into dist/
npm run preview # serve the built bundle
```
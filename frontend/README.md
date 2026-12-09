# PaperCannon Frontend

React 19 + TypeScript + Vite 8 dashboard for PaperCannon.

## Running

The frontend is mounted directly by the root Express 5 server (`server.ts`) on port `3000` — there is no separate dev proxy server to launch.

From the repository root:

```bash
npm install
npm run dev      # Express API + Vite middleware on http://localhost:3000
npm run build    # Type-check frontend & server, build frontend/dist
npm run lint     # oxlint + tsc --noEmit
```

## Structure

- `index.html` — document metadata and mount point.
- `vite.config.ts` — Vite 8 config (`host: 0.0.0.0`, `port: 3000`, `hmr: false`).
- `src/App.tsx` — main dashboard (Best Opportunity & Net PnL, Tickers matrix with inline per-exchange/per-pair toggles, Paper trades, Recent opportunities, Paper trading sidebar, and Settings drawer).
- `src/App.css` — responsive layout, dark/light surfaces, and table styling.
- `src/index.css` — theme CSS custom properties and typography (`Inter` & `JetBrains Mono`).
- `src/theme.ts` — initial and persisted theme helper (`localStorage` key `arb.theme`).
- `src/types.ts` — TypeScript definitions matching `GET /api/state` and preset responses.
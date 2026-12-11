**English** | [Русский](README.ru.md)

# PaperCannon

Cross-exchange crypto arbitrage paper-trading terminal built with **Node.js, TypeScript, Express 5, React 19, and Vite 8**.

Streams public WebSocket and REST ticker & order-book feeds across **Kraken, Gate.io, SafeTrade, LBank, BigONE, and Bybit**, computes net spreads after trading fees, order-book slippage, and staleness penalties, and runs a persistent paper-trading engine with realistic cross-exchange inventory accounting, network-aware withdrawal fees, optional on-chain confirmation delays, execution-latency order-book re-checks, live analytics, offline replay backtesting, and SSRF-safe alerts.

![PaperCannon Terminal — simulated paper trading](docs/screenshot.png)

## Exchanges

| Exchange  | Pair format | Public market data feeds |
|---|---|---|
| Kraken    | `BTC/USDT` (resolves legacy `XBT`/`XXBT`/`XDG`/`ZUSD` keys) | WebSocket v2 (`ticker`) + REST `/0/public/Ticker` (batch), `/0/public/Depth` |
| Gate.io   | `BTC_USDT` | WebSocket v4 (`spot.tickers`) + REST `/api/v4/spot/tickers` (batch), `/api/v4/spot/order_book` |
| SafeTrade | `btcusdt` | REST `/api/v2/peatio/public/markets/{market}/tickers`, `/depth` |
| LBank     | `btc_usdt` | REST `/v2/depth.do` |
| BigONE    | `BTC-USDT` | REST `/api/v3/asset_pairs/tickers` (batch), `/depth` |
| Bybit     | `BTCUSDT` | WebSocket v5 (`tickers.*`) + REST `/v5/market/tickers` (batch), `/v5/market/orderbook` |

No API keys are required — all market data comes from public endpoints. Connectors track live health telemetry (transport `WS`/`REST`, latency EMA, cooldowns, hard blocks), cache missing pairs for 30 minutes (`MissingCache`), and back off automatically on timeouts, rate limits, or regional blocks.

## Project layout

```
server.ts                # Express 5 composition root, router wiring, security middleware & lifecycle
server/
  venues.ts              # Unified Venue Registry (labels, ticker formatting, fees, WS URLs, withdrawal networks)
  validation.ts          # Strict numeric/boolean/fee/preset validators, CSV formula sanitizer & token comparison
  sse.ts                 # SseBroker: initial full state snapshot + compact `event: market` delta push frames
  routes/                # Modular Express routers: context, symbols, paper, settings, replay, export
  alerts.ts              # SSRF-safe webhook validator (Discord/Slack/Telegram HTTPS allowlist) & AlertManager
  config.ts              # Env defaults derived from Venue Registry, transfer network confirm ETAs
  exchanges.ts           # Public REST connectors & VenueBackoff health telemetry
  mutex.ts               # AsyncMutex serializing concurrent paper-engine and pipeline mutations
  paper.ts               # PaperEngine: balances, health-aware rebalance, route previews, in-flight transfers, analytics
  replay.ts              # Built-in L2 volatile session, auto-saving MarketRecorder, L2/latency/stress Replay Backtester
  scanner.ts             # MarketPipeline: reactive WS + REST ingestion, L2 book capture, alerts, frame recording
  spread.ts              # Cross-exchange spread, fee, slippage, decay, and staleness math
  storage.ts             # Atomic JSON state (./data/state.json), recordings, & rotating NDJSON event log (./data/events.ndjson)
  symbols.ts             # Canonical pair normalization and Venue Registry ticker formatting
  types.ts               # Shared backend TypeScript interfaces
  ws-feeds.ts            # Native WebSocket client manager with incremental subscribe/unsubscribe diffing & cached parsers
  engine.test.ts         # 39 unit & HTTP API integration tests (node:test)
frontend/
  index.html             # App entry HTML and metadata
  vite.config.ts         # Vite 8 config (host 0.0.0.0, port 3000, HMR disabled)
  src/
    App.tsx              # Dashboard root shell, delta SSE + polling fallback with 15s SSE auto-reconnect, persistent tabs
    App.css              # Variation 5 terminal layout, dark/light theme, analytics charts, responsive styles
    index.css            # Design tokens, typography, and theme variables
    theme.ts             # Dark/light theme persistence helper (localStorage key: arb.theme)
    types.ts             # Frontend API response & SSE delta types
    components/          # Common, Header, HeroStrip, TickersPanel, TradesPanel, OpportunitiesPanel, AnalyticsPanel, ReplayPanel, PaperSidebar, SettingsDrawer
    utils/               # format.ts (dynamic venue labels, fetchWithTimeout, formatting), sound.ts (Web Audio API alerts)
```

## Quick start

```bash
npm install
npm run dev
```

Open **http://localhost:3000** — a single Express server serves both the `/api/*` backend and the Vite React frontend on port `3000`.

### Production build

```bash
npm run build
npm start
```

`npm run build` type-checks both `frontend` and `server` with `tsc --noEmit` and bundles the frontend into `frontend/dist`. `npm start` runs `NODE_ENV=production tsx server.ts`, serving the compiled static bundle alongside the API.

### Environment variables

Copy `.env.example` or export any of the optional overrides before starting:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server listen port (`0.0.0.0`) |
| `ARBITRAGE_DATA_DIR` | `./data` | Directory for atomic state, append-only `events.ndjson` log, and replay recordings |
| `ARBITRAGE_NET_BPS_THRESHOLD` | `30` | Minimum net spread (in bps) to flag/execute an opportunity |
| `ARBITRAGE_POLL_INTERVAL` | `2` | Fallback REST polling interval in seconds |
| `ARBITRAGE_PAPER_STARTING_QUOTE` | `1000` | Starting `USDT` balance per exchange |
| `ARBITRAGE_PAPER_BASE_SEED_QUOTE` | `1000` | `USDT` equivalent of each watched base asset seeded per exchange |
| `ARBITRAGE_PAPER_NOTIONAL_PCT` | `0.37` | Per-trade size as a fraction of starting capital (`0.37` = 37%) |
| `ARBITRAGE_PAPER_REBALANCE_TARGET` | `3` | Target inventory reserve after a lazy rebalance (in trade multiples) |
| `TRUST_PROXY` | *(unset)* | Express `trust proxy` setting (`true` or hop count like `1`) when deployed behind a reverse proxy |

## Dashboard overview

The UI streams updates via **Server-Sent Events (`GET /api/stream`)** (`live · sse`) using compact named `event: market` delta frames for tick/spread/health updates and full snapshots on state mutations. On disconnects, it falls back to sequential polling (`GET /api/state`, `live · poll`) and automatically retries SSE every 15 seconds. Dark and light themes persist in `localStorage`.

- **Top bar:** `PaperCannon` title, server clock, **Settings** drawer button, and theme toggle.
- **Left column:**
  - **Best Live Spread & Net PnL:** live top net spread across enabled venues/pairs (clearly distinguishing actionable opportunities above threshold from sub-threshold live spreads) alongside net paper PnL (gross PnL minus withdrawal fees).
  - **Tickers:** live bid/ask matrix across all 6 exchanges driven by reactive WebSocket ingestion (`200ms` throttle) + REST fallback, with incremental WS `subscribe`/`unsubscribe` diffing, per-venue health status dots (`ok`/`warn`/`blocked`), `WS` badges, hover latency/cooldown tooltips, inline `on/off` toggles, and an inline add/remove symbol bar.
  - **Workbench tabs:**
    - **Trades:** executed simulated trades with inline search, profitable-only filter, and `CSV` / `JSON` export.
    - **Opportunities:** rolling log of detected spreads with search, minimum bps filter, and `CSV` / `JSON` export.
    - **Analytics:** interactive SVG Equity Curve (Gross vs Net PnL), KPI summary (net PnL, win rate, avg net bps, volume, max drawdown, latency missed fills), and profitability breakdown tables by pair and by route.
    - **Backtest:** persistent mounted workspace (switching tabs preserves comparison runs), live market session recorder (`Record Live` / `Stop & Save`, auto-saves cleanly upon hitting the 600-frame cap and captures L2 order-book depth), built-in `sample-volatile-session` dataset with 5-level L2 depth, preset form syncing, and deterministic offline replay runner with **L2 depth**, **Latency** re-check, **Stress bps**, **Chain delays**, and multi-run comparison table (including missed fills, partial fills, and one-leg risk events).
- **Right column (Paper trading):**
  - **Controls:** Pause/Resume trading (persisted across server restarts) and 2-step **Reset → Confirm reset? / Cancel** safeguard (auto-cancels after 5 seconds).
  - **Balances:** per-exchange asset inventory with low-balance warnings and incoming `+in-flight` indicators when on-chain transfer delays are enabled.
  - **Withdrawal fees paid:** per-exchange and per-asset withdrawal fees converted to quote currency (automatically revaluing unpriced asset fees once quotes arrive).
  - **Rebalance moves:** manual cross-exchange transfer form with live route preview (`via <network> · fee · min · ETA`), one-click **Max** fill button, client + server route validation, `in_flight` confirmation ETA tags, transfer history, and `CSV` / `JSON` export.

![PaperCannon Analytics — equity curve, pair & route breakdown](docs/screenshot-analytics.png)

## Simulation realism, replay backtester & alerts

- **Health-aware auto-rebalancing:** Automatic lazy rebalancing skips exchanges currently in `blocked` or `cooldown` health states so funds are neither pulled from nor routed to unreachable venues.
- **On-chain transfer confirmation delays:** Enable **On-chain transfer confirmation delays** in **Settings → Simulation realism** to lock cross-exchange transfers in `in_flight` status for each network's confirmation ETA (scalable via `transfer_delay_scale`, e.g. `0.1` for 10× faster confirmations). Incoming balances prevent redundant double-refills while remaining unspendable until settlement.
- **Execution-latency order-book re-check:** Configure `execution_latency_ms` and enable **Re-check orderbook after latency** to simulate order-book drift during execution delay and track missed fills in Analytics.
- **Automatic fee revaluation:** Withdrawal fees incurred before a base asset's USDT price has been observed are queued and automatically revalued in USDT as soon as quotes arrive.
- **L2 order-book replay backtester:** Use the **Backtest** tab to record live market snapshots (including 5-level order-book depth) or test against the built-in `sample-volatile-session` recording. Compare parameter sets — threshold bps, trade size %, auto-rebalance, chain delays, L2 depth walking, next-frame latency re-check, partial fills, one-leg risk, and extra slippage stress bps — side by side without affecting live paper state.
- **Alerts & webhooks:** Configure minimum spread threshold (`alert_min_bps`), Web Audio API browser chimes (`alert_sound`), stop-loss halt alerts (`alert_on_halt`), and optional Discord/Slack/Telegram HTTPS webhooks (`alert_webhook_url`) in **Settings → Alerts & webhooks**.

## HTTP API

All endpoints are served from the same origin on port `3000`:

- `GET /health` — liveness check (`{ "status": "ok" }`).
- `GET /api/state` — full snapshot including `exchange_labels`, ticks, spreads, opportunities, `exchange_health`, `recording`, `alerts`, `paper.analytics`, `paper.in_flight`, balances, trades, transfers, and presets.
- `GET /api/stream` — Server-Sent Events (SSE) stream: emits an initial full state snapshot (`data:`), compact named `event: market` delta frames for tick/spread/health updates, and full snapshots on paper/settings mutations (capped at 32 concurrent clients).
- `GET /api/export?dataset=trades|opportunities|transfers&format=csv|json&source=memory|log` — downloadable CSV (formula-injection safe) or JSON export from either rolling memory or the append-only `./data/events.ndjson` audit log (`source=log`).
- `GET /api/paper/transfer-route?asset=...&from=...&to=...` — previews the cheapest shared network, withdrawal fee, minimum amount, confirmation ETA, and max sendable balance before submitting a manual transfer.
- `GET /api/replay/recordings` — lists the built-in sample recording and saved live recordings (including `has_books` L2 depth flag).
- `POST /api/replay/record/start` / `POST /api/replay/record/stop` — starts or stops & saves a live market recording.
- `POST /api/replay/run` — `{ "recording_id", "preset_name"?, "overrides"? }` executes a deterministic offline backtest (supporting `use_orderbook_depth`, `simulate_latency_recheck`, `execution_latency_ms`, `slippage_stress_bps`, `transfer_delay_enabled`, `auto_rebalance`) and returns KPIs, L2/latency metrics, equity curve, and pair/route stats.
- `DELETE /api/replay/recordings/:id` — deletes a user-saved recording.
- `GET /api/symbols`, `POST /api/symbols`, `DELETE /api/symbols?symbol=...` — mutex-serialized management of watched pairs (up to 30) with incremental WS subscription diffing.
- `PATCH /api/settings` — atomically validates and updates runtime settings (including `execution_latency_ms`, `simulate_latency_recheck`, `transfer_delay_enabled`, `transfer_delay_scale`, `alert_min_bps`, `alert_sound`, `alert_on_halt`, `alert_webhook_url`).
- `GET /api/settings/presets`, `POST /api/settings/presets`, `POST /api/settings/presets/activate`, `DELETE /api/settings/presets/:name` — preset management.
- `POST /api/paper/pause`, `POST /api/paper/resume`, `POST /api/paper/rebalance`, `POST /api/paper/transfer`, `POST /api/paper/trading-toggle`, `POST /api/paper/reset` — paper engine controls (pause/resume persisted across restarts; manual transfer returns specific rejection reasons).

### API & security protections

- **Same-origin verification & rate limiting:** mutating `/api/*` routes verify `Origin` vs `Host` (`403`) and enforce a `120`/min per-IP sliding-window limit (`429`).
- **SSRF-safe webhook alerts:** outbound `alert_webhook_url` accepts only `https://` URLs on explicitly allowlisted Discord, Slack, and Telegram hosts (`discord.com`, `discordapp.com`, `hooks.slack.com`, `api.telegram.org`), blocking IP literals, localhost, private networks, non-443 ports, redirects, and embedded credentials.
- **Path-confined atomic persistence:** recording IDs are strictly validated (`^[A-Za-z0-9_-]{1,48}$`) and resolved within `./data/recordings` using atomic temp-file writes; `./data/events.ndjson` rotates automatically at 10 MB.
- **Safe CSV export:** formula-triggering prefixes (`=`, `@`, `+`, `-`, `\t`, `\r`) in string cells are neutralized before quoting.
- **Strict input validation & optional Bearer auth:** finite numeric bounds, exchange/preset/asset allow-lists, prototype-pollution guards, `64 KB` body cap, `10s` client mutation timeouts with synchronous ref locks, and optional `createApiApp({ apiToken })` constant-time Bearer token authentication.

## Testing & linting

```bash
npm test       # runs 39 unit & API integration tests (tsx --test server/engine.test.ts)
npm run lint   # runs oxlint + tsc --noEmit on frontend and server
```

## Notes & limitations

- **Local persistence & audit log:** state (`./data/state.json`), recordings (`./data/recordings/*.json`), and append-only trade/transfer events (`./data/events.ndjson`) are stored locally in `./data/` (git-ignored) and automatically restored across server restarts.
- **Floating-point rounding:** balances and PnL use IEEE-754 numbers rounded to 8 decimals for quote currency (`roundMoney`) and 10 decimals for base assets (`roundAsset`).
- **Regional exchange access:** exchanges such as Bybit or SafeTrade may restrict certain datacenter IP ranges; their connectors back off automatically, report status in the exchange health indicator, and are skipped by auto-rebalancing while remaining venues continue scanning normally.

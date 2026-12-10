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
server.ts                # Express 5 API server, SSE /api/stream, export, replay routes, security middleware
server/
  alerts.ts              # SSRF-safe webhook validator (Discord/Slack/Telegram HTTPS allowlist) & AlertManager
  config.ts              # Env defaults, exchange fees, withdrawal fees, transfer networks & confirm ETAs
  exchanges.ts           # Public REST connectors & VenueBackoff health telemetry
  mutex.ts               # AsyncMutex serializing concurrent paper-engine mutations
  paper.ts               # PaperEngine: balances, in-flight transfers, latency re-check, fee revaluation, analytics
  replay.ts              # Built-in volatile session, live MarketRecorder, deterministic Replay Backtester
  scanner.ts             # MarketPipeline: WS + REST ingestion, real-book re-pricing, alerts, frame recording
  spread.ts              # Cross-exchange spread, fee, slippage, decay, and staleness math
  storage.ts             # Atomic local JSON persistence (./data/state.json & ./data/recordings/*.json)
  symbols.ts             # Canonical pair normalization and exchange ticker formatting
  types.ts               # Shared backend TypeScript interfaces
  ws-feeds.ts            # Native Node WebSocket client manager & pure parsers for Kraken, Gate.io, Bybit
  engine.test.ts         # 27 unit & HTTP API integration tests (node:test)
frontend/
  index.html             # App entry HTML and metadata
  vite.config.ts         # Vite 8 config (host 0.0.0.0, port 3000, HMR disabled)
  src/
    App.tsx              # Dashboard root shell, SSE EventSource + polling fallback, workbench tabs, sound alerts
    App.css              # Variation 5 terminal layout, dark/light theme, analytics charts, responsive styles
    index.css            # Design tokens, typography, and theme variables
    theme.ts             # Dark/light theme persistence helper (localStorage key: arb.theme)
    types.ts             # Frontend API response types
    components/          # Common, Header, HeroStrip, TickersPanel, TradesPanel, OpportunitiesPanel, AnalyticsPanel, ReplayPanel, PaperSidebar, SettingsDrawer
    utils/               # format.ts (formatting/parsing), sound.ts (Web Audio API alerts)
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
| `ARBITRAGE_DATA_DIR` | `./data` | Directory for atomic state & replay recording persistence |
| `ARBITRAGE_NET_BPS_THRESHOLD` | `30` | Minimum net spread (in bps) to flag/execute an opportunity |
| `ARBITRAGE_POLL_INTERVAL` | `2` | Fallback REST polling interval in seconds |
| `ARBITRAGE_PAPER_STARTING_QUOTE` | `1000` | Starting `USDT` balance per exchange |
| `ARBITRAGE_PAPER_BASE_SEED_QUOTE` | `1000` | `USDT` equivalent of each watched base asset seeded per exchange |
| `ARBITRAGE_PAPER_NOTIONAL_PCT` | `0.37` | Per-trade size as a fraction of starting capital (`0.37` = 37%) |
| `ARBITRAGE_PAPER_REBALANCE_TARGET` | `3` | Target inventory reserve after a lazy rebalance (in trade multiples) |
| `TRUST_PROXY` | *(unset)* | Express `trust proxy` setting (`true` or hop count like `1`) when deployed behind a reverse proxy |

## Dashboard overview

The UI streams updates via **Server-Sent Events (`GET /api/stream`)** (`live · sse`) with automatic sequential polling fallback (`GET /api/state`, `live · poll`), and supports dark and light themes persisted in `localStorage`.

- **Top bar:** `PaperCannon` title, server clock, **Settings** drawer button, and theme toggle.
- **Left column:**
  - **Best Opportunity & Net PnL:** live top net spread across enabled exchanges/pairs alongside net paper PnL (gross PnL minus withdrawal fees).
  - **Tickers:** live bid/ask matrix across all 6 exchanges with per-venue health status dots (`ok`/`warn`/`blocked`), `WS` badges, hover latency/cooldown tooltips, inline `on/off` toggles, and an inline add/remove symbol bar.
  - **Workbench tabs:**
    - **Trades:** executed simulated trades with inline search, profitable-only filter, and `CSV` / `JSON` export.
    - **Opportunities:** rolling log of detected spreads with search, minimum bps filter, and `CSV` / `JSON` export.
    - **Analytics:** interactive SVG Equity Curve (Gross vs Net PnL), KPI summary (net PnL, win rate, avg net bps, volume, max drawdown, latency missed fills), and profitability breakdown tables by pair and by route.
    - **Backtest:** live market session recorder (`Record Live` / `Stop & Save`, up to 600 frames), built-in `sample-volatile-session` dataset (60 frames), deterministic offline replay runner with preset/parameter overrides, and multi-run comparison table.
- **Right column (Paper trading):**
  - **Controls:** Pause/Resume trading and Reset.
  - **Balances:** per-exchange asset inventory with low-balance warnings and incoming `+in-flight` indicators when on-chain transfer delays are enabled.
  - **Withdrawal fees paid:** per-exchange and per-asset withdrawal fees converted to quote currency (automatically revaluing unpriced asset fees once quotes arrive).
  - **Rebalance moves:** manual cross-exchange transfer form, `in_flight` confirmation ETA tags, transfer history, and `CSV` / `JSON` export.

![PaperCannon Analytics — equity curve, pair & route breakdown](docs/screenshot-analytics.png)

## Simulation realism, replay backtester & alerts

- **On-chain transfer confirmation delays:** Enable **On-chain transfer confirmation delays** in **Settings → Simulation realism** to lock cross-exchange transfers in `in_flight` status for each network's confirmation ETA (scalable via `transfer_delay_scale`, e.g. `0.1` for 10× faster confirmations). Incoming balances prevent redundant double-refills while remaining unspendable until settlement.
- **Execution-latency order-book re-check:** Configure `execution_latency_ms` and enable **Re-check orderbook after latency** to simulate order-book drift during execution delay and track missed fills in Analytics.
- **Automatic fee revaluation:** Withdrawal fees incurred before a base asset's USDT price has been observed are queued and automatically revalued in USDT as soon as quotes arrive.
- **Offline replay backtester:** Use the **Backtest** tab to record live market snapshots or test against the built-in `sample-volatile-session` recording. Compare parameter sets (threshold bps, trade size %, auto-rebalance, chain delays, or saved presets) side by side without affecting live paper state.
- **Alerts & webhooks:** Configure minimum spread threshold (`alert_min_bps`), Web Audio API browser chimes (`alert_sound`), stop-loss halt alerts (`alert_on_halt`), and optional Discord/Slack/Telegram HTTPS webhooks (`alert_webhook_url`) in **Settings → Alerts & webhooks**.

## HTTP API

All endpoints are served from the same origin on port `3000`:

- `GET /health` — liveness check (`{ "status": "ok" }`).
- `GET /api/state` — full snapshot including ticks, spreads, opportunities, `exchange_health`, `recording`, `alerts`, `paper.analytics`, `paper.in_flight`, balances, trades, transfers, and presets.
- `GET /api/stream` — Server-Sent Events (SSE) push stream of `/api/state` payloads (capped at 32 concurrent clients).
- `GET /api/export?dataset=trades|opportunities|transfers&format=csv|json` — downloadable CSV (formula-injection safe) or JSON export.
- `GET /api/replay/recordings` — lists the built-in sample recording and saved live recordings.
- `POST /api/replay/record/start` / `POST /api/replay/record/stop` — starts or stops & saves a live market recording.
- `POST /api/replay/run` — `{ "recording_id", "preset_name"?, "overrides"? }` executes a deterministic offline backtest and returns KPIs, equity curve, and pair/route stats.
- `DELETE /api/replay/recordings/:id` — deletes a user-saved recording.
- `GET /api/symbols`, `POST /api/symbols`, `DELETE /api/symbols?symbol=...` — manage watched pairs (up to 30).
- `PATCH /api/settings` — atomically validates and updates runtime settings (including `execution_latency_ms`, `simulate_latency_recheck`, `transfer_delay_enabled`, `transfer_delay_scale`, `alert_min_bps`, `alert_sound`, `alert_on_halt`, `alert_webhook_url`).
- `GET /api/settings/presets`, `POST /api/settings/presets`, `POST /api/settings/presets/activate`, `DELETE /api/settings/presets/:name` — preset management.
- `POST /api/paper/pause`, `POST /api/paper/resume`, `POST /api/paper/rebalance`, `POST /api/paper/transfer`, `POST /api/paper/trading-toggle`, `POST /api/paper/reset` — paper engine controls.

### API & security protections

- **Same-origin verification & rate limiting:** mutating `/api/*` routes verify `Origin` vs `Host` (`403`) and enforce a `120`/min per-IP sliding-window limit (`429`).
- **SSRF-safe webhook alerts:** outbound `alert_webhook_url` accepts only `https://` URLs on explicitly allowlisted Discord, Slack, and Telegram hosts (`discord.com`, `discordapp.com`, `hooks.slack.com`, `api.telegram.org`), blocking IP literals, localhost, private networks, non-443 ports, redirects, and embedded credentials.
- **Path-confined atomic persistence:** recording IDs are strictly validated (`^[A-Za-z0-9_-]{1,48}$`) and resolved within the configured `./data/recordings` directory using atomic temp-file writes.
- **Safe CSV export:** formula-triggering prefixes (`=`, `@`, `+`, `-`, `\t`, `\r`) in string cells are neutralized before quoting.
- **Strict input validation & optional Bearer auth:** finite numeric bounds, exchange/preset allow-lists, prototype-pollution guards, `64 KB` body cap, and optional `createApiApp({ apiToken })` constant-time Bearer token authentication.

## Testing & linting

```bash
npm test       # runs 27 unit & API integration tests (tsx --test server/engine.test.ts)
npm run lint   # runs oxlint + tsc --noEmit on frontend and server
```

## Notes & limitations

- **Local persistence:** state and recordings are stored atomically in `./data/` (git-ignored) and automatically restored across server restarts.
- **Floating-point rounding:** balances and PnL use IEEE-754 numbers rounded to 8 decimals for quote currency (`roundMoney`) and 10 decimals for base assets (`roundAsset`).
- **Regional exchange access:** exchanges such as Bybit or SafeTrade may restrict certain datacenter IP ranges; their connectors back off automatically and report status in the exchange health indicator while remaining venues continue scanning normally.

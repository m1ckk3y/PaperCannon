**English** | [Русский](README.ru.md)

# PaperCannon

Cross-exchange crypto arbitrage paper-trading dashboard built with **Node.js, TypeScript, Express 5, React 19, and Vite 8**.

Polls public REST ticker and order-book feeds across **Kraken, Gate.io, SafeTrade, LBank, BigONE, and Bybit**, computes net spreads after trading fees, order-book slippage, and staleness penalties, and runs an in-memory paper-trading engine with realistic cross-exchange inventory accounting, network-aware withdrawal fees, lazy auto-rebalancing, and a live Settings drawer.

## Exchanges

| Exchange  | Pair format | Public REST endpoints used |
|---|---|---|
| Kraken    | `BTC/USDT` (resolves legacy `XBT`/`XXBT`/`XDG`/`ZUSD` keys) | `/0/public/Ticker` (batch), `/0/public/Depth` |
| Gate.io   | `BTC_USDT` | `/api/v4/spot/tickers` (batch), `/api/v4/spot/order_book` |
| SafeTrade | `btcusdt` | `/api/v2/peatio/public/markets/{market}/tickers`, `/depth` |
| LBank     | `btc_usdt` | `/v2/depth.do` |
| BigONE    | `BTC-USDT` | `/api/v3/asset_pairs/tickers` (batch), `/depth` |
| Bybit     | `BTCUSDT` | `/v5/market/tickers` (batch), `/v5/market/orderbook` |

No API keys are required — all market data comes from public endpoints. Connectors cache missing/delisted pairs for 30 minutes (`MissingCache`), apply exponential cooldowns on transient timeouts/429/5xx errors, and temporarily back off for 5 minutes when an exchange returns Cloudflare or geo-restriction errors (for example, Bybit `403` responses in restricted regions or SafeTrade challenges).

## Project layout

```
server.ts                # Express 5 API server, security middleware, Vite dev middleware / static serving
server/
  config.ts              # Env defaults, exchange fees, withdrawal fees, transfer networks, default presets
  exchanges.ts           # Public REST connectors for Kraken, Gate.io, SafeTrade, LBank, BigONE, Bybit
  mutex.ts               # AsyncMutex serializing concurrent paper-engine mutations
  paper.ts               # PaperEngine: balances, trades, lazy rebalancing, route selection, PnL, stop-loss
  scanner.ts             # MarketPipeline: polling loop, tick pool, real-book re-pricing, opportunity log
  spread.ts              # Cross-exchange spread, fee, slippage, decay, and staleness math
  symbols.ts             # Canonical pair normalization and exchange ticker formatting
  types.ts               # Shared backend TypeScript interfaces
  engine.test.ts         # Unit and HTTP API integration tests (node:test)
frontend/
  index.html             # App entry HTML and metadata
  vite.config.ts         # Vite 8 config (host 0.0.0.0, port 3000, HMR disabled)
  src/
    App.tsx              # Dashboard root shell, state polling, and theme wiring
    App.css              # Responsive dark/light dashboard and table styles
    index.css            # Design tokens, typography, and theme variables
    theme.ts             # Dark/light theme persistence helper (localStorage key: arb.theme)
    types.ts             # Frontend API response types
    components/          # Header, HeroStrip, TickersPanel, TradesPanel, OpportunitiesPanel, PaperSidebar, SettingsDrawer
    utils/format.ts      # Number, bps, timestamp, and preset formatting helpers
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
| `ARBITRAGE_NET_BPS_THRESHOLD` | `30` | Minimum net spread (in bps) to flag/execute an opportunity |
| `ARBITRAGE_POLL_INTERVAL` | `2` | Market polling interval in seconds |
| `ARBITRAGE_PAPER_STARTING_QUOTE` | `1000` | Starting `USDT` balance per exchange |
| `ARBITRAGE_PAPER_BASE_SEED_QUOTE` | `1000` | `USDT` equivalent of each watched base asset seeded per exchange |
| `ARBITRAGE_PAPER_NOTIONAL_PCT` | `0.37` | Per-trade size as a fraction of starting capital (`0.37` = 37%) |
| `ARBITRAGE_PAPER_REBALANCE_TARGET` | `3` | Target inventory reserve after a lazy rebalance (in trade multiples) |
| `TRUST_PROXY` | *(unset)* | Express `trust proxy` setting (`true` or hop count like `1`) when deployed behind a reverse proxy |

## Dashboard overview

The UI polls `GET /api/state` sequentially every second and supports dark and light themes (saved in `localStorage`).

- **Top bar:** `PaperCannon` title, server clock, **Settings** drawer button, and theme toggle.
- **Left column:**
  - **Best Opportunity & Net PnL:** live top net spread across enabled exchanges/pairs alongside net paper PnL (gross PnL minus withdrawal fees).
  - **Tickers:** live bid/ask matrix across all 6 exchanges, inline `on/off` toggles per exchange column and per pair row, and an inline add/remove symbol bar.
  - **Paper trades:** executed simulated trades with route, filled size, buy/sell VWAP prices, trading fees, and PnL.
  - **Recent opportunities:** rolling log of detected spreads above threshold.
- **Right column (Paper trading):**
  - **Controls:** Pause/Resume trading and Reset (re-seeds balances from live mid-prices and clears trades/transfers).
  - **Balances:** per-exchange asset inventory with low-balance indicators.
  - **Withdrawal fees paid:** per-exchange and per-asset withdrawal fees converted to quote currency, with an aligned **Total** footer row.
  - **Rebalance moves:** manual cross-exchange transfer form plus the transfer history (showing chosen network and fee).

## HTTP API

All endpoints are served from the same origin on port `3000`:

- `GET /health` — liveness check (`{ "status": "ok" }`).
- `GET /api/state` — full snapshot: ticks, spreads, opportunities, balances, trades, transfers, withdrawal fee breakdown, effective thresholds, and presets.
- `GET /api/symbols` — list of watched pairs (default: `BTC/USDT`, `ETH/USDT`, `SOL/USDT`).
- `POST /api/symbols` — `{ "symbol": "DOGE/USDT" }` adds a pair (up to 30 watched pairs), immediately fetches quotes, and seeds base inventory.
- `DELETE /api/symbols?symbol=DOGE/USDT` — removes a pair from the watchlist and clears its tick/spread entries.
- `PATCH /api/settings` — atomically validates and updates runtime settings (threshold, notional, rebalancing, fee ceiling, stop-loss, cooldown, poll interval, staleness, maker/taker fees). Any invalid field returns `400` without mutating state.
- `GET /api/settings/presets` — list saved presets (includes built-in `seed-1000` preset ready to activate).
- `POST /api/settings/presets` — `{ "name": "...", "settings": { ... } }` creates or updates a preset (up to 30 presets).
- `POST /api/settings/presets/activate` — `{ "name": "...", "settings": { ... } }` applies a preset atomically and marks it active.
- `DELETE /api/settings/presets/:name` — deletes a preset.
- `POST /api/paper/pause` / `POST /api/paper/resume` — pause or resume paper execution while keeping market scanning active.
- `POST /api/paper/rebalance` — manually trigger a cross-exchange rebalance across all assets.
- `POST /api/paper/transfer` — `{ "asset", "from_exchange", "to_exchange", "amount" }` moves inventory on the cheapest shared transfer network.
- `POST /api/paper/trading-toggle` — `{ "kind": "symbol" | "exchange", "key": "...", "enabled": true | false }` disables or re-enables trading on a pair or exchange without removing it from the price matrix.
- `POST /api/paper/reset` — resets paper balances, trades, transfers, and fee counters using fresh live prices.

### API protections

Mutating `/api/*` routes (`POST`, `PATCH`, `DELETE`) enforce:

- **Same-origin verification:** browser requests with a mismatched `Origin` header vs `Host` / `X-Forwarded-Host` receive `403`.
- **Per-IP rate limiting:** sliding window capped at `120` mutations per minute (`429` when exceeded).
- **Strict input validation:** finite numeric bounds, boolean checks, exchange allow-listing, preset key allow-listing, prototype-pollution guards, and a `64 KB` JSON body limit (`400` / `413` JSON responses, never HTML stack traces).
- **Optional Bearer token guard:** `createApiApp({ apiToken })` supports constant-time Bearer token validation (`401`) for programmatic deployments while allowing same-origin browser usage without manual token configuration by default.

## Transfer networks & withdrawal fees

Built-in transfer routes (`DEFAULT_PAPER_NETWORKS` in `server/config.ts`) model per-exchange, per-asset networks with withdrawal fee, minimum withdrawal amount, and separate `wd` / `dep` availability flags.

When transferring `asset` from exchange `A` to exchange `B`:

1. Both exchanges' network tables are intersected on canonical network names (handling aliases such as `BSC` / `BEP20`, `TRC20` / `TRON`, `ERC20` / `ETH`, `SOL` / `SPL`, `ARBITRUM ONE`, etc.).
2. Only networks with `wd: true` on `A` and `dep: true` on `B` are eligible.
3. The cheapest eligible network is picked (with deterministic tie-breaking); if no route exists or the amount is below minimum / above available balance, the transfer is refused cleanly.
4. The source pays `amount + fee`, the destination receives the full `amount`, and the fee is recorded in `withdrawal_fees_paid` and `withdrawal_fees_breakdown`.

## Core paper-engine invariants

1. **Dual-leg balance check:** a trade executes only if `buy_exchange` holds enough quote (`amount * buy_vwap * (1 + buy_fee)`) and `sell_exchange` holds enough base (`amount`).
2. **Real order-book re-pricing:** candidate opportunities are re-priced against real L2 depth (`paper_liquidity_depth` levels, default `20`) on both venues before execution, shrinking size to available book liquidity and skipping fills below `paper_min_trade_quote` (default `50` USDT).
3. **Fee ceiling:** when enabled (`paper_fee_ceiling_enabled`), trades whose combined trading fees exceed `paper_max_fee_to_margin_ratio` × net margin (default `1.5`) are skipped.
4. **Lazy auto-rebalancing:** triggered only when inventory falls below `buffer_trades * trade_size`, pulling from the most surplus venue up to `target_trades * trade_size` (`buffer_trades < target_trades` enforced).
5. **Stop-loss guard:** setting `stop_pnl_loss` halts new paper trades once net PnL drops below `-stop_pnl_loss` until reset or raised.
6. **Outlier quote & cross-pair protection:** seeding filters extreme price outliers (`MAX_PRICE_SPREAD = 3`, `MAX_SEED_FACTOR = 10`) and seeds `USDT`-quoted pairs first so non-USDT cross-pairs (e.g. `DOGE/BTC`) can be valued via live `USDT` reference prices.
7. **Concurrency safety:** all state-changing paper operations (`execute`, `transfer`, `rebalanceAll`, `seed`) acquire `AsyncMutex`.

## Default exchange trading fees

Configured in `server/config.ts` and editable live in the Settings drawer (`maker_fees` / `taker_fees`):

| Exchange | Maker | Taker |
|---|---|---|
| Kraken | `0.16%` | `0.26%` |
| Gate.io | `0.20%` | `0.20%` |
| SafeTrade | `0.10%` | `0.10%` |
| LBank | `0.20%` | `0.20%` |
| BigONE | `0.10%` | `0.10%` |
| Bybit | `0.10%` | `0.10%` |

## Testing & linting

```bash
npm test       # runs 18 unit & API integration tests (tsx --test server/engine.test.ts)
npm run lint   # runs oxlint + tsc --noEmit on frontend and server
```

## Notes & limitations

- **In-memory state:** watchlist, settings, presets, switches, balances, trades, and transfers live in memory and reset when the Node process restarts.
- **Floating-point rounding:** balances and PnL use IEEE-754 numbers rounded to 8 decimals for quote currency (`roundMoney`) and 10 decimals for base assets (`roundAsset`).
- **Simulated execution only:** paper trades assume instant fills against the fetched L2 snapshot and instant cross-exchange transfers (no on-chain confirmation delay or partial-fill race conditions).
- **Regional exchange access:** exchanges such as Bybit or SafeTrade may restrict certain cloud/datacenter IP ranges; when blocked, their connectors back off automatically while the remaining exchanges continue scanning normally.

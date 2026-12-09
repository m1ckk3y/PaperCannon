# PaperCannon — cross-exchange arbitrage bot (paper trading)

**English** | [Русский](README.ru.md)

A cross-exchange crypto arbitrage bot that collects tickers and order books from
public exchange endpoints, computes the net spread between exchange pairs taking
fees and slippage into account, and then executes trades with full cost
accounting (including network withdrawal fees).

## Stack

- Python 3.14, asyncio, FastAPI, SQLAlchemy + SQLite (async, aiosqlite)
- Frontend: React + TypeScript + Vite (dark/light theme, toggle in the header)

## Exchanges

`Kraken`, `Gate.io`, `SafeTrade`, `LBank`, `BigONE`, `Bybit` — public endpoints
only (tickers/order books), no API keys required. Each exchange is implemented
as an `ExchangeConnector` with `get_ticker`, `get_orderbook`, `get_balances`,
and `watch_ticks` methods.

Pair formats: Kraken `BTC/USDT` (native USDT pairs), Gate `BTC_USDT`,
SafeTrade `btcusdt` (lowercase, no separator), LBank `btc_usdt`
(lowercase, underscore), BigONE `BTC-USDT` (hyphen), Bybit `BTCUSDT`
(uppercase, no separator). Pairs that a given exchange does not list are
skipped cleanly — the connector does not crash.


## Layout

```
backend/
  app/
    main.py            # FastAPI app, lifespan, all HTTP endpoints
    config.py          # settings from env / YAML + network and fee maps
    db.py              # async engine + session
    models.py          # tables: ticks, opportunities, symbols, paper_*, settings, setting_presets
    schemas.py         # Pydantic models Tick / OrderBook / Spread
    exchanges/
      base.py          # abstract ExchangeConnector (+ retries, stale, timeouts)
      kraken.py        # Kraken (public endpoints)
      gate.py          # Gate.io (public endpoints)
      safetrade.py     # SafeTrade (public Peatio API)
      lbank.py         # LBank (v2 REST; ticker without bid/ask -> depth)
      bigone.py        # BigONE (v3 REST; depth via /asset_pairs/{pair}/depth)
      bybit.py         # Bybit (v5 REST; errors in body, book in keys b/a)
    market/
      aggregator.py    # ticks from all connectors into a single pool
      symbols.py       # canonical pairs + mapping to exchange formats
      fees.py          # net spread computation (taker fees, slippage)
    engine/
      scanner.py       # subscribes to the aggregator, logs opportunities
      spread.py        # compares exchange pairs, ranks by net_bps
      paper.py         # paper engine: trades, inventory, rebalance, PnL, gates
  tests/
    test_networks.py       # transfer routes between exchanges
    test_pnl_stop.py       # stop on PnL drawdown
    test_rebalance_loop.py # rebalance loop
frontend/
  src/
    App.tsx          # dashboard, settings, tables
    App.css          # styles
    index.css        # theme variables
    theme.ts         # theme application
    types.ts         # types for the /api/state response
```

## HTTP API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness check |
| `GET` | `/api/state` | Full snapshot: ticks, spreads, opportunities, paper state, settings |
| `GET` / `POST` / `DELETE` | `/api/symbols` | Watchlist management |
| `PATCH` | `/api/settings` | Live update of any setting (editable ones are persisted to the `settings` table) |
| `GET` / `POST` | `/api/settings/presets` | List / save settings presets |
| `POST` | `/api/settings/presets/activate` | Activate a preset (apply its settings) |
| `DELETE` | `/api/settings/presets/{name}` | Delete a preset |
| `POST` | `/api/paper/pause` / `resume` | Pause/resume execution |
| `POST` | `/api/paper/rebalance` | Force a rebalance |
| `POST` | `/api/paper/trading-toggle` | Enable/disable trading for a pair or an exchange |
| `POST` | `/api/paper/transfer` | Manual transfer between exchanges |
| `POST` | `/api/paper/reset` | Reset trades, balances, fees, and PnL |

## Watchlist (dynamic pairs)

The list of watched pairs can be changed on the fly — from the dashboard
("Watchlist" panel) or via the API:

```bash
curl -X POST http://127.0.0.1:8000/api/symbols \
  -H 'Content-Type: application/json' -d '{"symbol":"DOGE/USDT"}'
curl -X DELETE 'http://127.0.0.1:8000/api/symbols?symbol=DOGE%2FUSDT'
```

Input is normalized (`doge-usdt`, `DOGE_USDT`, `DOGEUSDT` → `DOGE/USDT`);
validation allows letters/digits only. The list is persisted in SQLite (the
`symbols` table) and survives a restart; connectors pick up new pairs on the
next polling cycle without restarting the pipeline.

## Disabling an exchange or a pair

`POST /api/paper/trading-toggle`:

```bash
curl -X POST http://127.0.0.1:8000/api/paper/trading-toggle \
  -H 'Content-Type: application/json' -d '{"kind":"exchange","key":"lbank","enabled":false}'
curl -X POST http://127.0.0.1:8000/api/paper/trading-toggle \
  -H 'Content-Type: application/json' -d '{"kind":"symbol","key":"SOL/USDT","enabled":false}'
```

A disabled exchange/pair is **not seeded** on start or reset, is not scanned by
the scanner (for pairs — `scanner.drop_symbol`), and takes no part in execution.
Switch state is persisted to SQLite via `persist_switches()` and survives a
process restart.

## Transfer network: the essentials about fees

A transfer between exchanges is only possible over a network that the sender can
**withdraw** on and the receiver can **deposit** on. These sets do not match:
BigONE accepts a USDT deposit over Solana but cannot withdraw over it; LBank
accepts TON and AVAX-C while withdrawal over them is closed. The route is
therefore computed as the intersection of "sender withdrawal ∩ receiver
deposit", not from the sender's network list — otherwise you get routes the
counterparty physically cannot accept, plus overpayment on the rest.

The full map lives in `backend/app/config.py` → `paper_networks`:

```
paper_networks[exchange][asset][network] = {fee, min, wd, dep}
```

`fee` and `min` are in units of the asset itself; `wd`/`dep` indicate whether
withdrawal and deposit are open on that network. Network synonyms
(`bep20` ↔ `bsc` ↔ `binance_smart_chain`, `trc20` ↔ `tron`, `erc20` ↔ `eth` ↔
`ethereum`, `sol` ↔ `solana` …) are normalized to a canonical name before
comparison.

A transfer picks the **cheapest** allowed network; if none exists, the transfer
is rejected rather than carried out with an invented fee. The network actually
used is written to the log:

```
PAPER TRANSFER 50 USDT gate -> safetrade via trc20 (withdrawal fee 1.5)
```

The same network is visible in the dashboard under the **Rebalance moves**
table (`Network` column) — i.e. it shows the route that was really applied.


## Invariants

- No real orders — paper engine only.
- Spread = `best_ask(A)` vs `best_bid(B)` minus both taker fees minus slippage.
- Prices and volumes are `Decimal`, never `float`.
- A single exchange failing degrades to polling and is marked `stale`; the loop does not crash.
- A trade is not executed if the profitable volume in the book is below `min_trade_quote` —
  a micro-trade will not cover the fixed costs.

## Settings

All settings are live: the dashboard sends `PATCH /api/settings` and the engine
applies them on the next cycle without a restart. `/api/state` returns the
current values.

Settings editable in the UI (`buffer_trades`, `target_trades`,
`fee_ceiling_enabled`, `max_fee_to_margin`, `capital`, `base_seed_quote`,
`notional_pct`) are additionally **persisted** to SQLite (the `settings` table)
and survive a process restart — without this the panel would silently "forget"
changes on every restart.

### Presets

The dashboard can save and apply named settings presets (the **Presets**
section of the Settings panel). A preset is a snapshot of all editable
parameters (capital, notional_pct, buffer/target, fee ceiling, etc.).

| Action | API endpoint | Meaning |
|---|---|---|
| List | `GET /api/settings/presets` | All presets and which one is active. The same list arrives in `/api/state` as `presets`. |
| Save/overwrite | `POST /api/settings/presets` | Body `{"name": "…", "settings": {…}}` — a snapshot of the current settings. |
| Activate | `POST /api/settings/presets/activate` | Applies the preset's saved settings to the engine (through the same `patch_settings` used for manual edits), marks the preset active, and persists the durable subset. |
| Delete | `DELETE /api/settings/presets/{name}` | Deletes the preset. |

Activation does not require resending the settings — `{"name": "seed-1000"}`
is enough. The frontend keeps one active preset at a time (activating another
deactivates the previous one).

### Entry & sizing

| Field | API key | Meaning |
|---|---|---|
| **Threshold (bps)** | `threshold_bps` | Minimum net spread at which the scanner notices an opportunity. 1 bps = 0.01%. The rebalance cost is added on top, so the real entry threshold is higher (visible in the "Entry threshold" block). |
| **Trade size %** | `notional_pct` | Trade size as a fraction of capital per exchange: `notional = pct × capital`. The main mode. `(0, 0.5]` is allowed — above 0.5 the exchange is drained and trades are skipped. |
| **Absolute notional** | `notional_abs` | Fallback fixed trade size in USDT. Used only if `Trade size %` is empty or 0. |
| **Min fill (quote)** | `min_trade_quote` | Minimum executable volume in USDT. If book liquidity allows a profitable trade only below this, the trade is **skipped**. |
| **Liquidity depth** | `liquidity_depth` | How many book levels to read when sizing a trade (20 = 20 levels per side). More — more accurate VWAP, but more requests. |
| **Cooldown (s)** | `cooldown` | Minimum interval between two executions on the same route. Without it a persistent spread fires hundreds of identical trades per second. |

Trade sizing walks the real book: the engine descends through levels while the
route stays profitable and takes the maximum within the target volume. If there
is no profitable volume at all, it is a skip logged as
`PAPER SKIP … no profitable fill within book`; a clip below `min_trade_quote`
is rejected with a separate reason `fillable X quote < min Y`.

### Stop loss (halt trading on drawdown)

| Field | API key | Meaning |
|---|---|---|
| **Stop loss (USDT)** | `stop_pnl_loss` | Stop trading when net PnL draws down to the value (supplied as a positive number, compared as `−loss`). An empty string or `0` removes the limit. |

The gate fires **before** trade execution and uses **net** PnL (including
withdrawal fees) — otherwise a positive gross with fees eaten would not stop
trading. The halt also blocks `rebalance_all()` so the engine does not keep
paying withdrawal fees after triggering. The halt reason is returned in
`/api/state` as `halt_reason`.

### Rebalance (inventory levelling)

| Field | API key | Meaning |
|---|---|---|
| **Buffer (trades)** | `buffer_trades` | Working reserve of an exchange in "trades". An exchange is considered drained when its balance falls below `buffer_trades × trade size`. Must be **strictly less** than `target_trades` (otherwise the refill band has zero width and rebalancing fires on every trade). |
| **Refill to (trades)** | `target_trades` | Up to what volume a drained exchange is refilled. A wider buffer → one withdrawal serves more trades (lower share of the fixed fee), but more reserve is needed. |
| **Rebalance min fraction** | `rebalance_min_fraction` | Threshold for the "time to rebalance" flag as a fraction of starting capital (0.1 = 10%). |
| **Cost fallback (bps)** | `rebalance_cost_bps` | Fallback estimate of rebalance cost in bps. The main cost is computed automatically from real fees and the **actual symbol** of the route; this value is the fallback when fees are not configured. |
| **Max fee / margin (×)** | `max_fee_to_margin` | Safety margin for the fee ceiling (see "Route fee ceiling"). Higher — softer, lower — cuts more aggressively; the value must be > 0. |
| **Seed capital / venue** | `capital` | Starting capital per exchange in USDT. |
| **Base seed quote** | `base_seed_quote` | How much USDT to seed into the base asset on each exchange. |
| **Auto-rebalance** | `auto_rebalance` | Perform lazy rebalancing automatically after each trade. Turning it off is useful for observing inventory skew manually. |

### Route fee ceiling

A separate toggle, **Block unprofitable routes (fee ceiling)** (API
`fee_ceiling_enabled`, on by default). Without it a route is gated only on
`net_bps >= threshold + amortised_rebalance_bps`; but amortization over a wide
band can look like "a couple of bps" even when the **absolute** withdrawal fee
exceeds the entire margin of the band — such a route is unprofitable by
construction. The ceiling catches it:

```
refill_fee <= max_fee_to_margin × (target − buffer) × avg_pnl_per_trade
```

On violation the route is rejected with `PAPER SKIP … refill fee …
exceeds …x the band's margin`. It requires trade history (without it the check
is optimistic and blocks nothing), so that an empty engine does not reject all
routes.

Rebalancing is **lazy**: only a genuinely drained exchange is refilled rather
than levelling everything to the mean after every trade. Otherwise every
transfer pays a fixed fee, and a single trade may not cover it.

### Market data

| Field | API key | Meaning |
|---|---|---|
| **Book depth (scan)** | `orderbook_depth` | Book depth used to estimate slippage in the scanner. |
| **Poll interval (s)** | `poll_interval` | Polling interval for exchanges without a WebSocket. Lower → fresher data, higher API load. |
| **Stale after (s)** | `stale_after` | After how many seconds a tick is considered stale and excluded from spread computation. |

### Exchange fees

| Field | API keys | Meaning |
|---|---|---|
| **maker / taker** | `maker_fees`, `taker_fees` | Fee rate per exchange (as a fraction: `0.002` = 0.2%). They affect `net_bps` and PnL. Defaults are real (verified 2026-11): Kraken 0.16/0.26, Gate 0.20/0.20, SafeTrade 0.10/0.10, LBank 0.20/0.20, BigONE 0.10/0.10. |

### Withdrawal fees (not editable in the UI)

The full map is `paper_networks` (see "Transfer network"). The flat fallback
`withdrawal_fees` (exchange → asset → fee) applies only to assets without a
network map:

| Exchange | PEARL | USDT |
|---|---|---|
| Kraken | 3.0 | 1.0 |
| Gate.io | 0.0272 | 0.5 |
| SafeTrade | 0.01 | 1.0 |
| LBank | 1.0 | 0.2 |
| BigONE | 0.02 | 1.0 |

The source loses `amount + fee`, the receiver gets `amount`.

## PnL: three numbers and how they differ

| Metric | API key | What it accounts for |
|---|---|---|
| **gross** | `pnl_gross` | Sum of trade PnL: spread minus taker fees and slippage. |
| **fees** | `rebalance_cost_quote` | All withdrawal fees paid, converted to USDT. |
| **net** | `pnl_net` | `gross − fees` — the **real result**. This is what the dashboard shows as the large number. |

Why the split: a withdrawal fee is fixed and over a session can exceed the whole
spread (observed: gross +859 with net +89 on an exchange with expensive
withdrawal). Reporting gross as "profit" means claiming earnings while actually
at a loss.

The corner cell of the "Withdrawal fees paid" table (intersection of the row and
the Total column) shows the sum of all fees converted to USDT — not a sum of
different coins. It matches `rebalance_cost_quote` to the cent because the
backend computes both from a single source.

The **Reset** button zeroes trades, balances (with re-seeding), the transfer log,
`withdrawal_fees_paid`, and all three PnL metrics.

## Running

**Backend** (API on `http://127.0.0.1:8000`):

```bash
python -m venv venv && . venv/bin/activate
pip install -r backend/requirements.txt
uvicorn backend.app.main:app --reload
```

Main environment variables for paper mode (these are starting values;
persistent settings from a preset/UI override them on load, so the active
`seed-1000` preset is applied on top of env after a restart):

```bash
ARBITRAGE_PAPER_STARTING_QUOTE=3000   # starting USDT per exchange
ARBITRAGE_PAPER_BASE_SEED_QUOTE=3000  # starting USDT into the base asset
ARBITRAGE_PAPER_NOTIONAL_PCT=0.15     # trade size as a fraction of capital
ARBITRAGE_PAPER_REBALANCE_TARGET=5    # refill up to how many "trades"
```

### Preset `seed-1000` (saved and active)

Tuned on live data, not only on a replay of 2,700 opportunities: with 1000 USDT
seed per exchange the real average margin is ≈ 0.30 USDT per trade (rather than
the replay's 0.66), so the notional was raised to lower the fixed withdrawal fee
share, and the ceiling was tightened to cut expensive quote returns.

| Parameter | Value | Why |
|---|---|---|
| `capital` | 1000 | fixed |
| `notional_pct` | 0.45 | larger trade → lower withdrawal drag in bps (450 < 1000 is safe) |
| `buffer_trades` | 1 | wide, shallow band |
| `target_trades` | 4 | band of 3 trades ≥ break-even of an expensive quote return |
| `max_fee_to_margin` | 1.0 | `fee ≤ 3×avg_pnl` cuts `lbank→gate`/`lbank→safetrade` |
| `min_trade_quote` | 50 | keep high — fillability below this does not repay the withdrawal |

Activate it in one click in the **Presets** section or via
`POST /api/settings/presets/activate {"name": "seed-1000"}`.

**Frontend** (dashboard on `http://localhost:5173`, proxies `/api` to the backend):

```bash
cd frontend
npm install
npm run dev
```

### Access from the local network

By default Vite listens on `0.0.0.0`, so the dashboard is reachable from other
devices on the same network: `http://<lan-ip>:5173` (the address is printed by
`./start.sh` and by Vite itself in the `Network:` line).

The backend stays on loopback (`127.0.0.1:8000`) — LAN clients reach the API
through the Vite `/api` proxy, so there is no need to expose port 8000.

- Local only: `ARBITRAGE_FRONTEND_HOST=127.0.0.1 ./start.sh`
- Different port: `ARBITRAGE_FRONTEND_PORT=8080 ./start.sh`

`allowedHosts: true` in `vite.config.ts` is mandatory: without it Vite ≥ 6
answers 403 to requests whose Host header is not `localhost` (DNS-rebinding
protection) and access by IP breaks.

## Tests

```bash
venv/bin/python -m backend.tests.test_bybit_networks
venv/bin/python -m backend.tests.test_seed_guard
venv/bin/python -m backend.tests.test_networks
venv/bin/python -m backend.tests.test_pnl_stop
venv/bin/python -m backend.tests.test_rebalance_loop
venv/bin/python -m backend.tests.test_fee_ceiling
```

## Protection against garbage quotes

The base asset seed is computed as `base_seed_quote / ref_price`, so a single
bad quote can destroy the portfolio. A real case: an exchange returned
`2.79e-6` for `DOGE/USDT` (a number of DOGE/BTC magnitude) instead of `0.0558`,
and the seeder took the **first non-zero** price — the result was
**1,074,209,877 DOGE** seeded instead of ~54,000, i.e. 20,000 times too much.
The error leaked silently into the balance matrix, the rebalance loop, and PnL;
from the outside it looked like one absurd number in the Balances table.

Three independent barriers:

| Barrier | Where | What it does |
|---|---|---|
| Median instead of the first price | `_listing_and_price` | The reference is the median of live mids; quotes differing from the median by more than `_MAX_PRICE_SPREAD` (3×) are discarded. The exchange still counts as listing the pair — only its price is distrusted. |
| Seed notional cap | `seed_symbol_base` | Seeding is rejected if `amount × usdt_price` exceeds `_MAX_SEED_FACTOR` (10×) of `base_seed_quote`. The seed is computed in USDT terms (see cross-pairs below). |
| Filter in `seed()` | `PaperEngine.seed` | For externally supplied prices the same median filter applies, so the derived "trading unit" does not blow up. |

Both entry points into `register_symbol` (seeding on start and
`POST /api/symbols`) go through the shared `_listing_and_price` — previously
each carried its own copy of the "first price" bug.

### Cross-pairs (quote ≠ USDT)

`DOGE/BTC` and `ETH/BTC` are pairs where the quote currency is BTC, not USDT.
All stored prices (`_ref_prices`) are expressed **in the pair's quote
currency**: `DOGE/BTC ≈ 9.55e-7` is DOGE in bitcoins, not in dollars.

Previously seeding divided `base_seed_quote` (1000 USDT) directly by that price
and got `1000 / 9.55e-7 ≈ 1.05 billion DOGE` instead of ~17 thousand — an
overstatement exactly equal to the BTC/USDT rate (~59,000×). The fix:

- **Two-phase seeding**: `register_symbol` (phase 1) only registers the price
  and the exchange whitelist; `seed_symbol_base` (phase 2) seeds after the
  prices of all pairs are known, converting through the chain to USDT:
  `usdt_price(DOGE) = price(DOGE/BTC) × usdt_price(BTC)`, where
  `usdt_price(BTC) = price(BTC/USDT)`.
- **PnL/fillable/notional computed in USDT**: in `execute()`, `rebalance_all()`,
  and `_fee_in_quote()` all monetary values are now normalized to USDT via
  `_usdt_price()`, so a cross-pair yields the same units as a USDT pair.
- **Dependence on pair order removed**: BTC/USDT may come after DOGE/BTC in the
  watchlist — the two-phase approach resolves the reference anyway.

The correct seed for `DOGE/BTC` is `base_seed_quote / (price(DOGE/BTC) ×
price(BTC/USDT))` ≈ 17.5 thousand DOGE (i.e. 1000 USDT worth of DOGE, not
1000 BTC worth of DOGE).

## Known limitations

- **SafeTrade returns Cloudflare instead of JSON** on its public API without a
  VPN — the exchange may degrade to `stale`. Its fee data was verified manually.
- **Thin books on SafeTrade**: the internal spread on some pairs (5.3% observed
  on DOGE versus 0.02–0.14% on other exchanges) produces "profitable"
  opportunities that never execute — the engine correctly declines, but such
  rows clutter the `opportunities` history.
- **Thin liquidity caps volume**: at a 37 bps spread the book may only hold
  3.5 USDT against a minimum of 50 — the trade is skipped. This is a market
  constraint, not a defect; lowering `min_trade_quote` is not advisable, or the
  engine will start "trading" unexecutable volumes. In the **Recent
  opportunities** table the **Fillable (quote)** column shows the executable
  profitable depth in USDT for each opportunity (empty — not measured yet, 0 —
  no profitable volume in the book).
- **The withdrawal fee depends on where the asset accumulated**: the engine
  picks the minimum among available networks, but if the asset sits on an
  exchange with expensive withdrawal, there simply is no cheap route.

Configuration is via environment variables (see `backend/app/config.py`);
exchange API key secrets are read from env (`KRAKEN_API_KEY` etc.) and are not
needed at this stage.

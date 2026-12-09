"""Application configuration.

Reads settings from environment variables and an optional YAML file.
No secrets are hardcoded — API keys are read exclusively from the environment
(e.g. ``KRAKEN_API_KEY``, ``GATE_API_KEY``) and are *not* required for
stage 1, which uses public ticker/orderbook endpoints only.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any

import yaml


#: Names of the well-known API-key environment variables per exchange.
#: Keys are optional: public data (tickers, orderbook) needs none.
API_KEY_ENV = {
    "kraken": "KRAKEN_API_KEY",
    "gate": "GATE_API_KEY",
    "safetrade": "SAFETRADE_API_KEY",
    "lbank": "LBANK_API_KEY",
    "bigone": "BIGONE_API_KEY",
    "bybit": "BYBIT_API_KEY",
}

#: Names of the API-secret environment variables per exchange.
API_SECRET_ENV = {
    "kraken": "KRAKEN_API_SECRET",
    "gate": "GATE_API_SECRET",
    "safetrade": "SAFETRADE_API_SECRET",
    "lbank": "LBANK_API_SECRET",
    "bigone": "BIGONE_API_SECRET",
    "bybit": "BYBIT_API_SECRET",
}


def _env_decimal(name: str, default: str) -> Decimal:
    return Decimal(os.environ.get(name, default))


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ[name])
    except (KeyError, ValueError):
        return default


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


#: Default per-exchange maker/taker fees (fractions), verified 2026-11.
#: Used by ``Settings.exchange_config`` so the engine prices each venue with
#: its real cost instead of a flat 0.1% for everyone. Kraken in particular is
#: 0.26% taker — assuming 0.1% there overstates spreads by ~32 bps.
DEFAULT_EXCHANGE_FEES: dict[str, tuple[Decimal, Decimal]] = {
    # name: (maker, taker)
    "kraken": (Decimal("0.0016"), Decimal("0.0026")),
    "gate": (Decimal("0.002"), Decimal("0.002")),
    "safetrade": (Decimal("0.001"), Decimal("0.001")),
    "lbank": (Decimal("0.002"), Decimal("0.002")),
    "bigone": (Decimal("0.001"), Decimal("0.001")),
    "bybit": (Decimal("0.001"), Decimal("0.001")),
}


@dataclass
class ExchangeConfig:
    """Per-exchange runtime settings."""

    name: str
    #: Default maker/taker fees as fractions, e.g. Decimal("0.001") == 0.1%.
    maker_fee: Decimal = Decimal("0.001")
    taker_fee: Decimal = Decimal("0.001")
    #: HTTP timeout, seconds.
    timeout: float = 10.0
    #: Max retries on transient errors.
    max_retries: int = 3
    #: Base backoff between retries, seconds (exponential).
    retry_base_delay: float = 0.5


@dataclass
class Settings:
    """Top-level application settings."""

    #: Active exchanges (connectors to instantiate), lower-case names.
    #: Kraken is kept for majors; PEARL trades on gate/safetrade/lbank/bigone.
    exchanges: list[str] = field(
        default_factory=lambda: [
            "kraken", "gate", "safetrade", "lbank", "bigone", "bybit",
        ]
    )
    #: Canonical symbols to watch, e.g. "BTC/USDT".
    symbols: list[str] = field(
        default_factory=lambda: ["BTC/USDT", "ETH/USDT", "SOL/USDT"]
    )
    #: Spread threshold in basis points (1 bps = 0.01%).
    net_bps_threshold: Decimal = Decimal("30")
    #: Orderbook depth for slippage estimation.
    orderbook_depth: int = 5
    #: Score opportunities over the FULL round trip (four taker fees: open
    #: both legs, close both) instead of the entry only. Set false to restore
    #: the legacy entry-only net_bps (two takers), which is optimistic: a
    #: route positive on entry can still lose on the cycle.
    round_trip_spread: bool = True
    #: Latency-decay penalty, a fraction of the gross spread lost per second
    #: between the scan and the fill. The spread itself narrows over that
    #: window, which is a real loss separate from order-book slippage; the
    #: per-second rate times the execution delay subtracts from the net.
    spread_decay_per_second: Decimal = Decimal("0")
    #: Execution delay (seconds) assumed when pricing the decay above; also
    #: the latency the decay term is scaled by. 0 disables the term.
    execution_latency_ms: int = 0
    #: Polling interval (seconds) used when a connector has no WebSocket.
    poll_interval: float = 1.0
    #: Seconds after which a tick is considered stale.
    stale_after: float = 15.0
    #: Max net penalty (fraction) charged for a quote at/over the staleness
    #: threshold; scales linearly with age. 0 disables (backward compatible).
    #: De-rates edges on legs whose quote is old, without the hard binary cut.
    #: 0.0015 = 15 bps, calibrated to the p75 adverse-move over the 15 s
    #: staleness window measured from the recorded opportunity history.
    stale_max_penalty: Decimal = Decimal("0.0015")
    #: SQLite database URL.
    database_url: str = "sqlite+aiosqlite:///./arbitrage.db"

    # --- paper-trading engine ---
    #: Master switch for the simulated execution engine.
    paper_enabled: bool = True
    #: Seed quote (USDT) cash balance per exchange.
    paper_starting_quote: Decimal = Decimal("1000")
    #: Quote-equivalent value to seed for the base asset of each symbol in
    #: ``paper_base_seed_symbols`` (e.g. 1000 USDT worth of PEARL).
    paper_base_seed_quote: Decimal = Decimal("1000")
    #: Symbols whose base asset is pre-seeded (held at start) on its venues.
    paper_base_seed_symbols: list[str] = field(
        default_factory=lambda: ["PEARL/USDT"]
    )
    #: Notional (quote terms) of each simulated trade.
    #: Measured (100 trades, seed 1000/venue, real withdrawal fees): net PnL
    #: after rebalance fees is 74.2 USDT at notional=500 vs 22.9 at 200 and
    #: -3.9 at 100. A fixed withdrawal fee amortises over
    #: ``target_trades * notional`` of volume, so a *larger* notional lowers
    #: the bps drag (5.2 vs 8.6 vs 23.9 bps). Keep it as large as inventory
    #: allows — shrinking it makes the fee drag worse, not better.
    paper_trade_notional: Decimal = Decimal("500")
    #: Trade size as a fraction of the per-venue starting capital
    #: (``paper_starting_quote``). When set (> 0) this REPLACES the absolute
    #: ``paper_trade_notional``: ``notional = pct * starting_quote``.
    #: Expressing the trade as a share of capital keeps the fee drag
    #: scale-invariant: drag_bps = fee / (target_trades * pct * capital), so it
    #: depends only on the ratio (not the absolute seed) and *falls* as capital
    #: Set to null/0 to fall back to the absolute notional.
    #: Default 0.37 — tuned by replaying 2,700 recorded PEARL opportunities
    #: (per-route cooldown applied) through the real gating + lazy-rebalance
    #: cost model at a 1000 USDT venue seed. NET after all fees:
    #:   pct 0.33 → 288 · 0.35 → 308 · 0.37 → 330 · 0.39 → 352 (peak)
    #:   pct 0.40 → 341 with inventory skips appearing (venue runs dry)
    #: 0.39 is the measured peak but sits right at the depletion edge; 0.37
    #: keeps ~6% below it with zero inventory skips, and held up on both
    #: halves of the sample independently.
    paper_notional_pct: Decimal | None = Decimal("0.37")
    #: Minimum seconds between two recorded/executed ops on the same route.
    opportunity_cooldown: float = 5.0
    #: Rebalance flag fires when a balance falls below this fraction of start.
    paper_rebalance_min_fraction: Decimal = Decimal("0.1")
    #: Lazy rebalance: a venue's working inventory is considered "depleted"
    #: when it drops below this many trades' worth of the asset
    #: (quote = notional, base = notional / ref price). Depleted venues get
    #: refilled to ``paper_rebalance_target_trades`` worth, from the richest
    #: donor. Raising these batches several trades per withdrawal, amortising
    #: the fixed withdrawal fee over more volume (fewer bps of drag).
    paper_rebalance_buffer_trades: Decimal = Decimal("1")
    #: Refill target. Replay-tuned on 2,700 recorded opportunities at a
    #: 1000 USDT seed: target=3 gave the best NET (330 USDT at pct 0.37) —
    #: 4 and 5 widen the band but cost inventory headroom, which shows up as
    #: skipped trades (inv-skip) rather than savings once pct is near 0.4.
    #: Pair 3 with a low buffer (1) so the band is wide but shallow.
    paper_rebalance_target_trades: Decimal = Decimal("3")
    #: Amortised cost of the withdrawal transfer needed to close the inventory
    #: loop, in bps. Added to the entry threshold so the engine only fires
    #: trades whose net spread also covers the eventual rebalance. Recompute
    #: from fees: approx ``withdrawal_fee / (target_trades * notional) * 1e4``.
    paper_rebalance_cost_bps: Decimal = Decimal("8")
    #: Per-route cost ceiling. A flat withdrawal fee is only economic when the
    #: volume one refill band buys earns it back, so a route is vetoed outright
    #: when its refill fee exceeds ``paper_max_fee_to_margin_ratio`` times
    #: ``(target - buffer) * avg_pnl_per_trade``. This catches what the
    #: amortised-bps gate cannot: spreading a big fee over a wide band makes it
    #: read as a handful of bps while the absolute fee still dwarfs the edge.
    #: Measured motivation: a TRC20 top-up of 1.5 USDT against a ~0.66 USDT
    #: per-trade edge was structurally loss-making yet kept firing.
    paper_fee_ceiling_enabled: bool = True
    #: Slack multiplier on the ceiling. 1.0 = veto anything that cannot pay for
    #: itself; live per-trade PnL is noisy, so allow some headroom before
    #: refusing a route.
    paper_max_fee_to_margin_ratio: Decimal = Decimal("1.5")
    #: Stop-loss threshold on NET PnL (quote/USDT, withdrawal fees included).
    #: Once crossed, ``execute()`` refuses new trades until the limit is
    #: cleared or the engine is reset. Gives a positive magnitude, e.g. 50
    #: means \"stop at -50\"; None disables it. Net (not gross) is the right
    #: basis: withdrawal fees are what turn a positive gross into a realised
    #: loss, so a limit on gross would fire late.
    paper_stop_pnl_loss: Decimal | None = None
    #: Minimum executable trade size (quote terms). When order-book liquidity
    #: limits a profitable trade below this, the engine sizes down and skips
    #: if still below — a too-small fill can't cover the fixed costs.
    paper_min_trade_quote: Decimal = Decimal("50")
    #: Order-book depth (levels) fetched to size a trade against real liquidity.
    paper_liquidity_depth: int = 20
    #: When True, after every trade the engine auto-equalizes base and quote
    #: holdings across exchanges (closes the inventory loop automatically).
    paper_auto_rebalance: bool = True
    #: Withdrawal (transfer-out) fees charged by each exchange per asset, in
    #: asset units. Applied on every rebalance/transfer leg: the source balance
    #: is reduced by ``amount + fee`` while the destination receives ``amount``.
    #: Defaults are the verified flat on-chain withdrawal fees (per asset, best
    #: network) as of 2026-11:
    #:   Kraken:    USDT 1.0 (Tron TRC20, min 6) · PEARL 3.0 (min 4.6)
    #:   Gate.io:   USDT 0.5 (BEP20/Solana, min 1) · PEARL 0.0272
    #:   SafeTrade: USDT 1.0 (TRC20, min 5) · PEARL 0.01
    #:   LBank:     USDT 0.2 (BEP20, min 2) · PEARL 1.0 (Pearl chain, min 1)
    #:              — from the public /v2/withdrawConfigs.do API
    #:   BigONE:    USDT 1.0 (BSC, min 10) · PEARL 0.02 (Pearl gw)
    #:              — from the public /api/v3/assets API
    #: Deprecated flat fallback: per (exchange, asset) fee, used only for
    #: single-network assets or when no per-network detail is known.
    paper_withdrawal_fees: dict[str, dict[str, Decimal]] = field(
        default_factory=lambda: {
            "kraken": {
                "USDT": Decimal("1.0"),
                "PEARL": Decimal("3.0"),
                "BTC": Decimal("0.000015"),
                "ETH": Decimal("0.0018"),
                "SOL": Decimal("0.01"),
                "DOGE": Decimal("5"),
                "XRP": Decimal("0.02"),
            },
            "gate": {
                # Was 0.5 (BEP20-only). USDT now rides the cheapest shared
                # network (Aptos/Arbitrum/Polygon 0.04-0.05), so keep the flat
                # value as the conservative fallback rather than the norm.
                "USDT": Decimal("0.5"),
                "PEARL": Decimal("0.0272"),
                "BTC": Decimal("0.00003"),
                "ETH": Decimal("0.000445"),
                "SOL": Decimal("0.01"),
                "DOGE": Decimal("2"),
                "XRP": Decimal("0.02"),
            },
            "safetrade": {
                "USDT": Decimal("1.0"),
                "PEARL": Decimal("0.01"),
                "BTC": Decimal("0.00005"),
                "ETH": Decimal("0.001"),
                "SOL": Decimal("0.01"),
                "DOGE": Decimal("2"),
                "XRP": Decimal("0.02"),
            },
            "lbank": {
                "USDT": Decimal("0.2"),
                "PEARL": Decimal("1.0"),
                "BTC": Decimal("0.00005"),
                "ETH": Decimal("0.0001"),
                "SOL": Decimal("0.01"),
                "DOGE": Decimal("2"),
                "XRP": Decimal("0.02"),
            },
            "bigone": {
                "USDT": Decimal("1.0"),
                "PEARL": Decimal("0.02"),
                "BTC": Decimal("0.0005"),
                "ETH": Decimal("0.003"),
                "SOL": Decimal("0.01"),
                "DOGE": Decimal("2"),
                "XRP": Decimal("0.02"),
            },
        }
    )

    #: Per-asset withdrawal/deposit network map, built from the venues' own
    #: public APIs on 2026-11-23: LBank /v2/assetConfigs.do (fee, min, canDraw,
    #: canDeposit), BigONE /api/v3/assets (binding_gateways with
    #: is_withdrawal_enabled / is_deposit_enabled), Gate /spot/currencies
    #: (per-chain withdraw_disabled / deposit_disabled; Gate publishes no fee
    #: via API, so its numbers come from the published table). Kraken and
    #: SafeTrade expose no network data publicly — their entries are the
    #: published withdrawal tables, with deposit assumed equal to withdrawal.
    #:
    #: Shape: exchange -> ASSET -> network -> {fee, min, wd, dep}.
    #: ``fee``/``min`` are in the ASSET's own units; ``wd``/``dep`` flag
    #: whether that network is open for withdrawal and for deposit.
    #:
    #: Both flags matter. A transfers is only possible on a network the sender
    #: can WITHDRAW on and the receiver can DEPOSIT on — these sets differ:
    #: BigONE accepts USDT deposits on Solana but cannot withdraw there, and
    #: LBank accepts TON/AVAX-C deposits while withdrawals are closed. Pricing
    #: a route off the sender's cheapest network alone (the previous model)
    #: produced routes the counterpart cannot receive and overcharged the rest.
    paper_networks: dict[str, dict[str, dict[str, dict[str, Decimal | bool | None]]]] = field(
        default_factory=lambda: {
            "kraken": {
                "USDT": {
                    "arbitrum": {
                        "fee": Decimal("1"),
                        "min": Decimal("4"),
                        "wd": True,
                        "dep": True,
                    },
                    "avaxc": {
                        "fee": Decimal("1"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                    "erc20": {
                        "fee": Decimal("0.6132"),
                        "min": Decimal("0.73584"),
                        "wd": True,
                        "dep": True,
                    },
                    "optimism": {
                        "fee": Decimal("1"),
                        "min": Decimal("2.5"),
                        "wd": True,
                        "dep": True,
                    },
                    "polygon": {
                        "fee": Decimal("1"),
                        "min": Decimal("2"),
                        "wd": True,
                        "dep": True,
                    },
                    "sol": {
                        "fee": Decimal("1.032"),
                        "min": Decimal("1.2384"),
                        "wd": True,
                        "dep": True,
                    },
                    "ton": {
                        "fee": Decimal("0.1"),
                        "min": Decimal("2.5"),
                        "wd": True,
                        "dep": True,
                    },
                    "trc20": {
                        "fee": Decimal("1"),
                        "min": Decimal("6"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "PEARL": {
                    "pearl": {
                        "fee": Decimal("3"),
                        "min": Decimal("1"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "BTC": {
                    "btc": {
                        "fee": Decimal("0.000015"),
                        "min": Decimal("0.0005"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "ETH": {
                    "erc20": {
                        "fee": Decimal("0.0018"),
                        "min": Decimal("0.005"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "SOL": {
                    "sol": {
                        "fee": Decimal("0.01"),
                        "min": Decimal("0.05"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "DOGE": {
                    "doge": {
                        "fee": Decimal("5"),
                        "min": Decimal("50"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "XRP": {
                    "xrp": {
                        "fee": Decimal("0.02"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                },
            },
            "gate": {
                "USDT": {
                    "algo": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": False,
                    },
                    "aptos": {
                        "fee": Decimal("0.04"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "arbitrum": {
                        "fee": Decimal("0.05"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "avaxc": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "bep20": {
                        "fee": Decimal("0.5"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "celo": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "dotsm": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "eos": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": False,
                    },
                    "erc20": {
                        "fee": Decimal("1"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "gram": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "gtevm": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "kavaevm": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "klay": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "mon": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "near": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "opbnb": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "optimism": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "polygon": {
                        "fee": Decimal("0.05"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "sol": {
                        "fee": Decimal("0.5"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "ton": {
                        "fee": None,
                        "min": None,
                        "wd": False,
                        "dep": True,
                    },
                    "trc20": {
                        "fee": Decimal("1.5"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "xpl": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "xtz": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                },
                "PEARL": {
                    "pearl": {
                        "fee": Decimal("0.0272"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                },
                "BTC": {
                    "bep20": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "btc": {
                        "fee": Decimal("0.00003"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                },
                "ETH": {
                    "arbitrum": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "base": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "bep20": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "erc20": {
                        "fee": Decimal("0.000445"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "linea": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "manta": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "optimism": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                    "zksync": {
                        "fee": None,
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                },
                "SOL": {
                    "sol": {
                        "fee": Decimal("0.01"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                },
                "DOGE": {
                    "doge": {
                        "fee": Decimal("2"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                },
                "XRP": {
                    "xrp": {
                        "fee": Decimal("0.02"),
                        "min": None,
                        "wd": True,
                        "dep": True,
                    },
                },
            },
            "safetrade": {
                "USDT": {
                    "trc20": {
                        "fee": Decimal("1"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "PEARL": {
                    "pearl": {
                        "fee": Decimal("0.01"),
                        "min": Decimal("1"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "BTC": {
                    "btc": {
                        "fee": Decimal("0.00005"),
                        "min": Decimal("0.0005"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "ETH": {
                    "erc20": {
                        "fee": Decimal("0.001"),
                        "min": Decimal("0.005"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "SOL": {
                    "sol": {
                        "fee": Decimal("0.01"),
                        "min": Decimal("0.05"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "DOGE": {
                    "doge": {
                        "fee": Decimal("2"),
                        "min": Decimal("20"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "XRP": {
                    "xrp": {
                        "fee": Decimal("0.02"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                },
            },
            "lbank": {
                "USDT": {
                    "arbitrum": {
                        "fee": Decimal("0.5"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                    "avaxc": {
                        "fee": Decimal("1"),
                        "min": Decimal("5"),
                        "wd": False,
                        "dep": True,
                    },
                    "bep20": {
                        "fee": Decimal("0.2"),
                        "min": Decimal("2"),
                        "wd": True,
                        "dep": True,
                    },
                    "erc20": {
                        "fee": Decimal("1"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                    "klay": {
                        "fee": Decimal("1"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                    "near": {
                        "fee": Decimal("1"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                    "plasma": {
                        "fee": Decimal("0.2"),
                        "min": Decimal("1"),
                        "wd": True,
                        "dep": True,
                    },
                    "polygon": {
                        "fee": Decimal("1"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                    "sol": {
                        "fee": Decimal("0.5"),
                        "min": Decimal("10"),
                        "wd": True,
                        "dep": True,
                    },
                    "ton": {
                        "fee": Decimal("1"),
                        "min": Decimal("1"),
                        "wd": True,
                        "dep": True,
                    },
                    "trc20": {
                        "fee": Decimal("1.5"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "PEARL": {
                    "pearl": {
                        "fee": Decimal("1"),
                        "min": Decimal("1"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "BTC": {
                    "btc": {
                        "fee": Decimal("0.00005"),
                        "min": Decimal("0.00005"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "ETH": {
                    "arbitrum": {
                        "fee": Decimal("0.0001"),
                        "min": Decimal("0.001"),
                        "wd": True,
                        "dep": True,
                    },
                    "base": {
                        "fee": Decimal("0.0001"),
                        "min": Decimal("0.0005"),
                        "wd": True,
                        "dep": True,
                    },
                    "bep20": {
                        "fee": Decimal("0.0001"),
                        "min": Decimal("0.001"),
                        "wd": True,
                        "dep": True,
                    },
                    "erc20": {
                        "fee": Decimal("0.0001"),
                        "min": Decimal("0.001"),
                        "wd": True,
                        "dep": True,
                    },
                    "linea": {
                        "fee": Decimal("0.0001"),
                        "min": Decimal("0.0006"),
                        "wd": True,
                        "dep": True,
                    },
                    "optimism": {
                        "fee": Decimal("0.0001"),
                        "min": Decimal("0.003"),
                        "wd": True,
                        "dep": True,
                    },
                    "robinhood": {
                        "fee": Decimal("0.0001"),
                        "min": Decimal("0.0001"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "SOL": {
                    "sol": {
                        "fee": Decimal("0.0141"),
                        "min": Decimal("0.01"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "DOGE": {
                    "bep20": {
                        "fee": Decimal("18.0668"),
                        "min": Decimal("10"),
                        "wd": True,
                        "dep": True,
                    },
                    "doge": {
                        "fee": Decimal("18.0668"),
                        "min": Decimal("10"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "XRP": {
                    "xrp": {
                        "fee": Decimal("1.0767"),
                        "min": Decimal("10"),
                        "wd": True,
                        "dep": True,
                    },
                },
            },
            "bigone": {
                "USDT": {
                    "bep20": {
                        "fee": Decimal("1"),
                        "min": Decimal("10"),
                        "wd": True,
                        "dep": True,
                    },
                    "erc20": {
                        "fee": Decimal("0.65"),
                        "min": Decimal("0.000001"),
                        "wd": True,
                        "dep": True,
                    },
                    "sol": {
                        "fee": Decimal("3"),
                        "min": Decimal("10"),
                        "wd": False,
                        "dep": True,
                    },
                    "trc20": {
                        "fee": Decimal("3"),
                        "min": Decimal("0.000001"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "PEARL": {
                    "pearl": {
                        "fee": Decimal("0.02"),
                        "min": Decimal("0.00000001"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "BTC": {
                    "btc": {
                        "fee": Decimal("0.000066"),
                        "min": Decimal("0.001"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "ETH": {
                    "bep20": {
                        "fee": Decimal("0.0023"),
                        "min": Decimal("0.001"),
                        "wd": False,
                        "dep": True,
                    },
                    "erc20": {
                        "fee": Decimal("0.0013"),
                        "min": Decimal("0.00000001"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "SOL": {
                    "sol": {
                        "fee": Decimal("0.03"),
                        "min": Decimal("0.03"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "DOGE": {
                    "bep20": {
                        "fee": Decimal("122"),
                        "min": Decimal("14.8"),
                        "wd": False,
                        "dep": True,
                    },
                    "doge": {
                        "fee": Decimal("20"),
                        "min": Decimal("30"),
                        "wd": True,
                        "dep": True,
                    },
                },
                "XRP": {
                    "xrp": {
                        "fee": Decimal("0.2"),
                        "min": Decimal("5"),
                        "wd": True,
                        "dep": True,
                    },
                },
            },
            # Bybit (verified 2026-11-24). Deposit networks come from the
            # public endpoint /v5/asset/deposit/query-allowed-list, which needs
            # no API key; withdrawal fees are published only on the
            # deposit/withdrawal status page (the API equivalent requires a
            # key), so they are transcribed from it and from three independent
            # cross-checks. USDT has many chains at wildly different costs —
            # Polygon 0.07 vs TRC20 1.3 (18x) — so the network choice matters
            # as much here as on Gate.
            "bybit": {
                "USDT": {
                    # Cheapest usable chains first.
                    "mantle": {"fee": Decimal("0"), "min": Decimal("0.3"), "wd": True, "dep": True},
                    "hyperevm": {"fee": Decimal("0"), "min": Decimal("2"), "wd": True, "dep": True},
                    "polygon": {"fee": Decimal("0.07"), "min": Decimal("1"), "wd": True, "dep": True},
                    "arbitrum": {"fee": Decimal("0.1"), "min": Decimal("1"), "wd": True, "dep": True},
                    "avaxc": {"fee": Decimal("0.1"), "min": Decimal("10"), "wd": True, "dep": True},
                    "bep20": {"fee": Decimal("0.15"), "min": Decimal("10"), "wd": True, "dep": True},
                    "ton": {"fee": Decimal("0.15"), "min": Decimal("1"), "wd": True, "dep": True},
                    "sol": {"fee": Decimal("0.5"), "min": Decimal("10"), "wd": True, "dep": True},
                    "celo": {"fee": Decimal("0.5"), "min": Decimal("1"), "wd": True, "dep": True},
                    "erc20": {"fee": Decimal("0.8"), "min": Decimal("6"), "wd": True, "dep": True},
                    "optimism": {"fee": Decimal("1"), "min": Decimal("1"), "wd": True, "dep": True},
                    "monad": {"fee": Decimal("1"), "min": Decimal("2"), "wd": True, "dep": True},
                    "trc20": {"fee": Decimal("1.3"), "min": Decimal("2.6"), "wd": True, "dep": True},
                    # Listed by Bybit but withdrawals suspended at the time of
                    # the check; deposits are still accepted.
                    "aptos": {"fee": Decimal("0.002"), "min": Decimal("0"), "wd": False, "dep": True},
                    "plasma": {"fee": Decimal("0"), "min": Decimal("2"), "wd": False, "dep": True},
                },
                # Single-chain assets: Bybit lists exactly one network each.
                "BTC": {"btc": {"fee": Decimal("0.000057"), "min": Decimal("0.00027"), "wd": True, "dep": True}},
                "ETH": {"erc20": {"fee": Decimal("0.0018"), "min": Decimal("0.002"), "wd": True, "dep": True}},
                "SOL": {"sol": {"fee": Decimal("0.01"), "min": Decimal("0.02"), "wd": True, "dep": True}},
                "DOGE": {"doge": {"fee": Decimal("4"), "min": Decimal("8"), "wd": True, "dep": True}},
                "XRP": {"xrp": {"fee": Decimal("0.2"), "min": Decimal("1.2"), "wd": True, "dep": True}},
                # Bybit does not list PEARL at all (verified against
                # /v5/market/instruments-info: 389 USDT pairs, no PEARL).
            },
        }
    )

    #: Alias map so one network's raw spelling on a venue maps onto the
    #: canonical name used as the key in ``paper_networks``. The venues name the
    #: same chain differently — Gate says "BSC", LBank "bep20(bsc)", BigONE
    #: "BinanceSmartChain", Kraken "polygon" — so a route can only be matched
    #: after normalising. Values are the raw spellings to accept.
    paper_network_aliases: dict[str, list[str]] = field(
        default_factory=lambda: {
            "bep20": ["bep20", "bsc", "binance_smart_chain", "bep20(bsc)"],
            "trc20": ["trc20", "tron", "trx"],
            "erc20": ["erc20", "eth", "ethereum"],
            "sol": ["sol", "solana", "spl"],
            "arbitrum": ["arbitrum", "arbitrum one", "arb", "arbevm"],
            "polygon": ["polygon", "matic", "pol"],
            "optimism": ["optimism", "op", "opeth"],
            "avaxc": ["avaxc", "avalanche c-chain", "c-chain", "avaxchain", "avax_c"],
            "ton": ["ton", "toncoin", "the open network"],
            "aptos": ["aptos", "apt"],
            "plasma": ["plasma"],
            "near": ["near"],
            "klay": ["klay", "kaia"],
            "btc": ["btc", "bitcoin", "xbt"],
            "doge": ["doge", "dogecoin", "xdgge"],
            "xrp": ["xrp", "ripple"],
            "pearl": ["pearl"],
            "base": ["base", "baseevm", "base mainnet"],
            # Bybit-specific spellings (verified from
            # /v5/asset/deposit/query-allowed-list chain names).
            "mantle": ["mantle", "mantle network", "mantle network(usdt0)"],
            "hyperevm": ["hyperevm", "hyperevm (usdt0)"],
            "monad": ["monad", "monad(usdt0)"],
            "celo": ["celo"],
            "arbitrum": ["arbitrum", "arbitrum one", "arb", "arbevm", "arbitrum one(usdt0)"],
            "linea": ["linea", "lineaeth"],
            "zksync": ["zksync", "zksera"],
            "manta": ["manta", "mantaeth"],
            "opbnb": ["opbnb"],
            "robinhood": ["robinhood"],
        }
    )

    #: Per-exchange configs keyed by exchange name.
    exchange_configs: dict[str, ExchangeConfig] = field(default_factory=dict)

    def exchange_config(self, name: str) -> ExchangeConfig:
        """Return the config for *name*, building it with real default fees."""
        cfg = self.exchange_configs.get(name)
        if cfg is None:
            maker, taker = DEFAULT_EXCHANGE_FEES.get(
                name, (Decimal("0.001"), Decimal("0.001"))
            )
            cfg = ExchangeConfig(name=name, maker_fee=maker, taker_fee=taker)
            self.exchange_configs[name] = cfg
        return cfg


def load_settings(path: str | None = None) -> Settings:
    """Load settings from an optional YAML file, then env overrides.

    Precedence: env vars > YAML file > defaults.
    ``path`` defaults to the ``ARBITRAGE_CONFIG`` env var; if that is unset
    and the default file ``config.yaml`` is missing, only defaults are used.
    """
    resolved: str | None = path or os.environ.get("ARBITRAGE_CONFIG")
    data: dict[str, Any] = {}

    candidate = Path(resolved) if resolved else Path("config.yaml")
    if candidate.is_file():
        with candidate.open("r", encoding="utf-8") as fh:
            loaded = yaml.safe_load(fh) or {}
            if isinstance(loaded, dict):
                data = loaded

    settings = Settings()

    # --- simple scalar overrides from env ---
    if data.get("exchanges"):
        settings.exchanges = [str(x).lower() for x in data["exchanges"]]
    if data.get("symbols"):
        settings.symbols = [str(x) for x in data["symbols"]]
    if data.get("net_bps_threshold") is not None:
        settings.net_bps_threshold = Decimal(str(data["net_bps_threshold"]))
    if data.get("orderbook_depth") is not None:
        settings.orderbook_depth = int(data["orderbook_depth"])
    if data.get("round_trip_spread") is not None:
        settings.round_trip_spread = bool(data["round_trip_spread"])
    if data.get("spread_decay_per_second") is not None:
        settings.spread_decay_per_second = Decimal(
            str(data["spread_decay_per_second"])
        )
    if data.get("execution_latency_ms") is not None:
        settings.execution_latency_ms = int(data["execution_latency_ms"])
    if data.get("poll_interval") is not None:
        settings.poll_interval = float(data["poll_interval"])
    if data.get("stale_after") is not None:
        settings.stale_after = float(data["stale_after"])
    if data.get("stale_max_penalty") is not None:
        settings.stale_max_penalty = Decimal(str(data["stale_max_penalty"]))
    if data.get("database_url"):
        settings.database_url = str(data["database_url"])

    # --- paper engine overrides ---
    if data.get("paper_enabled") is not None:
        settings.paper_enabled = bool(data["paper_enabled"])
    if data.get("paper_starting_quote") is not None:
        settings.paper_starting_quote = Decimal(str(data["paper_starting_quote"]))
    if data.get("paper_base_seed_quote") is not None:
        settings.paper_base_seed_quote = Decimal(str(data["paper_base_seed_quote"]))
    if data.get("paper_base_seed_symbols"):
        settings.paper_base_seed_symbols = [str(s) for s in data["paper_base_seed_symbols"]]
    if data.get("paper_trade_notional") is not None:
        settings.paper_trade_notional = Decimal(str(data["paper_trade_notional"]))
    if data.get("paper_notional_pct") is not None:
        raw_pct = data["paper_notional_pct"]
        settings.paper_notional_pct = (
            None if raw_pct in (None, "") else Decimal(str(raw_pct))
        )
    if data.get("opportunity_cooldown") is not None:
        settings.opportunity_cooldown = float(data["opportunity_cooldown"])
    if data.get("paper_rebalance_min_fraction") is not None:
        settings.paper_rebalance_min_fraction = Decimal(
            str(data["paper_rebalance_min_fraction"])
        )
    if data.get("paper_rebalance_buffer_trades") is not None:
        settings.paper_rebalance_buffer_trades = Decimal(
            str(data["paper_rebalance_buffer_trades"])
        )
    if data.get("paper_rebalance_target_trades") is not None:
        settings.paper_rebalance_target_trades = Decimal(
            str(data["paper_rebalance_target_trades"])
        )
    if data.get("paper_rebalance_cost_bps") is not None:
        settings.paper_rebalance_cost_bps = Decimal(
            str(data["paper_rebalance_cost_bps"])
        )
    if data.get("paper_fee_ceiling_enabled") is not None:
        settings.paper_fee_ceiling_enabled = bool(data["paper_fee_ceiling_enabled"])
    if data.get("paper_max_fee_to_margin_ratio") is not None:
        settings.paper_max_fee_to_margin_ratio = Decimal(
            str(data["paper_max_fee_to_margin_ratio"])
        )
    if data.get("paper_min_trade_quote") is not None:
        settings.paper_min_trade_quote = Decimal(
            str(data["paper_min_trade_quote"])
        )
    if data.get("paper_liquidity_depth") is not None:
        settings.paper_liquidity_depth = int(data["paper_liquidity_depth"])
    if data.get("paper_auto_rebalance") is not None:
        settings.paper_auto_rebalance = bool(data["paper_auto_rebalance"])
    if data.get("paper_withdrawal_fees"):
        fees = {}
        for exch, assets in data["paper_withdrawal_fees"].items():
            if isinstance(assets, dict):
                fees[str(exch)] = {
                    str(a): Decimal(str(v)) for a, v in assets.items()
                }
        settings.paper_withdrawal_fees = fees

    # --- per-exchange configs ---
    for name, raw in (data.get("exchanges_config") or {}).items():
        if isinstance(raw, dict):
            cfg = ExchangeConfig(
                name=str(name),
                maker_fee=Decimal(str(raw.get("maker_fee", "0.001"))),
                taker_fee=Decimal(str(raw.get("taker_fee", "0.001"))),
                timeout=float(raw.get("timeout", 10.0)),
                max_retries=int(raw.get("max_retries", 3)),
                retry_base_delay=float(raw.get("retry_base_delay", 0.5)),
            )
            settings.exchange_configs[str(name)] = cfg

    # --- env overrides ---
    env_exchanges = os.environ.get("ARBITRAGE_EXCHANGES")
    if env_exchanges:
        settings.exchanges = [x.strip().lower() for x in env_exchanges.split(",") if x.strip()]
    env_symbols = os.environ.get("ARBITRAGE_SYMBOLS")
    if env_symbols:
        settings.symbols = [x.strip() for x in env_symbols.split(",") if x.strip()]
    settings.net_bps_threshold = _env_decimal(
        "ARBITRAGE_NET_BPS_THRESHOLD", str(settings.net_bps_threshold)
    )
    settings.orderbook_depth = int(
        os.environ.get("ARBITRAGE_ORDERBOOK_DEPTH", str(settings.orderbook_depth))
    )
    settings.round_trip_spread = _env_bool(
        "ARBITRAGE_ROUND_TRIP_SPREAD", settings.round_trip_spread
    )
    settings.spread_decay_per_second = _env_decimal(
        "ARBITRAGE_SPREAD_DECAY_PER_SECOND", str(settings.spread_decay_per_second)
    )
    settings.execution_latency_ms = int(
        os.environ.get("ARBITRAGE_EXECUTION_LATENCY_MS", str(settings.execution_latency_ms))
    )
    settings.poll_interval = _env_float("ARBITRAGE_POLL_INTERVAL", settings.poll_interval)
    settings.stale_after = _env_float("ARBITRAGE_STALE_AFTER", settings.stale_after)
    settings.stale_max_penalty = _env_decimal(
        "ARBITRAGE_STALE_MAX_PENALTY", str(settings.stale_max_penalty)
    )
    settings.database_url = os.environ.get("DATABASE_URL", settings.database_url)

    # --- paper engine env overrides ---
    settings.paper_enabled = _env_bool("ARBITRAGE_PAPER_ENABLED", settings.paper_enabled)
    settings.paper_starting_quote = _env_decimal(
        "ARBITRAGE_PAPER_STARTING_QUOTE", str(settings.paper_starting_quote)
    )
    settings.paper_base_seed_quote = _env_decimal(
        "ARBITRAGE_PAPER_BASE_SEED_QUOTE", str(settings.paper_base_seed_quote)
    )
    env_seed_symbols = os.environ.get("ARBITRAGE_PAPER_BASE_SEED_SYMBOLS")
    if env_seed_symbols:
        settings.paper_base_seed_symbols = [
            x.strip() for x in env_seed_symbols.split(",") if x.strip()
        ]
    settings.paper_trade_notional = _env_decimal(
        "ARBITRAGE_PAPER_NOTIONAL", str(settings.paper_trade_notional)
    )
    env_notional_pct = os.environ.get("ARBITRAGE_PAPER_NOTIONAL_PCT")
    if env_notional_pct is not None:
        settings.paper_notional_pct = (
            None if env_notional_pct.strip() == "" else Decimal(env_notional_pct)
        )
    settings.opportunity_cooldown = _env_float(
        "ARBITRAGE_OPPORTUNITY_COOLDOWN", settings.opportunity_cooldown
    )
    settings.paper_rebalance_min_fraction = _env_decimal(
        "ARBITRAGE_PAPER_REBALANCE_MIN", str(settings.paper_rebalance_min_fraction)
    )
    settings.paper_rebalance_buffer_trades = _env_decimal(
        "ARBITRAGE_PAPER_REBALANCE_BUFFER", str(settings.paper_rebalance_buffer_trades)
    )
    settings.paper_rebalance_target_trades = _env_decimal(
        "ARBITRAGE_PAPER_REBALANCE_TARGET", str(settings.paper_rebalance_target_trades)
    )
    settings.paper_rebalance_cost_bps = _env_decimal(
        "ARBITRAGE_PAPER_REBALANCE_COST_BPS", str(settings.paper_rebalance_cost_bps)
    )
    settings.paper_min_trade_quote = _env_decimal(
        "ARBITRAGE_PAPER_MIN_TRADE_QUOTE", str(settings.paper_min_trade_quote)
    )
    settings.paper_liquidity_depth = int(
        os.environ.get("ARBITRAGE_PAPER_LIQUIDITY_DEPTH", str(settings.paper_liquidity_depth))
    )
    settings.paper_auto_rebalance = _env_bool(
        "ARBITRAGE_PAPER_AUTO_REBALANCE", settings.paper_auto_rebalance
    )

    return settings


#: Process-wide settings singleton, loaded once at import time.
settings = load_settings()


def get_settings() -> Settings:
    """Return the current (cached) settings."""
    return settings
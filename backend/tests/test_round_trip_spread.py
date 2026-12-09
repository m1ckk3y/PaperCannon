"""Round-trip scoring of spreads (four takers) vs legacy entry-only.

The scoring gate must price the FULL cycle: a two-leg spread trade pays four
taker fees (open both legs, then close both) plus slippage on the way in AND
out. A route that is positive on entry can still lose on the cycle, so
``compute_spread`` scores the round trip by default and the legacy entry-only
number is still reachable via ``round_trip=False``.

Run: ``venv/bin/python -m backend.tests.test_round_trip_spread``
"""

from __future__ import annotations

import decimal
from decimal import Decimal

from backend.app.market.fees import THIN_BOOK_SLIPPAGE, FeeEstimate, compute_spread
from backend.app.schemas import OrderBook, OrderBookLevel, SpreadResult


def _book(exchange: str, best_bid: str, best_ask: str) -> OrderBook:
    """Depth-1 book with a big top level so slippage is ~0 (fees dominate)."""
    return OrderBook(
        exchange=exchange,
        symbol="BTC/USDT",
        bids=[OrderBookLevel(price=Decimal(best_bid), size=Decimal("1000"))],
        asks=[OrderBookLevel(price=Decimal(best_ask), size=Decimal("1000"))],
    )


# Both venues at 0.1% taker fee -> entry fees 0.002, exit fees 0.002.
BUY_FEE = FeeEstimate(Decimal("0"), Decimal("0.001"))
SELL_FEE = FeeEstimate(Decimal("0"), Decimal("0.001"))


def _case(buy_ask: str, sell_bid: str) -> SpreadResult:
    return compute_spread(
        "BTC/USDT",
        _book("a", sell_bid, buy_ask),
        _book("b", sell_bid, buy_ask),
        BUY_FEE,
        SELL_FEE,
        notional=Decimal("1000"),
        depth=2,
    )


def test_full_cycle_doubles_entry_cost():
    """gross 1% with 0.1% takers both sides -> entry net 0.8%, cycle net 0.6%."""
    r = _case("100", "101")  # gross = 1%
    assert r.gross_spread == Decimal("0.01")
    # entry: fees 0.002, slippage ~0 -> net 0.008 -> 80 bps
    assert r.total_fees == Decimal("0.004")
    assert r.round_trip is True
    assert r.net_spread == Decimal("0.006")
    assert r.net_bps == Decimal("60")
    # round_trip_cost = total_fees + slippage = 0.004 (+ ~0 slip)
    assert r.round_trip_cost == r.total_fees + r.slippage


def test_legacy_entry_only_matches_old_number():
    """round_trip=False reproduces exactly the pre-change entry arithmetic."""
    r = compute_spread(
        "BTC/USDT",
        _book("a", "101", "100"),
        _book("b", "101", "100"),
        BUY_FEE,
        SELL_FEE,
        notional=Decimal("1000"),
        depth=2,
        round_trip=False,
    )
    assert r.total_fees == Decimal("0.002")  # two takers only
    assert r.round_trip is False
    assert r.net_spread == Decimal("0.008")  # 1% - 0.2% = 0.8%
    assert r.net_bps == Decimal("80")
    assert r.round_trip_cost == r.total_fees + r.slippage


def test_thin_book_penalty_counts_on_cycle():
    """A sell book that cannot fill the notional (small positive size) forces
    the conservative slippage, which is subtracted on entry AND exit in
    round-trip mode."""
    buy_book = _book("a", "100", "100")  # depth-1 fills 1000 -> slip 0
    sell_book = OrderBook(
        exchange="b",
        symbol="BTC/USDT",
        bids=[OrderBookLevel(price=Decimal("101"), size=Decimal("1"))],
        asks=[OrderBookLevel(price=Decimal("100"), size=Decimal("1000"))],
    )
    r = compute_spread(
        "BTC/USDT", buy_book, sell_book, BUY_FEE, SELL_FEE,
        notional=Decimal("1000"), depth=2, round_trip=True,
    )
    # buy leg fills (slip 0); sell leg cannot (size 1) -> THIN_BOOK_SLIPPAGE.
    assert r.slippage == THIN_BOOK_SLIPPAGE * 2  # entry + exit
    assert r.round_trip_cost == r.total_fees + r.slippage


def test_fit_trade_size_refuses_entry_only_edge():
    """The sizing gate must refuse a size whose entry is positive but whose
    full cycle (four takers) is negative."""
    from backend.app.engine.paper import PaperEngine

    eng = PaperEngine.__new__(PaperEngine)  # skip __init__ side effects
    buy_asks = [(Decimal("100"), Decimal("1000"))]
    sell_bids = [(Decimal("101"), Decimal("1000"))]
    # 0.4% taker both sides: entry edge = 101*(1-.004) - 100*(1+.004) > 0,
    # but the squared (round-trip) edge is negative.
    fee = Decimal("0.004")
    qty_entry = eng._fit_trade_size(
        buy_asks, sell_bids, Decimal("1000"), fee, fee, round_trip=False
    )[0]
    qty_round = eng._fit_trade_size(
        buy_asks, sell_bids, Decimal("1000"), fee, fee, round_trip=True
    )[0]
    assert qty_entry == Decimal("1000")  # entry-only still accepts
    assert qty_round == Decimal("0")     # full cycle must refuse


def test_decay_is_separate_and_clamped():
    """Latency decay subtracts on top of fees+slippage, and never exceeds the
    gross spread (a spread cannot decay past zero useful edge)."""
    base = compute_spread(
        "BTC/USDT",
        _book("a", "101", "100"),
        _book("b", "101", "100"),
        BUY_FEE, SELL_FEE,
        notional=Decimal("1000"), depth=2, round_trip=True,
    )
    # gross 1%, no decay configured -> decay 0
    assert base.decay == Decimal("0")

    # 0.01/sec over 10s = 0.1 decay on a 1% gross spread
    decayed = compute_spread(
        "BTC/USDT",
        _book("a", "101", "100"),
        _book("b", "101", "100"),
        BUY_FEE, SELL_FEE,
        notional=Decimal("1000"), depth=2, round_trip=True,
        decay_per_second=Decimal("0.01"), latency_seconds=Decimal("10"),
    )
    assert decayed.decay == Decimal("0.001")  # 1% * 0.01 * 10
    assert decayed.net_spread == base.net_spread - decimal.Decimal("0.001")

    # Huge decay clamps to the gross spread, not beyond
    huge = compute_spread(
        "BTC/USDT",
        _book("a", "101", "100"),
        _book("b", "101", "100"),
        BUY_FEE, SELL_FEE,
        notional=Decimal("1000"), depth=2, round_trip=True,
        decay_per_second=Decimal("100"), latency_seconds=Decimal("10"),
    )
    assert huge.decay == huge.gross_spread  # clamped at 1%


def test_stale_penalty_scales_with_quote_age():
    """A stale leg de-rates the edge linearly up to the configured max,
    and the OLDER leg is the binding constraint."""
    def run(buy_age: str, sell_age: str):
        return compute_spread(
            "BTC/USDT",
            _book("a", "101", "100"),
            _book("b", "101", "100"),
            BUY_FEE, SELL_FEE,
            notional=Decimal("1000"), depth=2, round_trip=True,
            buy_age_seconds=Decimal(buy_age),
            sell_age_seconds=Decimal(sell_age),
            stale_after_seconds=Decimal("15"),
            stale_max_penalty=Decimal("0.01"),
        )

    fresh = run("0", "0")
    assert fresh.stale_penalty == Decimal("0")

    half = run("7.5", "0")  # older leg at half the threshold
    assert half.stale_penalty == Decimal("0.005")  # 0.5 * 0.01

    over = run("30", "0")  # beyond threshold clamps to max
    assert over.stale_penalty == Decimal("0.01")

    # disabled by default
    off = compute_spread(
        "BTC/USDT", _book("a", "101", "100"), _book("b", "101", "100"),
        BUY_FEE, SELL_FEE, notional=Decimal("1000"), depth=2,
        buy_age_seconds=Decimal("99"), sell_age_seconds=Decimal("99"),
        stale_after_seconds=Decimal("15"),
    )
    assert off.stale_penalty == Decimal("0")


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"ok  {name}")
    print("all round-trip spread tests passed")
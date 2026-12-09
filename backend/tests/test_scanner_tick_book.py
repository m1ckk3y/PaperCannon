"""The tick-based scan book must be price-scale neutral.

Regression guard for a real bug: ``Scanner._orderbook_from_tick`` built its
depth-1 stub with a FIXED ``size=1`` so the thin-book penalty would fire. That
is not scale-free — with a 1000 USDT scan notional, one unit is 1.32 USDT of
liquidity on a 1.32 USDT asset (PEARL) but 46834 USDT on BTC, so
``estimate_slippage`` charged the full 2% ``THIN_BOOK_SLIPPAGE`` on BOTH legs of
every cheap pair (PEARL, DOGE, XRP, SOL) and no such route could ever clear the
threshold again. Slippage measured 400 bps on every cheap pair while the honest
depth-based figure is a few bps.

The stub must therefore absorb exactly one scan-sized order (slippage ~0, which
is the truthful "no depth data" answer) and real depth must be fetched
separately for candidates.

Run: ``venv/bin/python -m backend.tests.test_scanner_tick_book``
"""

from __future__ import annotations

import asyncio
from decimal import Decimal

from backend.app.engine.scanner import Scanner
from backend.app.market.fees import THIN_BOOK_SLIPPAGE, FeeEstimate, estimate_slippage
from backend.app.schemas import Tick

FEES = FeeEstimate(Decimal("0.002"), Decimal("0.002"))

#: (symbol, price) spanning five orders of magnitude of asset price.
CASES = [
    ("BTC/USDT", "46834"),
    ("ETH/USDT", "3000"),
    ("SOL/USDT", "150"),
    ("PEARL/USDT", "1.32"),
    ("DOGE/USDT", "0.0484"),
    ("XRP/USDT", "1.58"),
]


def _tick(symbol: str, price: Decimal, exchange: str = "gate") -> Tick:
    return Tick(
        exchange=exchange,
        symbol=symbol,
        bid=price,
        ask=price * Decimal("1.0002"),
        last=price,
    )


def test_stub_book_prices_no_phantom_slippage():
    """Every price scale must show ~0 slippage on the synth book, not 2%.

    Tolerance is 1 bps: ``notional / price`` divides to 28 significant digits,
    so the walk can leave a ~1e-28 remainder (5e-25 bps) that is noise, not a
    thin-book verdict. The bug this guards against charged 20000 bps.
    """
    sc = Scanner()
    tolerance = Decimal("0.0001")  # 1 bps
    for symbol, price in CASES:
        book = asyncio.run(sc._orderbook_from_tick(_tick(symbol, Decimal(price))))
        buy_slip = estimate_slippage(book, "buy", sc._notional, sc._depth)
        sell_slip = estimate_slippage(book, "sell", sc._notional, sc._depth)
        assert buy_slip <= tolerance, (
            f"{symbol}: synth ask book charged {buy_slip} slippage on a "
            f"{price} asset — the stub size is not scale-free"
        )
        assert sell_slip <= tolerance, (
            f"{symbol}: synth bid book charged {sell_slip} slippage"
        )
        assert buy_slip < THIN_BOOK_SLIPPAGE


def test_stub_book_scales_with_price():
    """Stub size must be notional/price, so top-of-book value ~= one notional."""
    sc = Scanner()
    for symbol, price in CASES:
        p = Decimal(price)
        book = asyncio.run(sc._orderbook_from_tick(_tick(symbol, p)))
        ask_value = book.asks[0].price * book.asks[0].size
        bid_value = book.bids[0].price * book.bids[0].size
        # Within the 2% pad, the stub represents exactly one scan-sized order.
        assert sc._notional <= ask_value <= sc._notional * Decimal("1.05"), (
            f"{symbol}: ask stub worth {ask_value}, expected ~{sc._notional}"
        )
        assert sc._notional <= bid_value <= sc._notional * Decimal("1.05"), (
            f"{symbol}: bid stub worth {bid_value}, expected ~{sc._notional}"
        )


def test_zero_price_tick_does_not_crash():
    """A feed that reports 0 must not raise while building the stub."""
    sc = Scanner()
    book = asyncio.run(
        sc._orderbook_from_tick(_tick("WEIRD/USDT", Decimal("0")))
    )
    assert book.asks[0].size == Decimal("1")
    assert book.bids[0].size == Decimal("1")


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"ok  {name}")
    print("all scanner tick-book tests passed")

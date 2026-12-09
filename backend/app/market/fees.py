"""Net spread calculation between two exchanges.

The arbitrage idea: buy at ``best_ask`` on exchange A and sell at ``best_bid``
on exchange B. The *net* spread must account for

- taker fees on both legs, and
- an estimate of slippage derived from the orderbook depth (so we don't price
  in a level that has almost no size behind it).

All arithmetic is done in ``Decimal``.
"""

from __future__ import annotations

from decimal import Decimal
from typing import NamedTuple

from ..schemas import OrderBook, SpreadResult

#: Slippage penalty (as a fraction) per additional price level we must walk
#: the book to fill a fixed notional. Conservative by default.
SLIPPAGE_PER_LEVEL = Decimal("0.0005")  # 0.05% per level

#: Conservative slippage penalty when a book is too thin to fill the notional.
THIN_BOOK_SLIPPAGE = Decimal("0.02")

#: Maximum net-select penalty (fraction of notional) charged when a book is at
#: (or beyond) the staleness threshold. Scales linearly with the book's age, so
#: a just-fetched book pays ~0 and a book at ``stale_after`` pays the full
#: penalty. 0 disables the term (backward compatible).
DEFAULT_STALE_MAX_PENALTY = Decimal("0")


class FeeEstimate(NamedTuple):
    """Maker/taker fee fractions for one exchange."""

    maker: Decimal
    taker: Decimal


def _top_levels(
    levels: list, side: str, depth: int
) -> list[tuple[Decimal, Decimal]]:
    """Return up to *depth* price/size tuples, best-first, for *side*."""
    return [(lvl.price, lvl.size) for lvl in levels[:depth] if lvl.size > 0]


def estimate_slippage(
    book: OrderBook,
    side: str,
    notional: Decimal,
    depth: int,
) -> Decimal:
    """Estimate slippage as a fraction of *notional* for a market order.

    ``side`` is ``"buy"`` (consume asks) or ``"sell"`` (consume bids).
    Walks the book best-first, fills ``notional`` (in quote terms), computes
    the volume-weighted average price and returns the relative distance from
    the best level. If the book is too thin to fill, a conservative penalty
    is returned instead.
    """
    if side == "buy":
        levels = _top_levels(book.asks, side, depth)
    elif side == "sell":
        levels = _top_levels(book.bids, side, depth)
    else:
        raise ValueError(f"side must be 'buy' or 'sell', got {side!r}")

    if not levels or notional <= 0:
        # Guard BEFORE touching best_ask/best_bid: an empty book raises
        # ValueError from those properties, while the contract here is a
        # conservative penalty, not a crash.
        return THIN_BOOK_SLIPPAGE if not levels else Decimal("0")
    best = book.best_ask if side == "buy" else book.best_bid

    remaining = notional  # quote still to fill
    filled = Decimal("0")  # base units consumed
    for price, size in levels:
        take = min(remaining, price * size)
        if take <= 0:
            break
        remaining -= take
        filled += take / price

    if remaining > 0:
        # Book is too thin for the requested notional: conservative penalty.
        return THIN_BOOK_SLIPPAGE

    vwap = notional / filled
    if best <= 0:
        return Decimal("0")
    # Buy: worse fills are higher than best; sell: lower. Distance is positive.
    return abs(vwap - best) / best


def compute_spread(
    symbol: str,
    buy_book: OrderBook,
    sell_book: OrderBook,
    buy_fee: FeeEstimate,
    sell_fee: FeeEstimate,
    notional: Decimal = Decimal("1000"),
    depth: int = 5,
    round_trip: bool = True,
    decay_per_second: Decimal = Decimal("0"),
    latency_seconds: Decimal = Decimal("0"),
    buy_age_seconds: Decimal = Decimal("0"),
    sell_age_seconds: Decimal = Decimal("0"),
    stale_after_seconds: Decimal = Decimal("0"),
    stale_max_penalty: Decimal = DEFAULT_STALE_MAX_PENALTY,
) -> SpreadResult:
    """Compute the net spread for buying on ``buy_book``'s exchange and
    selling on ``sell_book``'s exchange (both taker).

    Returns a :class:`SpreadResult` with gross/net spreads, net bps and
    slippage. A negative ``net_spread`` means the opportunity is not
    profitable after costs.

    ``round_trip`` (default) scores the **full cycle** rather than the entry
    only: a two-leg spread trade pays *four* taker fees (open both legs, then
    close both) plus slippage on the way in *and* out. Entry-only pricing
    admits routes whose entire edge is eaten by the exit, so the default
    subtracts the closing legs too. Pass ``round_trip=False`` for the legacy
    entry-only number (or for a spot one-shot with no scheduled exit).

    ``decay_per_second`` times ``latency_seconds`` is a **separate** loss: the
    gross spread narrows after the scan, before the order lands, by roughly
    ``decay_per_second * latency`` of its width. This decay is orthogonal to
    order-book slippage (which prices walking depth at the scan instant), so it
    is subtracted as its own term. Both default to 0 (disabled) for backward
    compatibility.

    ``buy_age_seconds`` / ``sell_age_seconds`` are how long ago each leg's
    quote was last observed. A leg older than the other is a leg whose price
    may have moved away, so the net edge is de-rated by a penalty that scales
    with age up to ``stale_max_penalty`` at ``stale_after_seconds``. Pass
    ``stale_max_penalty=0`` (the default) to disable; this mirrors the
    binary ``is_stale`` gate with a continuous cost that surfaces *how* stale.
    """
    buy_price = buy_book.best_ask
    sell_price = sell_book.best_bid

    # A zero/negative top-of-book is a feed error, not a spread: dividing by it
    # raises DivisionByZero (ask=0) and would also rank a bogus route first.
    if buy_price <= 0 or sell_price <= 0:
        raise ValueError("non-positive price in order book")

    # Gross spread as a fraction: sell/buy - 1.
    gross_spread = (sell_price / buy_price) - Decimal(1)

    # Latency decay: the spread's own width is what erodes while the order is
    # in flight. Priced as a fraction of the gross spread, never exceeding it
    # (a spread cannot decay past zero useful edge — clamp at gross).
    decay = (abs(gross_spread) * decay_per_second * latency_seconds).max(
        Decimal("0")
    )
    if decay > abs(gross_spread):
        decay = abs(gross_spread)

    # Quote-age penalty: a fraction of notional, linear in the OLDER leg's age
    # up to ``stale_max_penalty`` at ``stale_after_seconds``. One term for the
    # pair (the stale leg is the binding constraint), clamped to the max.
    stale_penalty = Decimal("0")
    if stale_max_penalty > 0 and stale_after_seconds > 0:
        older = max(buy_age_seconds, sell_age_seconds)
        if older > 0:
            frac = (older / stale_after_seconds).min(Decimal("1"))
            stale_penalty = frac * stale_max_penalty

    # Taker fees on both legs, proportional to each leg's notional.
    buy_fee_frac = buy_fee.taker
    sell_fee_frac = sell_fee.taker
    entry_fees = buy_fee_frac + sell_fee_frac

    # Slippage: depth-based estimate on both legs, at entry.
    buy_slip = estimate_slippage(buy_book, "buy", notional, depth)
    sell_slip = estimate_slippage(sell_book, "sell", notional, depth)
    slip_entry = abs(buy_slip) + abs(sell_slip)

    if round_trip:
        # Closing the position reverses both legs: sell back on the venue we
        # bought, buy back on the venue we sold. Same order size, so the same
        # two taker fees and the same depth-walk apply again. Kept as a
        # separate pair of terms so the composition of `round_trip_cost` is
        # auditable (and so a future maker-exit pricing has one place to go).
        exit_fees = buy_fee_frac + sell_fee_frac
        slip_exit = slip_entry
        total_fees = entry_fees + exit_fees
        slippage = slip_entry + slip_exit
    else:
        total_fees = entry_fees
        slippage = slip_entry

    net_spread = gross_spread - total_fees - slippage - decay - stale_penalty
    net_bps = net_spread * Decimal("10000")  # 1 bps = 0.01% = 1e-4

    return SpreadResult(
        symbol=symbol,
        buy_exchange=buy_book.exchange,
        sell_exchange=sell_book.exchange,
        buy_price=buy_price,
        sell_price=sell_price,
        gross_spread=gross_spread,
        total_fees=total_fees,
        slippage=slippage,
        decay=decay,
        stale_penalty=stale_penalty,
        net_spread=net_spread,
        net_bps=net_bps,
        round_trip_cost=total_fees + slippage + decay + stale_penalty,
        round_trip=round_trip,
    )
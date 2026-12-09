"""Spread computation across exchange pairs and opportunity ranking."""

from __future__ import annotations

import logging
import math
from decimal import Decimal

from ..market.fees import FeeEstimate, compute_spread
from ..schemas import OrderBook, SpreadResult

logger = logging.getLogger(__name__)


def compare_exchanges(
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
    stale_max_penalty: Decimal = Decimal("0"),
) -> SpreadResult:
    """Convenience wrapper around :func:`fees.compute_spread`.

    Kept here so the engine only needs to import this module.
    """
    return compute_spread(
        symbol=symbol,
        buy_book=buy_book,
        sell_book=sell_book,
        buy_fee=buy_fee,
        sell_fee=sell_fee,
        notional=notional,
        depth=depth,
        round_trip=round_trip,
        decay_per_second=decay_per_second,
        latency_seconds=latency_seconds,
        buy_age_seconds=buy_age_seconds,
        sell_age_seconds=sell_age_seconds,
        stale_after_seconds=stale_after_seconds,
        stale_max_penalty=stale_max_penalty,
    )


def rank_opportunities(
    results: list[SpreadResult],
    *,
    min_net_bps: Decimal | None = None,
) -> list[SpreadResult]:
    """Sort opportunities by ``net_bps`` descending, optionally filtered.

    Only opportunities above ``min_net_bps`` (when given) are returned.
    """
    filtered = results
    if min_net_bps is not None:
        filtered = [r for r in results if r.net_bps > min_net_bps]
    return sorted(filtered, key=lambda r: r.net_bps, reverse=True)


def crossing_spreads(
    symbol: str,
    books_by_exchange: dict[str, OrderBook],
    fee_by_exchange: dict[str, FeeEstimate],
    notional: Decimal = Decimal("1000"),
    depth: int = 5,
    round_trip: bool = True,
    decay_per_second: Decimal = Decimal("0"),
    latency_seconds: Decimal = Decimal("0"),
    age_by_exchange: dict[str, Decimal] | None = None,
    stale_after_seconds: Decimal = Decimal("0"),
    stale_max_penalty: Decimal = Decimal("0"),
) -> list[SpreadResult]:
    """Enumerate every ordered pair (buy on A, sell on B) for one symbol.

    ``books_by_exchange`` maps exchange name -> OrderBook.  Pairs where
    A == B are skipped.  Returns a list of :class:`SpreadResult`.

    ``round_trip``, the decay terms, and the stale/age terms are passed
    straight through to :func:`compare_exchanges`.  ``age_by_exchange`` maps
    venue -> seconds since its last quote; a venue absent from the map is
    treated as age 0.
    """
    results: list[SpreadResult] = []
    exchanges = list(books_by_exchange.keys())
    ages = age_by_exchange or {}
    for buy_ex in exchanges:
        for sell_ex in exchanges:
            if buy_ex == sell_ex:
                continue
            buy_book = books_by_exchange[buy_ex]
            sell_book = books_by_exchange[sell_ex]
            try:
                result = compare_exchanges(
                    symbol,
                    buy_book,
                    sell_book,
                    fee_by_exchange[buy_ex],
                    fee_by_exchange[sell_ex],
                    notional=notional,
                    depth=depth,
                    round_trip=round_trip,
                    decay_per_second=decay_per_second,
                    latency_seconds=latency_seconds,
                    buy_age_seconds=ages.get(buy_ex, Decimal("0")),
                    sell_age_seconds=ages.get(sell_ex, Decimal("0")),
                    stale_after_seconds=stale_after_seconds,
                    stale_max_penalty=stale_max_penalty,
                )
            except (ValueError, ZeroDivisionError) as exc:
                logger.debug("skipping pair %s->%s for %s: %s", buy_ex, sell_ex, symbol, exc)
                continue
            results.append(result)
    return results


def bps_to_decimal(bps: float) -> Decimal:
    """Convert basis points to a Decimal fraction."""
    return Decimal(str(bps)) / Decimal("10000")


def decimal_to_bps(frac: Decimal) -> float:
    """Convert a Decimal fraction to basis points (float, for logging)."""
    return float(frac * Decimal("10000"))


def is_nan(x: Decimal) -> bool:
    """Return True if a Decimal is NaN."""
    return x.is_nan() if hasattr(x, "is_nan") else math.isnan(float(x))
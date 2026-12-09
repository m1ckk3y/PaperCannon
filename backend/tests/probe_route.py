"""Read-only: walk every execute() gate for the bybit -> safetrade route.

The user saw a +88 bps DOGE opportunity on this route that never filled.
This reproduces the decision chain against LIVE books and prints which gate
rejects it, so the answer is measured rather than guessed.

No DB writes, no orders, no transfers: it only reads tickers/books and calls
the engine's pure sizing/costing helpers.

Run: ``venv/bin/python -m backend.tests.probe_route``
"""

from __future__ import annotations

import asyncio
from decimal import Decimal

from backend.app.config import get_settings
from backend.app.engine.paper import PaperEngine
from backend.app.market.aggregator import build_connectors


async def main() -> None:
    settings = get_settings()
    eng = PaperEngine()
    conns = build_connectors()

    buy_ex, sell_ex, symbol = "bybit", "safetrade", "DOGE/USDT"
    base, quote = symbol.split("/", 1)

    print(f"=== route {symbol}: {buy_ex} -> {sell_ex} ===")
    print(f"threshold_bps      = {eng.threshold_bps}")
    print(f"notional           = {eng._notional}")
    print(f"buffer / target    = {eng._buffer_trades} / {eng._target_trades}")
    print(f"min_trade_quote    = {eng.min_trade_quote}")
    print(f"liquidity_depth    = {eng._liquidity_depth}")

    # ---- gate 2: cost-aware threshold -------------------------------------
    amortised = eng.estimated_rebalance_cost_bps(buy_ex, sell_ex, symbol)
    required = eng.threshold_bps + amortised
    print("\n--- gate: cost-aware threshold ---")
    fee_buy = eng.withdrawal_fee(buy_ex, base)
    fee_sell = eng.withdrawal_fee(sell_ex, quote)
    print(f"withdrawal fee {buy_ex}/{base} = {fee_buy} {base}")
    print(f"withdrawal fee {sell_ex}/{quote} = {fee_sell} {quote}")
    print(f"amortised rebalance = {amortised} bps")
    print(f"required_bps = {eng.threshold_bps} + {amortised} = {required} bps")
    for probe_bps in ("88.1",):
        ok = Decimal(probe_bps) >= required
        print(f"  an opportunity at {probe_bps} bps -> {'PASSES' if ok else 'REJECTED'}")

    # ---- live books -------------------------------------------------------
    buy_tick = await conns[buy_ex].get_ticker(symbol)
    sell_tick = await conns[sell_ex].get_ticker(symbol)
    print("\n--- live ticks ---")
    print(f"{buy_ex:10} bid={buy_tick.bid} ask={buy_tick.ask}")
    print(f"{sell_ex:10} bid={sell_tick.bid} ask={sell_tick.ask}")
    internal = (sell_tick.ask - sell_tick.bid) / sell_tick.bid * 100
    print(f"{sell_ex} internal spread = {internal:.2f}%")

    # ---- gate 3: liquidity-aware sizing -----------------------------------
    b_book = await conns[buy_ex].get_orderbook(symbol, depth=eng._liquidity_depth)
    s_book = await conns[sell_ex].get_orderbook(symbol, depth=eng._liquidity_depth)
    asks = [(l.price, l.size) for l in b_book.asks if l.size > 0]
    bids = [(l.price, l.size) for l in s_book.bids if l.size > 0]

    buy_cfg = settings.exchange_config(buy_ex)
    sell_cfg = settings.exchange_config(sell_ex)
    target_qty = (eng._notional / buy_tick.ask).quantize(Decimal("0.00000001"))

    print("\n--- gate: liquidity-aware sizing ---")
    print(f"target_qty = {target_qty} {base} (notional {eng._notional})")
    print(f"{buy_ex} asks (top 3): {[(str(p), str(s)) for p, s in asks[:3]]}")
    print(f"{sell_ex} bids (top 3): {[(str(p), str(s)) for p, s in bids[:3]]}")

    fill_qty, b_vwap, s_vwap = eng._fit_trade_size(
        asks, bids, target_qty, buy_cfg.taker_fee, sell_cfg.taker_fee
    )
    print(f"fit -> qty={fill_qty} buy_vwap={b_vwap} sell_vwap={s_vwap}")
    if fill_qty <= 0:
        print("  VERDICT: REJECTED — no profitable fill within the book")
    else:
        fill_quote = fill_qty * b_vwap
        print(f"  fillable quote = {fill_quote.quantize(Decimal('0.01'))} {quote}")
        print(f"  min_trade_quote = {eng.min_trade_quote}")
        if fill_quote < eng.min_trade_quote:
            print("  VERDICT: REJECTED — fillable below min_trade_quote")
        else:
            print("  VERDICT: would fill")

    await conns[buy_ex].close()
    await conns[sell_ex].close()


if __name__ == "__main__":
    asyncio.run(main())

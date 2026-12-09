import type { FeeEstimate, OrderBook, SpreadResult } from './types.ts'

export const THIN_BOOK_SLIPPAGE = 0.02

export function estimateSlippage(
  book: OrderBook,
  side: 'buy' | 'sell',
  notional: number,
  depth: number,
): number {
  const rawLevels = side === 'buy' ? book.asks : book.bids
  const levels = rawLevels.slice(0, depth).filter((l) => l.size > 0 && l.price > 0)

  if (levels.length === 0) {
    return THIN_BOOK_SLIPPAGE
  }
  if (notional <= 0) {
    return 0
  }

  const best = levels[0].price
  let remaining = notional
  let filledBase = 0

  for (const level of levels) {
    const levelQuote = level.price * level.size
    const take = Math.min(remaining, levelQuote)
    if (take <= 0) break
    remaining -= take
    filledBase += take / level.price
    if (remaining <= 1e-9) {
      remaining = 0
      break
    }
  }

  if (remaining > 0 || filledBase <= 0) {
    return THIN_BOOK_SLIPPAGE
  }

  const vwap = notional / filledBase
  if (best <= 0) return 0
  return Math.abs(vwap - best) / best
}

export interface ComputeSpreadParams {
  symbol: string
  buyBook: OrderBook
  sellBook: OrderBook
  buyFee: FeeEstimate
  sellFee: FeeEstimate
  notional?: number
  depth?: number
  roundTrip?: boolean
  decayPerSecond?: number
  latencySeconds?: number
  buyAgeSeconds?: number
  sellAgeSeconds?: number
  staleAfterSeconds?: number
  staleMaxPenalty?: number
}

export function computeSpread(params: ComputeSpreadParams): SpreadResult {
  const {
    symbol,
    buyBook,
    sellBook,
    buyFee,
    sellFee,
    notional = 1000,
    depth = 5,
    roundTrip = true,
    decayPerSecond = 0,
    latencySeconds = 0,
    buyAgeSeconds = 0,
    sellAgeSeconds = 0,
    staleAfterSeconds = 0,
    staleMaxPenalty = 0,
  } = params

  const buyPrice = buyBook.asks[0]?.price ?? 0
  const sellPrice = sellBook.bids[0]?.price ?? 0
  if (buyPrice <= 0 || sellPrice <= 0) {
    throw new Error('non-positive price in order book')
  }

  const grossSpread = sellPrice / buyPrice - 1

  const rawDecay = Math.max(0, Math.abs(grossSpread) * decayPerSecond * latencySeconds)
  const decay = Math.min(rawDecay, Math.abs(grossSpread))

  let stalePenalty = 0
  if (staleMaxPenalty > 0 && staleAfterSeconds > 0) {
    const older = Math.max(buyAgeSeconds, sellAgeSeconds)
    if (older > 0) {
      const frac = Math.min(1, older / staleAfterSeconds)
      stalePenalty = frac * staleMaxPenalty
    }
  }

  const entryFees = buyFee.taker + sellFee.taker
  const buySlip = Math.abs(estimateSlippage(buyBook, 'buy', notional, depth))
  const sellSlip = Math.abs(estimateSlippage(sellBook, 'sell', notional, depth))
  const slipEntry = buySlip + sellSlip

  const totalFees = roundTrip ? entryFees * 2 : entryFees
  const slippage = roundTrip ? slipEntry * 2 : slipEntry

  const netSpread = grossSpread - totalFees - slippage - decay - stalePenalty
  const netBps = netSpread * 10000

  return {
    symbol,
    buy_exchange: buyBook.exchange,
    sell_exchange: sellBook.exchange,
    buy_price: buyPrice,
    sell_price: sellPrice,
    gross_spread: grossSpread,
    total_fees: totalFees,
    slippage,
    decay,
    stale_penalty: stalePenalty,
    net_spread: netSpread,
    net_bps: netBps,
    round_trip_cost: totalFees + slippage + decay + stalePenalty,
    round_trip: roundTrip,
    fillable_quote: null,
    ts: new Date().toISOString(),
  }
}

export function crossingSpreads(
  symbol: string,
  booksByExchange: Record<string, OrderBook>,
  feeByExchange: Record<string, FeeEstimate>,
  opts: {
    notional?: number
    depth?: number
    roundTrip?: boolean
    decayPerSecond?: number
    latencySeconds?: number
    ageByExchange?: Record<string, number>
    staleAfterSeconds?: number
    staleMaxPenalty?: number
  } = {},
): SpreadResult[] {
  const results: SpreadResult[] = []
  const exchanges = Object.keys(booksByExchange)
  const ages = opts.ageByExchange ?? {}

  for (const buyEx of exchanges) {
    for (const sellEx of exchanges) {
      if (buyEx === sellEx) continue
      const buyBook = booksByExchange[buyEx]
      const sellBook = booksByExchange[sellEx]
      const buyFee = feeByExchange[buyEx]
      const sellFee = feeByExchange[sellEx]
      if (!buyBook || !sellBook || !buyFee || !sellFee) continue
      try {
        results.push(
          computeSpread({
            symbol,
            buyBook,
            sellBook,
            buyFee,
            sellFee,
            notional: opts.notional,
            depth: opts.depth,
            roundTrip: opts.roundTrip,
            decayPerSecond: opts.decayPerSecond,
            latencySeconds: opts.latencySeconds,
            buyAgeSeconds: ages[buyEx] ?? 0,
            sellAgeSeconds: ages[sellEx] ?? 0,
            staleAfterSeconds: opts.staleAfterSeconds,
            staleMaxPenalty: opts.staleMaxPenalty,
          }),
        )
      } catch {
        // Skip invalid/empty books
      }
    }
  }
  return results
}

export function rankOpportunities(
  results: SpreadResult[],
  minNetBps?: number,
): SpreadResult[] {
  const filtered =
    minNetBps === undefined
      ? results
      : results.filter((r) => r.net_bps > minNetBps)
  return [...filtered].sort((a, b) => b.net_bps - a.net_bps)
}

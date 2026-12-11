import { PaperEngine } from './paper.ts'
import { crossingSpreads } from './spread.ts'
import type {
  FeeEstimate,
  OrderBook,
  OrderBookLevel,
  RecordedBookSnapshot,
  RecordedFrame,
  ReplayRecording,
  ReplayRunResult,
  RuntimeSettings,
  Tick,
} from './types.ts'

const MAX_RECORDED_FRAMES = 600

export interface ReplayOverrides {
  threshold_bps?: number
  notional_pct?: number | null
  trade_notional?: number
  auto_rebalance?: boolean
  transfer_delay_enabled?: boolean
  transfer_delay_scale?: number
  buffer_trades?: number
  target_trades?: number
  cooldown?: number
  capital?: number
  round_trip_spread?: boolean
  use_orderbook_depth?: boolean
  execution_latency_ms?: number
  simulate_latency_recheck?: boolean
  slippage_stress_bps?: number
}

function buildSyntheticL2(
  bid: number,
  ask: number,
  topNotionalQuote: number,
): RecordedBookSnapshot {
  // 5 realistic depth tiers widening by 4 bps per level so larger trades experience slippage
  const bids: OrderBookLevel[] = []
  const asks: OrderBookLevel[] = []
  const tierMultipliers = [0.65, 0.85, 1.2, 1.8, 2.5]
  for (let lvl = 0; lvl < tierMultipliers.length; lvl++) {
    const stepFrac = lvl * 0.0004
    const bp = Number((bid * (1 - stepFrac)).toFixed(6))
    const ap = Number((ask * (1 + stepFrac)).toFixed(6))
    const tierQuote = topNotionalQuote * tierMultipliers[lvl]
    bids.push({ price: bp, size: Number((tierQuote / bp).toFixed(8)) })
    asks.push({ price: ap, size: Number((tierQuote / ap).toFixed(8)) })
  }
  return { bids, asks }
}

function buildBuiltinRecording(): ReplayRecording {
  const baseTs = Date.UTC(2026, 0, 15, 12, 0, 0)
  const frames: RecordedFrame[] = []
  const venues = ['kraken', 'gate', 'lbank', 'bigone']

  // Deterministic 60-frame volatile session (every 10s = 10 min of market data)
  // with realistic cross-venue dislocations and 5-level L2 order books.
  for (let i = 0; i < 60; i++) {
    const tsMs = baseTs + i * 10_000
    const wave = Math.sin(i * 0.45)
    const spikeA = i % 7 === 2 ? 0.0115 : i % 11 === 5 ? -0.0105 : 0
    const spikeB = i % 9 === 4 ? 0.0135 : i % 13 === 7 ? -0.012 : 0
    const spikeC = i % 6 === 3 ? 0.0155 : i % 8 === 6 ? -0.014 : 0

    const btcMid = 84000 * (1 + 0.002 * wave)
    const ethMid = 3100 * (1 + 0.003 * Math.cos(i * 0.35))
    const solMid = 185 * (1 + 0.005 * Math.sin(i * 0.55))

    const makeVenueQuote = (mid: number, skew: number) => {
      const p = mid * (1 + skew)
      const halfSpread = p * 0.00025
      return {
        bid: Number((p - halfSpread).toFixed(4)),
        ask: Number((p + halfSpread).toFixed(4)),
        last: Number(p.toFixed(4)),
      }
    }

    const btcSkew: Record<string, number> = {
      kraken: 0,
      gate: spikeA,
      lbank: -spikeA * 0.65,
      bigone: 0.0004 * Math.sin(i),
    }
    const ethSkew: Record<string, number> = {
      kraken: -spikeB * 0.5,
      gate: 0.0003 * Math.cos(i),
      lbank: spikeB,
      bigone: -0.0005 * Math.sin(i * 0.7),
    }
    const solSkew: Record<string, number> = {
      kraken: 0.0005 * Math.sin(i * 0.8),
      gate: -spikeC * 0.7,
      lbank: 0.0002 * Math.cos(i),
      bigone: spikeC,
    }

    const ticks: RecordedFrame['ticks'] = {
      'BTC/USDT': {},
      'ETH/USDT': {},
      'SOL/USDT': {},
    }
    const books: NonNullable<RecordedFrame['books']> = {
      'BTC/USDT': {},
      'ETH/USDT': {},
      'SOL/USDT': {},
    }

    for (const v of venues) {
      const depthScale = v === 'kraken' || v === 'gate' ? 520 : 340
      const btcQ = makeVenueQuote(btcMid, btcSkew[v])
      const ethQ = makeVenueQuote(ethMid, ethSkew[v])
      const solQ = makeVenueQuote(solMid, solSkew[v])
      ticks['BTC/USDT'][v] = btcQ
      ticks['ETH/USDT'][v] = ethQ
      ticks['SOL/USDT'][v] = solQ
      books['BTC/USDT'][v] = buildSyntheticL2(btcQ.bid, btcQ.ask, depthScale * 1.15)
      books['ETH/USDT'][v] = buildSyntheticL2(ethQ.bid, ethQ.ask, depthScale)
      books['SOL/USDT'][v] = buildSyntheticL2(solQ.bid, solQ.ask, depthScale * 0.85)
    }
    frames.push({ tsMs, ticks, books })
  }

  return {
    id: 'sample-volatile-session',
    name: 'Sample Volatile Session (60 frames · L2)',
    created_at: new Date(baseTs).toISOString(),
    symbols: ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'],
    frame_count: frames.length,
    builtin: true,
    has_books: true,
    frames,
  }
}

export const BUILTIN_RECORDING: ReplayRecording = buildBuiltinRecording()

export class MarketRecorder {
  private active = false
  private name = ''
  private startedAt: string | null = null
  private frames: RecordedFrame[] = []
  private symbolSet = new Set<string>()
  private readonly maxFrames: number
  private onAutoStop?: (rec: ReplayRecording) => void

  constructor(options?: { maxFrames?: number; onAutoStop?: (rec: ReplayRecording) => void }) {
    this.maxFrames = options?.maxFrames ?? MAX_RECORDED_FRAMES
    this.onAutoStop = options?.onAutoStop
  }

  setOnAutoStop(cb: (rec: ReplayRecording) => void): void {
    this.onAutoStop = cb
  }

  status(): {
    active: boolean
    name: string
    frame_count: number
    started_at: string | null
    max_frames: number
  } {
    return {
      active: this.active,
      name: this.name,
      frame_count: this.frames.length,
      started_at: this.startedAt,
      max_frames: this.maxFrames,
    }
  }

  start(name?: string): void {
    this.active = true
    const cleanName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 64) : ''
    this.name = cleanName || `Session ${new Date().toISOString().slice(11, 19)} UTC`
    this.startedAt = new Date().toISOString()
    this.frames = []
    this.symbolSet.clear()
  }

  /**
   * Append a market frame. When the cap is reached, automatically finalizes the
   * recording and invokes onAutoStop so recorded frames are never silently lost.
   */
  captureFrame(frame: RecordedFrame): ReplayRecording | null {
    if (!this.active) return null
    for (const sym of Object.keys(frame.ticks)) {
      this.symbolSet.add(sym)
    }
    this.frames.push(frame)
    if (this.frames.length >= this.maxFrames) {
      const completed = this.stop()
      if (completed) {
        this.onAutoStop?.(completed)
      }
      return completed
    }
    return null
  }

  stop(): ReplayRecording | null {
    if (!this.active && this.frames.length === 0) return null
    this.active = false
    if (this.frames.length === 0) return null
    const id = `rec-${Date.now().toString(36)}`
    const hasBooks = this.frames.some((f) => Boolean(f.books))
    const rec: ReplayRecording = {
      id,
      name: this.name || id,
      created_at: this.startedAt ?? new Date().toISOString(),
      symbols: [...this.symbolSet],
      frame_count: this.frames.length,
      builtin: false,
      has_books: hasBooks,
      frames: [...this.frames],
    }
    this.frames = []
    this.symbolSet.clear()
    this.startedAt = null
    return rec
  }
}

function synthBook(exchange: string, symbol: string, bid: number, ask: number, notional: number): OrderBook {
  const pad = notional * 1.5
  return {
    exchange,
    symbol,
    bids: [{ price: bid, size: bid > 0 ? pad / bid : 1 }],
    asks: [{ price: ask, size: ask > 0 ? pad / ask : 1 }],
  }
}

function applySlippageStress(book: OrderBook, stressBps: number): OrderBook {
  if (stressBps <= 0) return book
  const frac = stressBps / 10_000
  return {
    exchange: book.exchange,
    symbol: book.symbol,
    bids: book.bids.map((l) => ({ price: l.price * (1 - frac), size: l.size })),
    asks: book.asks.map((l) => ({ price: l.price * (1 + frac), size: l.size })),
  }
}

function frameBookForVenue(
  frame: RecordedFrame,
  sym: string,
  ex: string,
  notional: number,
  useOrderbookDepth: boolean,
  stressBps: number,
): OrderBook | null {
  const q = frame.ticks[sym]?.[ex]
  if (!q || q.bid <= 0 || q.ask <= 0) return null
  const snap = useOrderbookDepth ? frame.books?.[sym]?.[ex] : undefined
  const baseBook: OrderBook =
    snap && snap.bids.length > 0 && snap.asks.length > 0
      ? {
          exchange: ex,
          symbol: sym,
          bids: snap.bids.map((l) => ({ price: l.price, size: l.size })),
          asks: snap.asks.map((l) => ({ price: l.price, size: l.size })),
        }
      : synthBook(ex, sym, q.bid, q.ask, notional)
  return applySlippageStress(baseBook, stressBps)
}

/**
 * Deterministically replay recorded market frames through an isolated PaperEngine
 * using the supplied base settings plus optional strategy, L2 depth, latency, and
 * adverse slippage stress overrides.
 */
export async function runReplayBacktest(
  recording: ReplayRecording,
  baseSettings: RuntimeSettings,
  overrides: ReplayOverrides = {},
  presetName: string | null = null,
): Promise<ReplayRunResult> {
  const simSettings: RuntimeSettings = {
    ...baseSettings,
    exchanges: [...baseSettings.exchanges],
    symbols: [...recording.symbols],
    maker_fees: { ...baseSettings.maker_fees },
    taker_fees: { ...baseSettings.taker_fees },
    paper_enabled: true,
    simulate_latency_recheck: false,
  }

  if (overrides.threshold_bps !== undefined) simSettings.net_bps_threshold = overrides.threshold_bps
  if (overrides.notional_pct !== undefined) simSettings.paper_notional_pct = overrides.notional_pct
  if (overrides.trade_notional !== undefined) {
    simSettings.paper_trade_notional = overrides.trade_notional
    if (overrides.notional_pct === undefined) simSettings.paper_notional_pct = null
  }
  if (overrides.auto_rebalance !== undefined) simSettings.paper_auto_rebalance = overrides.auto_rebalance
  if (overrides.transfer_delay_enabled !== undefined) {
    simSettings.transfer_delay_enabled = overrides.transfer_delay_enabled
  }
  if (overrides.transfer_delay_scale !== undefined) {
    simSettings.transfer_delay_scale = overrides.transfer_delay_scale
  }
  if (overrides.buffer_trades !== undefined) {
    simSettings.paper_rebalance_buffer_trades = overrides.buffer_trades
  }
  if (overrides.target_trades !== undefined) {
    simSettings.paper_rebalance_target_trades = overrides.target_trades
  }
  if (overrides.cooldown !== undefined) simSettings.opportunity_cooldown = overrides.cooldown
  if (overrides.capital !== undefined) {
    simSettings.paper_starting_quote = overrides.capital
    simSettings.paper_base_seed_quote = overrides.capital
  }
  if (overrides.round_trip_spread !== undefined) {
    simSettings.round_trip_spread = overrides.round_trip_spread
  }
  if (overrides.execution_latency_ms !== undefined) {
    simSettings.execution_latency_ms = overrides.execution_latency_ms
  }

  const useOrderbookDepth = overrides.use_orderbook_depth ?? true
  const simulateLatency = Boolean(overrides.simulate_latency_recheck)
  const slippageStressBps = Math.max(0, overrides.slippage_stress_bps ?? 0)

  const engine = new PaperEngine(simSettings)
  const firstTs = recording.frames[0]?.tsMs ?? Date.now()
  engine.reset(firstTs)

  // Discover all exchanges & initial reference prices from the recording
  const exchangeSet = new Set<string>()
  const symbolVenues = new Map<string, Set<string>>()
  const initialRefPrice = new Map<string, number>()
  let hasRecordedBooks = false

  for (const frame of recording.frames) {
    if (frame.books) hasRecordedBooks = true
    for (const [sym, byEx] of Object.entries(frame.ticks)) {
      let vset = symbolVenues.get(sym)
      if (!vset) {
        vset = new Set<string>()
        symbolVenues.set(sym, vset)
      }
      for (const [ex, q] of Object.entries(byEx)) {
        exchangeSet.add(ex)
        vset.add(ex)
        if (!initialRefPrice.has(sym) && q.bid > 0 && q.ask > 0) {
          initialRefPrice.set(sym, (q.bid + q.ask) / 2)
        }
      }
    }
  }

  engine.seed([...exchangeSet])
  for (const [sym, venues] of symbolVenues.entries()) {
    const price = initialRefPrice.get(sym) ?? 0
    engine.registerSymbol(sym, price, [...venues])
  }
  for (const sym of symbolVenues.keys()) {
    engine.seedSymbolBase(sym)
  }

  const notional = engine.notional > 0 ? engine.notional : 1000
  let latencyMissedFills = 0
  let partialFills = 0
  let oneLegRiskEvents = 0

  for (let i = 0; i < recording.frames.length; i++) {
    const frame = recording.frames[i]
    const nextFrame = recording.frames[i + 1]
    engine.settleDueTransfers(frame.tsMs)

    for (const [sym, byEx] of Object.entries(frame.ticks)) {
      const books: Record<string, OrderBook> = {}
      const fees: Record<string, FeeEstimate> = {}
      const ticks: Record<string, Tick> = {}

      for (const [ex, q] of Object.entries(byEx)) {
        if (q.bid <= 0 || q.ask <= 0) continue
        ticks[ex] = {
          exchange: ex,
          symbol: sym,
          bid: q.bid,
          ask: q.ask,
          last: q.last,
          tsMs: frame.tsMs,
        }
        const b = frameBookForVenue(frame, sym, ex, notional, useOrderbookDepth, slippageStressBps)
        if (b) books[ex] = b
        fees[ex] = {
          maker: simSettings.maker_fees[ex] ?? 0.001,
          taker: simSettings.taker_fees[ex] ?? 0.001,
        }
      }

      if (Object.keys(books).length < 2) continue

      const results = crossingSpreads(sym, books, fees, {
        notional,
        depth: simSettings.orderbook_depth,
        roundTrip: simSettings.round_trip_spread,
        decayPerSecond: simSettings.spread_decay_per_second,
        latencySeconds: simSettings.execution_latency_ms / 1000,
      })

      for (const res of results) {
        if (res.net_bps > simSettings.net_bps_threshold) {
          let buyTick = ticks[res.buy_exchange]
          let sellTick = ticks[res.sell_exchange]
          let buyBook = books[res.buy_exchange]
          let sellBook = books[res.sell_exchange]
          if (!buyTick || !sellTick || !buyBook || !sellBook) continue

          // Simulate execution latency & one-leg drift using the next frame's quotes/books
          if (simulateLatency && nextFrame) {
            const nextBuyQ = nextFrame.ticks[sym]?.[res.buy_exchange]
            const nextSellQ = nextFrame.ticks[sym]?.[res.sell_exchange]
            const nextBuyBook = frameBookForVenue(
              nextFrame,
              sym,
              res.buy_exchange,
              notional,
              useOrderbookDepth,
              slippageStressBps,
            )
            const nextSellBook = frameBookForVenue(
              nextFrame,
              sym,
              res.sell_exchange,
              notional,
              useOrderbookDepth,
              slippageStressBps,
            )

            if (!nextBuyQ || !nextSellQ || !nextBuyBook || !nextSellBook) {
              latencyMissedFills += 1
              continue
            }

            const buyMovedAdversely = nextBuyQ.ask > buyTick.ask * 1.0005
            const sellMovedAdversely = nextSellQ.bid < sellTick.bid * 0.9995
            if (buyMovedAdversely !== sellMovedAdversely) {
              oneLegRiskEvents += 1
            }

            buyTick = {
              exchange: res.buy_exchange,
              symbol: sym,
              bid: nextBuyQ.bid,
              ask: nextBuyQ.ask,
              last: nextBuyQ.last,
              tsMs: nextFrame.tsMs,
            }
            sellTick = {
              exchange: res.sell_exchange,
              symbol: sym,
              bid: nextSellQ.bid,
              ask: nextSellQ.ask,
              last: nextSellQ.last,
              tsMs: nextFrame.tsMs,
            }
            buyBook = nextBuyBook
            sellBook = nextSellBook
          }

          const trade = await engine.execute(
            res,
            buyTick,
            sellTick,
            useOrderbookDepth || slippageStressBps > 0 || simulateLatency
              ? { buyBook, sellBook }
              : undefined,
            frame.tsMs,
          )
          if (!trade && simulateLatency) {
            latencyMissedFills += 1
          } else if (trade) {
            const execQuote = trade.amount * trade.buy_price
            if (execQuote < notional * 0.95) {
              partialFills += 1
            }
          }
        }
      }
    }
  }

  // Final settlement pass at end of recording window
  const lastTs = recording.frames[recording.frames.length - 1]?.tsMs ?? firstTs
  engine.settleDueTransfers(lastTs)

  const stats = engine.analytics()
  return {
    recording_id: recording.id,
    recording_name: recording.name,
    preset_name: presetName,
    frames_processed: recording.frames.length,
    trades_count: stats.trade_count,
    win_rate: stats.win_rate,
    gross_pnl: engine.totalPnl(),
    rebalance_cost: engine.rebalanceCostTotal(),
    net_pnl: engine.netPnl(),
    max_drawdown: stats.max_drawdown,
    avg_net_bps: stats.avg_net_bps,
    total_volume_quote: stats.total_volume_quote,
    transfers_count: engine.transfers.length,
    latency_missed_fills: latencyMissedFills,
    partial_fills: partialFills,
    one_leg_risk_events: oneLegRiskEvents,
    used_orderbook_depth: useOrderbookDepth && hasRecordedBooks,
    equity_curve: stats.equity_curve,
    by_symbol: stats.by_symbol,
    by_route: stats.by_route,
  }
}

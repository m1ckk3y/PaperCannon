import { PaperEngine } from './paper.ts'
import { crossingSpreads } from './spread.ts'
import type {
  FeeEstimate,
  OrderBook,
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
}

function buildBuiltinRecording(): ReplayRecording {
  const baseTs = Date.UTC(2026, 0, 15, 12, 0, 0)
  const frames: RecordedFrame[] = []
  const venues = ['kraken', 'gate', 'lbank', 'bigone']

  // Deterministic 60-frame volatile session (every 10s = 10 min of market data)
  // with realistic cross-venue dislocations that trigger trades & rebalances.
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
    for (const v of venues) {
      ticks['BTC/USDT'][v] = makeVenueQuote(btcMid, btcSkew[v])
      ticks['ETH/USDT'][v] = makeVenueQuote(ethMid, ethSkew[v])
      ticks['SOL/USDT'][v] = makeVenueQuote(solMid, solSkew[v])
    }
    frames.push({ tsMs, ticks })
  }

  return {
    id: 'sample-volatile-session',
    name: 'Sample Volatile Session (60 frames)',
    created_at: new Date(baseTs).toISOString(),
    symbols: ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'],
    frame_count: frames.length,
    builtin: true,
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

  status(): { active: boolean; name: string; frame_count: number; started_at: string | null } {
    return {
      active: this.active,
      name: this.name,
      frame_count: this.frames.length,
      started_at: this.startedAt,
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

  captureFrame(frame: RecordedFrame): void {
    if (!this.active) return
    if (this.frames.length >= MAX_RECORDED_FRAMES) {
      this.active = false
      return
    }
    for (const sym of Object.keys(frame.ticks)) {
      this.symbolSet.add(sym)
    }
    this.frames.push(frame)
  }

  stop(): ReplayRecording | null {
    if (!this.active && this.frames.length === 0) return null
    this.active = false
    if (this.frames.length === 0) return null
    const id = `rec-${Date.now().toString(36)}`
    const rec: ReplayRecording = {
      id,
      name: this.name || id,
      created_at: this.startedAt ?? new Date().toISOString(),
      symbols: [...this.symbolSet],
      frame_count: this.frames.length,
      builtin: false,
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

/**
 * Deterministically replay recorded market frames through an isolated PaperEngine
 * using the supplied base settings plus optional strategy overrides.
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

  const engine = new PaperEngine(simSettings)
  const firstTs = recording.frames[0]?.tsMs ?? Date.now()
  engine.reset(firstTs)

  // Discover all exchanges & initial reference prices from the recording
  const exchangeSet = new Set<string>()
  const symbolVenues = new Map<string, Set<string>>()
  const initialRefPrice = new Map<string, number>()

  for (const frame of recording.frames) {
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

  for (const frame of recording.frames) {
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
        books[ex] = synthBook(ex, sym, q.bid, q.ask, notional)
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
          const buyTick = ticks[res.buy_exchange]
          const sellTick = ticks[res.sell_exchange]
          if (buyTick && sellTick) {
            await engine.execute(res, buyTick, sellTick, undefined, frame.tsMs)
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
    equity_curve: stats.equity_curve,
    by_symbol: stats.by_symbol,
    by_route: stats.by_route,
  }
}

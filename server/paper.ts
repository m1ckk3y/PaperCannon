import {
  DEFAULT_PAPER_NETWORKS,
  DEFAULT_WITHDRAWAL_FEES,
  estimateNetworkConfirmSeconds,
  normalizeNetwork,
} from './config.ts'
import { isTransientNetworkError, VenueUnavailableError } from './exchanges.ts'
import { AsyncMutex } from './mutex.ts'
import { parseSymbol } from './symbols.ts'
import type {
  EquityPoint,
  ExchangeConnector,
  NetworkInfo,
  OrderBook,
  PaperAnalytics,
  PaperFilledTrade,
  PendingTransfer,
  RouteAnalytics,
  RuntimeSettings,
  SpreadResult,
  SymbolAnalytics,
  Tick,
  TransferRecord,
  TransferResult,
  TransferRoutePreview,
} from './types.ts'

const MAX_TRADES = 200
const MAX_EQUITY_POINTS = 400
const MAX_REBALANCE_STEPS = 32
const MAX_SEED_FACTOR = 10
const MAX_PRICE_SPREAD = 3
const MAX_LAST_FIRED_ENTRIES = 256
const WARN_THROTTLE_MS = 60_000
const MAX_SIMULATED_LATENCY_MS = 2_000

function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** decimals
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor
  return Object.is(rounded, -0) ? 0 : rounded
}

function roundMoney(value: number): number {
  return roundTo(value, 8)
}

function roundAsset(value: number): number {
  return roundTo(value, 10)
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface TransferRoute {
  network: string | null
  fee: number
  min: number
}

interface InternalSymbolStat {
  trades: number
  wins: number
  gross_pnl: number
  volume_quote: number
  net_bps_sum: number
}

interface InternalRouteStat {
  trades: number
  wins: number
  gross_pnl: number
  net_bps_sum: number
}

export interface PaperSnapshot {
  exchanges: string[]
  balances: Record<string, Record<string, number>>
  refPrices: Record<string, number>
  listedVenues: Record<string, string[]>
  disabledSymbols: string[]
  disabledExchanges: string[]
  withdrawalFeesPaid: Record<string, number>
  feesPaidBreakdown: Record<string, number>
  feesPaidQuote: Record<string, number>
  unvaluedFeeUnits: Record<string, number>
  trades: PaperFilledTrade[]
  transfers: TransferRecord[]
  pendingTransfers: PendingTransfer[]
  nextTransferId: number
  cumulativeGrossPnl: number
  cumulativeTradeCount: number
  winCount: number
  totalNetBpsSum: number
  totalVolumeQuote: number
  peakNetPnl: number
  maxDrawdown: number
  latencyMissedFills: number
  equityCurve: EquityPoint[]
  symbolStats: Record<string, InternalSymbolStat>
  routeStats: Record<string, InternalRouteStat>
}

export function medianNumber(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2
}

export function filterOutlierPrices(mids: number[]): number {
  const positive = mids.filter((m) => Number.isFinite(m) && m > 0)
  if (positive.length === 0) return 0
  const med = medianNumber(positive)
  if (med <= 0) return 0
  const trusted = positive.filter(
    (m) => med / m <= MAX_PRICE_SPREAD && m / med <= MAX_PRICE_SPREAD,
  )
  return trusted[0] ?? med
}

export class PaperEngine {
  enabled: boolean
  notional: number
  notionalAbs: number
  capital: number
  notionalPct: number | null
  baseSeedQuote: number
  cooldown: number
  minFraction: number
  autoRebalance: boolean
  bufferTrades: number
  targetTrades: number
  rebalanceCostBps: number
  feeCeilingEnabled: boolean
  maxFeeToMargin: number
  minTradeQuote: number
  liquidityDepth: number
  thresholdBps: number
  stopPnlLoss: number | null
  transferDelayEnabled: boolean
  transferDelayScale: number
  simulateLatencyRecheck: boolean

  withdrawalFees: Record<string, Record<string, number>>
  private networks: Record<string, Record<string, Record<string, NetworkInfo>>>
  private exchanges: string[] = []
  private refPrices = new Map<string, number>()
  private connectors: Record<string, ExchangeConnector> = {}
  private balancesMap = new Map<string, number>()
  private listedVenues = new Map<string, Set<string>>()
  private lastFired = new Map<string, number>()
  private recentFillQuote: number[] = []
  private mutex = new AsyncMutex()
  private nextTransferId = 1
  private thresholdRangeCache: [number, number] | null = null
  private lastWarnMs = new Map<string, number>()

  // Cumulative analytics state (accurate even after trades[] rolls over MAX_TRADES)
  private cumulativeGrossPnl = 0
  private cumulativeTradeCount = 0
  private winCount = 0
  private totalNetBpsSum = 0
  private totalVolumeQuote = 0
  private peakNetPnl = 0
  private maxDrawdown = 0
  private latencyMissedFills = 0
  private equityCurve: EquityPoint[] = []
  private symbolStats = new Map<string, InternalSymbolStat>()
  private routeStats = new Map<string, InternalRouteStat>()

  // Pending on-chain transfers & unpriced withdrawal fees waiting for USDT price
  pendingTransfers: PendingTransfer[] = []
  private unvaluedFeeUnits = new Map<string, number>()

  disabledSymbols = new Set<string>()
  disabledExchanges = new Set<string>()
  withdrawalFeesPaid = new Map<string, number>()
  feesPaidBreakdown = new Map<string, number>()
  feesPaidQuote = new Map<string, number>()
  trades: PaperFilledTrade[] = []
  transfers: TransferRecord[] = []
  private eventHooks: {
    onTrade?: (trade: PaperFilledTrade) => void
    onTransfer?: (transfer: TransferRecord) => void
  } = {}

  constructor(private settings: RuntimeSettings) {
    this.enabled = settings.paper_enabled
    this.notionalAbs = settings.paper_trade_notional
    this.capital = settings.paper_starting_quote
    this.notionalPct = settings.paper_notional_pct
    this.notional = this.resolveNotionalValue()
    this.baseSeedQuote = settings.paper_base_seed_quote
    this.cooldown = settings.opportunity_cooldown
    this.minFraction = settings.paper_rebalance_min_fraction
    this.autoRebalance = settings.paper_auto_rebalance
    this.bufferTrades = settings.paper_rebalance_buffer_trades
    this.targetTrades = settings.paper_rebalance_target_trades
    this.rebalanceCostBps = settings.paper_rebalance_cost_bps
    this.feeCeilingEnabled = settings.paper_fee_ceiling_enabled
    this.maxFeeToMargin = settings.paper_max_fee_to_margin_ratio
    this.minTradeQuote = settings.paper_min_trade_quote
    this.liquidityDepth = settings.paper_liquidity_depth
    this.thresholdBps = settings.net_bps_threshold
    this.stopPnlLoss = settings.paper_stop_pnl_loss
    this.transferDelayEnabled = settings.transfer_delay_enabled
    this.transferDelayScale = settings.transfer_delay_scale
    this.simulateLatencyRecheck = settings.simulate_latency_recheck

    this.withdrawalFees = {}
    for (const [ex, assets] of Object.entries(DEFAULT_WITHDRAWAL_FEES)) {
      this.withdrawalFees[ex] = { ...assets }
    }

    this.networks = {}
    for (const [ex, assets] of Object.entries(DEFAULT_PAPER_NETWORKS)) {
      this.networks[ex] = {}
      for (const [asset, nets] of Object.entries(assets)) {
        this.networks[ex][asset.toUpperCase()] = {}
        for (const [net, info] of Object.entries(nets)) {
          this.networks[ex][asset.toUpperCase()][normalizeNetwork(net)] = { ...info }
        }
      }
    }

    this.recordEquityPoint(Date.now())
  }

  private warnThrottled(key: string, message: string): void {
    const now = Date.now()
    const prev = this.lastWarnMs.get(key) ?? 0
    if (now - prev >= WARN_THROTTLE_MS) {
      this.lastWarnMs.set(key, now)
      if (this.lastWarnMs.size > 128) {
        const oldestKey = this.lastWarnMs.keys().next().value
        if (oldestKey !== undefined) this.lastWarnMs.delete(oldestKey)
      }
      console.warn(`[PaperEngine] ${message}`)
    }
  }

  runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.mutex.runExclusive(fn)
  }

  invalidateThresholdCache(): void {
    this.thresholdRangeCache = null
  }

  attachConnectors(connectors: Record<string, ExchangeConnector>): void {
    this.connectors = { ...connectors }
  }

  setEventHooks(hooks: {
    onTrade?: (trade: PaperFilledTrade) => void
    onTransfer?: (transfer: TransferRecord) => void
  }): void {
    this.eventHooks = { ...this.eventHooks, ...hooks }
  }

  /** Returns false when an exchange is disabled or currently blocked/in cooldown. */
  isVenueRebalanceEligible(exchange: string): boolean {
    const key = exchange.toLowerCase()
    if (!this.isExchangeEnabled(key)) return false
    const status = this.connectors[key]?.getHealth?.().status
    return status !== 'blocked' && status !== 'cooldown'
  }

  resolveNotional(): number {
    this.notional = this.resolveNotionalValue()
    this.invalidateThresholdCache()
    return this.notional
  }

  private resolveNotionalValue(): number {
    if (this.notionalPct && this.notionalPct > 0 && this.capital > 0) {
      return Math.round(this.notionalPct * this.capital * 100) / 100
    }
    return this.notionalAbs
  }

  isSymbolEnabled(symbol: string): boolean {
    return !this.disabledSymbols.has(symbol.toUpperCase())
  }

  isExchangeEnabled(exchange: string): boolean {
    return !this.disabledExchanges.has(exchange.toLowerCase())
  }

  setSymbolEnabled(symbol: string, enabled: boolean): void {
    const key = symbol.toUpperCase()
    if (enabled) this.disabledSymbols.delete(key)
    else this.disabledSymbols.add(key)
    this.invalidateThresholdCache()
  }

  setExchangeEnabled(exchange: string, enabled: boolean): void {
    const key = exchange.toLowerCase()
    if (enabled) this.disabledExchanges.delete(key)
    else this.disabledExchanges.add(key)
    this.invalidateThresholdCache()
  }

  private balKey(exchange: string, asset: string): string {
    return `${exchange.toLowerCase()}:${asset.toUpperCase()}`
  }

  getBalance(exchange: string, asset: string): number {
    return this.balancesMap.get(this.balKey(exchange, asset)) ?? 0
  }

  setBalance(exchange: string, asset: string, amount: number): void {
    const safe = Number.isFinite(amount) ? Math.max(0, roundAsset(amount)) : 0
    this.balancesMap.set(this.balKey(exchange, asset), safe)
  }

  balances(): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {}
    for (const [key, amount] of this.balancesMap.entries()) {
      const [ex, asset] = key.split(':')
      if (!out[ex]) out[ex] = {}
      out[ex][asset] = amount
    }
    return out
  }

  private incomingInFlight(exchange: string, asset: string): number {
    const ex = exchange.toLowerCase()
    const a = asset.toUpperCase()
    let sum = 0
    for (const p of this.pendingTransfers) {
      if (p.to_exchange === ex && p.asset === a) {
        sum += p.amount
      }
    }
    return roundAsset(sum)
  }

  settleDueTransfers(nowMs = Date.now()): number {
    if (this.pendingTransfers.length === 0) return 0
    let settled = 0
    const remaining: PendingTransfer[] = []
    for (const p of this.pendingTransfers) {
      if (p.arriveAtMs <= nowMs) {
        this.setBalance(p.to_exchange, p.asset, this.getBalance(p.to_exchange, p.asset) + p.amount)
        const rec = this.transfers.find((t) => t.id === p.id)
        if (rec) {
          rec.status = 'settled'
          rec.eta_ts = null
        }
        settled += 1
      } else {
        remaining.push(p)
      }
    }
    if (settled > 0) {
      this.pendingTransfers = remaining
    }
    return settled
  }

  inFlightBalances(nowMs = Date.now()): Record<string, Record<string, number>> {
    this.settleDueTransfers(nowMs)
    const out: Record<string, Record<string, number>> = {}
    for (const p of this.pendingTransfers) {
      if (!out[p.to_exchange]) out[p.to_exchange] = {}
      out[p.to_exchange][p.asset] = roundAsset((out[p.to_exchange][p.asset] ?? 0) + p.amount)
    }
    return out
  }

  private recordEquityPoint(nowMs: number): void {
    const gross = this.totalPnl()
    const net = this.netPnl()
    if (net > this.peakNetPnl) {
      this.peakNetPnl = net
    }
    const drawdown = roundMoney(Math.max(0, this.peakNetPnl - net))
    if (drawdown > this.maxDrawdown) {
      this.maxDrawdown = drawdown
    }
    this.equityCurve.push({
      ts: new Date(nowMs).toISOString(),
      gross_pnl: gross,
      net_pnl: net,
      drawdown,
    })
    if (this.equityCurve.length > MAX_EQUITY_POINTS) {
      this.equityCurve.shift()
    }
  }

  revalueUnpricedFees(nowMs = Date.now()): number {
    if (this.unvaluedFeeUnits.size === 0) return 0
    let revalued = 0
    for (const [bdKey, units] of this.unvaluedFeeUnits) {
      const [, asset] = bdKey.split(':')
      const price = this.usdtPrice(asset)
      if (price > 0 && units > 0) {
        const feeUsdt = roundMoney(units * price)
        this.feesPaidQuote.set(bdKey, roundMoney((this.feesPaidQuote.get(bdKey) ?? 0) + feeUsdt))
        this.unvaluedFeeUnits.delete(bdKey)
        revalued += 1
      }
    }
    if (revalued > 0) {
      this.recordEquityPoint(nowMs)
    }
    return revalued
  }

  reset(nowMs = Date.now()): void {
    this.balancesMap.clear()
    this.trades = []
    this.transfers = []
    this.pendingTransfers = []
    this.unvaluedFeeUnits.clear()
    this.cumulativeGrossPnl = 0
    this.cumulativeTradeCount = 0
    this.winCount = 0
    this.totalNetBpsSum = 0
    this.totalVolumeQuote = 0
    this.peakNetPnl = 0
    this.maxDrawdown = 0
    this.latencyMissedFills = 0
    this.equityCurve = []
    this.symbolStats.clear()
    this.routeStats.clear()
    this.withdrawalFeesPaid.clear()
    this.feesPaidBreakdown.clear()
    this.feesPaidQuote.clear()
    this.lastFired.clear()
    this.recentFillQuote = []
    this.refPrices.clear()
    this.listedVenues.clear()
    this.invalidateThresholdCache()
    this.recordEquityPoint(nowMs)
  }

  seed(exchanges: string[]): void {
    this.exchanges = exchanges.filter((ex) => this.isExchangeEnabled(ex))
    for (const ex of this.exchanges) {
      this.setBalance(ex, 'USDT', this.capital)
    }
    this.invalidateThresholdCache()
  }

  registerSymbol(symbol: string, refPrice: number, venues: string[]): void {
    const canon = parseSymbol(symbol).canonical
    if (refPrice > 0 && Number.isFinite(refPrice)) {
      this.refPrices.set(canon, refPrice)
    }
    const enabledVenues = venues.filter((v) => this.isExchangeEnabled(v))
    this.listedVenues.set(canon, new Set(enabledVenues))
    this.revalueUnpricedFees()
    this.invalidateThresholdCache()
  }

  hasListedVenue(symbol: string, exchange: string): boolean {
    const canon = parseSymbol(symbol).canonical
    const set = this.listedVenues.get(canon)
    return set ? set.has(exchange.toLowerCase()) : false
  }

  addListedVenue(symbol: string, exchange: string, midPrice: number): void {
    const ex = exchange.toLowerCase()
    if (!this.isExchangeEnabled(ex)) return
    const { base, quote, canonical } = parseSymbol(symbol)
    if (!this.isSymbolEnabled(canonical)) return

    let venues = this.listedVenues.get(canonical)
    if (!venues) {
      venues = new Set<string>()
      this.listedVenues.set(canonical, venues)
    }
    if (venues.has(ex)) return

    venues.add(ex)
    if (!this.refPrices.has(canonical) && midPrice > 0 && Number.isFinite(midPrice)) {
      this.refPrices.set(canonical, midPrice)
    }
    if (!this.exchanges.includes(ex)) {
      this.exchanges.push(ex)
      if (this.getBalance(ex, 'USDT') === 0) {
        this.setBalance(ex, 'USDT', this.capital)
      }
    }

    const basePrice = this.usdtPrice(base)
    if (basePrice > 0 && this.getBalance(ex, base) === 0) {
      const amount = this.baseSeedQuote / basePrice
      if (Number.isFinite(amount) && amount > 0 && amount * basePrice <= this.baseSeedQuote * MAX_SEED_FACTOR) {
        this.setBalance(ex, base, amount)
      }
    }
    if (quote !== 'USDT' && this.getBalance(ex, quote) === 0) {
      const quotePrice = this.usdtPrice(quote)
      if (quotePrice > 0) {
        this.setBalance(ex, quote, this.capital / quotePrice)
      }
    }

    this.revalueUnpricedFees()
    this.invalidateThresholdCache()
  }

  removeSymbolState(symbol: string): void {
    const canon = parseSymbol(symbol).canonical
    this.listedVenues.delete(canon)
    this.refPrices.delete(canon)
    const suffix = `:${canon}`
    for (const key of this.lastFired.keys()) {
      if (key.endsWith(suffix)) {
        this.lastFired.delete(key)
      }
    }
    this.invalidateThresholdCache()
  }

  usdtPrice(asset: string): number {
    const upper = asset.toUpperCase()
    if (upper === 'USDT' || upper === 'USDC' || upper === 'USD') return 1
    const direct = this.refPrices.get(`${upper}/USDT`)
    if (direct && direct > 0) return direct
    // Cross-pair fallback: e.g. DOGE/BTC * BTC/USDT
    for (const quote of ['BTC', 'ETH']) {
      const cross = this.refPrices.get(`${upper}/${quote}`)
      const qUsdt = this.refPrices.get(`${quote}/USDT`)
      if (cross && cross > 0 && qUsdt && qUsdt > 0) {
        return cross * qUsdt
      }
    }
    return 0
  }

  seedSymbolBase(symbol: string): void {
    const { base, quote, canonical } = parseSymbol(symbol)
    if (!this.isSymbolEnabled(canonical)) return
    const venues = this.listedVenues.get(canonical)
    if (!venues || venues.size === 0) return
    const priceInUsdt = this.usdtPrice(base)
    if (priceInUsdt <= 0) return

    const amount = this.baseSeedQuote / priceInUsdt
    if (!Number.isFinite(amount) || amount <= 0) return
    if (amount * priceInUsdt > this.baseSeedQuote * MAX_SEED_FACTOR) return

    for (const ex of venues) {
      if (!this.isExchangeEnabled(ex)) continue
      if (this.getBalance(ex, base) === 0) {
        this.setBalance(ex, base, amount)
      }
      if (quote !== 'USDT' && this.getBalance(ex, quote) === 0) {
        const quotePrice = this.usdtPrice(quote)
        if (quotePrice > 0) {
          this.setBalance(ex, quote, this.capital / quotePrice)
        }
      }
    }
    this.revalueUnpricedFees()
  }

  findTransferRoute(
    asset: string,
    fromExchange: string,
    toExchange: string,
  ): TransferRoute | null {
    const assetU = asset.toUpperCase()
    const fromEx = fromExchange.toLowerCase()
    const toEx = toExchange.toLowerCase()
    if (fromEx === toEx) return null

    const fromNets = this.networks[fromEx]?.[assetU]
    const toNets = this.networks[toEx]?.[assetU]

    if (fromNets || toNets) {
      if (!fromNets || !toNets) return null
      const candidates: TransferRoute[] = []
      const fallbackFee = this.withdrawalFees[fromEx]?.[assetU]
      for (const [net, srcInfo] of Object.entries(fromNets)) {
        if (!srcInfo.wd) continue
        const dstInfo = toNets[net]
        if (!dstInfo || !dstInfo.dep) continue
        const fee = srcInfo.fee ?? fallbackFee
        if (fee === undefined || fee === null || !Number.isFinite(fee)) continue
        candidates.push({
          network: net,
          fee,
          min: srcInfo.min ?? 0,
        })
      }
      if (candidates.length === 0) return null
      candidates.sort((a, b) => a.fee - b.fee)
      return candidates[0]
    }

    // Fallback when asset has no per-network table
    const flatFee = this.withdrawalFees[fromEx]?.[assetU]
    if (flatFee !== undefined && Number.isFinite(flatFee)) {
      return { network: null, fee: flatFee, min: 0 }
    }
    return null
  }

  totalPnl(): number {
    if (this.cumulativeTradeCount === 0 && this.trades.length > 0) {
      return roundMoney(this.trades.reduce((sum, t) => sum + t.pnl, 0))
    }
    return roundMoney(this.cumulativeGrossPnl)
  }

  rebalanceCostTotal(): number {
    let total = 0
    for (const v of this.feesPaidQuote.values()) {
      total += v
    }
    return roundMoney(total)
  }

  netPnl(): number {
    return roundMoney(this.totalPnl() - this.rebalanceCostTotal())
  }

  analytics(): PaperAnalytics {
    const count = this.cumulativeTradeCount > 0 ? this.cumulativeTradeCount : this.trades.length
    const wins =
      this.cumulativeTradeCount > 0
        ? this.winCount
        : this.trades.filter((t) => t.pnl > 0).length
    const avgBps =
      count > 0
        ? roundMoney(
            (this.cumulativeTradeCount > 0
              ? this.totalNetBpsSum
              : this.trades.reduce((s, t) => s + t.net_bps, 0)) / count,
          )
        : 0

    const bySymbol: SymbolAnalytics[] = [...this.symbolStats.entries()]
      .map(([symbol, st]) => ({
        symbol,
        trades: st.trades,
        wins: st.wins,
        gross_pnl: roundMoney(st.gross_pnl),
        volume_quote: roundMoney(st.volume_quote),
        avg_net_bps: st.trades > 0 ? roundMoney(st.net_bps_sum / st.trades) : 0,
      }))
      .sort((a, b) => b.gross_pnl - a.gross_pnl)

    const byRoute: RouteAnalytics[] = [...this.routeStats.entries()]
      .map(([route, st]) => ({
        route,
        trades: st.trades,
        wins: st.wins,
        gross_pnl: roundMoney(st.gross_pnl),
        avg_net_bps: st.trades > 0 ? roundMoney(st.net_bps_sum / st.trades) : 0,
      }))
      .sort((a, b) => b.gross_pnl - a.gross_pnl)

    return {
      trade_count: count,
      win_count: wins,
      win_rate: count > 0 ? roundTo((wins / count) * 100, 2) : 0,
      avg_net_bps: avgBps,
      total_volume_quote: roundMoney(this.totalVolumeQuote),
      max_drawdown: roundMoney(this.maxDrawdown),
      latency_missed_fills: this.latencyMissedFills,
      in_flight_count: this.pendingTransfers.length,
      equity_curve: [...this.equityCurve],
      by_symbol: bySymbol,
      by_route: byRoute,
    }
  }

  stopReason(): string | null {
    const net = this.netPnl()
    if (this.stopPnlLoss !== null && this.stopPnlLoss > 0 && net <= -this.stopPnlLoss) {
      return `net PnL ${net.toFixed(2)} hit stop-loss -${this.stopPnlLoss}`
    }
    return null
  }

  routeRebalanceBps(symbol: string, buyEx: string, sellEx: string): number {
    const { base, quote } = parseSymbol(symbol)
    const bandTrades = Math.max(1, this.targetTrades - this.bufferTrades)
    const denomQuote = bandTrades * Math.max(1, this.notional)

    const quoteRoute = this.findTransferRoute(quote, sellEx, buyEx)
    const baseRoute = this.findTransferRoute(base, buyEx, sellEx)

    if (!quoteRoute && !baseRoute) return this.rebalanceCostBps

    let totalFeeUsdt = 0
    if (quoteRoute) {
      totalFeeUsdt += quoteRoute.fee * (this.usdtPrice(quote) || 1)
    }
    if (baseRoute) {
      totalFeeUsdt += baseRoute.fee * this.usdtPrice(base)
    }
    if (totalFeeUsdt <= 0) return 0
    return (totalFeeUsdt / denomQuote) * 10000
  }

  effectiveThresholdRange(): [number, number] {
    if (this.thresholdRangeCache) {
      return this.thresholdRangeCache
    }
    const enabled = this.exchanges.filter((e) => this.isExchangeEnabled(e))
    if (enabled.length < 2) {
      const range: [number, number] = [this.rebalanceCostBps, this.rebalanceCostBps]
      this.thresholdRangeCache = range
      return range
    }
    const costs: number[] = []
    for (const sym of this.listedVenues.keys()) {
      if (!this.isSymbolEnabled(sym)) continue
      const venues = [...(this.listedVenues.get(sym) ?? [])].filter((v) =>
        this.isExchangeEnabled(v),
      )
      for (const a of venues) {
        for (const b of venues) {
          if (a === b) continue
          costs.push(this.routeRebalanceBps(sym, a, b))
        }
      }
    }
    const range: [number, number] =
      costs.length === 0
        ? [this.rebalanceCostBps, this.rebalanceCostBps]
        : [Math.min(...costs), Math.max(...costs)]
    this.thresholdRangeCache = range
    return range
  }

  routeFeeCeilingBlock(symbol: string, buyEx: string, sellEx: string): string | null {
    if (!this.feeCeilingEnabled) return null
    const stats = this.symbolStats.get(symbol)
    let avgPnl: number
    if (stats && stats.trades > 0) {
      avgPnl = stats.gross_pnl / stats.trades
    } else {
      const symTrades = this.trades.filter((t) => t.symbol === symbol)
      if (symTrades.length === 0) return null
      avgPnl = symTrades.reduce((sum, t) => sum + t.pnl, 0) / symTrades.length
    }

    const { base, quote } = parseSymbol(symbol)
    const band = Math.max(1, this.targetTrades - this.bufferTrades)
    if (avgPnl <= 0) {
      return `avg trade PnL for ${symbol} (${avgPnl.toFixed(4)}) <= 0`
    }

    const quoteRoute = this.findTransferRoute(quote, sellEx, buyEx)
    const baseRoute = this.findTransferRoute(base, buyEx, sellEx)
    const refillFeeUsdt =
      (quoteRoute ? quoteRoute.fee * (this.usdtPrice(quote) || 1) : 0) +
      (baseRoute ? baseRoute.fee * this.usdtPrice(base) : 0)

    const limit = this.maxFeeToMargin * band * avgPnl
    if (refillFeeUsdt > limit) {
      return `refill fee ${refillFeeUsdt.toFixed(2)} exceeds ${this.maxFeeToMargin}x band margin ${limit.toFixed(2)}`
    }
    return null
  }

  private sizeFromBooks(
    buyBook: OrderBook | null,
    sellBook: OrderBook | null,
    buyFeeTaker: number,
    sellFeeTaker: number,
    targetQuote: number,
  ): { baseAmount: number; avgBuy: number; avgSell: number; fillableQuote: number } | null {
    if (!buyBook || !sellBook || buyBook.asks.length === 0 || sellBook.bids.length === 0) {
      return null
    }
    let bi = 0
    let si = 0
    let bRem = buyBook.asks[0].size
    let sRem = sellBook.bids[0].size
    let totalBase = 0
    let totalBuyQuote = 0
    let totalSellQuote = 0
    const feeMult = this.settings.round_trip_spread ? 2 : 1
    const feeFactor = 1 + feeMult * (buyFeeTaker + sellFeeTaker)

    while (bi < buyBook.asks.length && si < sellBook.bids.length && totalBuyQuote < targetQuote) {
      const ask = buyBook.asks[bi].price
      const bid = sellBook.bids[si].price
      if (ask <= 0 || bid <= ask * feeFactor) break

      const maxBaseForTarget = (targetQuote - totalBuyQuote) / ask
      const take = Math.min(bRem, sRem, maxBaseForTarget)
      if (take <= 0) break

      totalBase += take
      totalBuyQuote += take * ask
      totalSellQuote += take * bid
      bRem -= take
      sRem -= take

      if (bRem <= 1e-12) {
        bi++
        bRem = bi < buyBook.asks.length ? buyBook.asks[bi].size : 0
      }
      if (sRem <= 1e-12) {
        si++
        sRem = si < sellBook.bids.length ? sellBook.bids[si].size : 0
      }
    }

    if (totalBase <= 0) {
      return { baseAmount: 0, avgBuy: 0, avgSell: 0, fillableQuote: 0 }
    }
    return {
      baseAmount: totalBase,
      avgBuy: totalBuyQuote / totalBase,
      avgSell: totalSellQuote / totalBase,
      fillableQuote: totalBuyQuote,
    }
  }

  private pruneLastFired(nowMs: number): void {
    if (this.lastFired.size <= MAX_LAST_FIRED_ENTRIES) return
    const cutoff = nowMs - Math.max(this.cooldown * 1000, 60_000)
    for (const [k, ts] of this.lastFired.entries()) {
      if (ts < cutoff) this.lastFired.delete(k)
    }
  }

  async execute(
    spread: SpreadResult,
    buyTick: Tick,
    sellTick: Tick,
    preloadedBooks?: { buyBook?: OrderBook; sellBook?: OrderBook },
    nowMsOverride?: number,
  ): Promise<PaperFilledTrade | null> {
    // Fast pre-flight checks outside the mutex to avoid unnecessary network I/O
    if (!this.enabled) return null
    if (this.stopReason() !== null) return null
    if (!this.isSymbolEnabled(spread.symbol)) return null
    if (
      !this.isExchangeEnabled(spread.buy_exchange) ||
      !this.isExchangeEnabled(spread.sell_exchange)
    ) {
      return null
    }

    const routeKey = `${spread.buy_exchange}:${spread.sell_exchange}:${spread.symbol}`
    const preNowMs = nowMsOverride ?? Date.now()
    if (preNowMs - (this.lastFired.get(routeKey) ?? 0) < this.cooldown * 1000) {
      return null
    }

    // Fetch missing real order books OUTSIDE the mutex so remote I/O never stalls
    // concurrent transfers, rebalances, or settings updates.
    let buyBook: OrderBook | null = preloadedBooks?.buyBook ?? null
    let sellBook: OrderBook | null = preloadedBooks?.sellBook ?? null
    const buyConn = this.connectors[spread.buy_exchange]
    const sellConn = this.connectors[spread.sell_exchange]
    const liquidityDepth = this.liquidityDepth

    const doLatencyRecheck =
      this.simulateLatencyRecheck &&
      this.settings.execution_latency_ms > 0 &&
      Boolean(buyConn || sellConn)

    if (doLatencyRecheck) {
      const waitMs = Math.min(MAX_SIMULATED_LATENCY_MS, Math.max(1, this.settings.execution_latency_ms))
      await sleepMs(waitMs)
      buyBook = null
      sellBook = null
    }

    if ((!buyBook && buyConn) || (!sellBook && sellConn)) {
      try {
        const [fetchedBuy, fetchedSell] = await Promise.all([
          buyBook
            ? Promise.resolve(buyBook)
            : buyConn
              ? buyConn.getOrderbook(spread.symbol, liquidityDepth)
              : Promise.resolve(null),
          sellBook
            ? Promise.resolve(sellBook)
            : sellConn
              ? sellConn.getOrderbook(spread.symbol, liquidityDepth)
              : Promise.resolve(null),
        ])
        buyBook = fetchedBuy
        sellBook = fetchedSell
      } catch (err) {
        if (doLatencyRecheck) {
          this.latencyMissedFills += 1
        }
        if (!(err instanceof VenueUnavailableError) && !isTransientNetworkError(err)) {
          this.warnThrottled(
            `book:${routeKey}`,
            `Orderbook sizing aborted for ${routeKey}: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        // Never fill blind on top-of-book ticks when live connectors fail to return L2 depth
        return null
      }
      if ((buyConn && (!buyBook || buyBook.asks.length === 0)) ||
          (sellConn && (!sellBook || sellBook.bids.length === 0))) {
        if (doLatencyRecheck) {
          this.latencyMissedFills += 1
        }
        return null
      }
    }

    return this.mutex.runExclusive(() => {
      const nowMs = nowMsOverride ?? Date.now()
      this.settleDueTransfers(nowMs)

      if (!this.enabled) return null
      if (this.stopReason() !== null) return null
      if (!this.isSymbolEnabled(spread.symbol)) return null
      if (
        !this.isExchangeEnabled(spread.buy_exchange) ||
        !this.isExchangeEnabled(spread.sell_exchange)
      ) {
        return null
      }

      const prev = this.lastFired.get(routeKey) ?? 0
      if (nowMs - prev < this.cooldown * 1000) return null

      const rebalBps = this.routeRebalanceBps(
        spread.symbol,
        spread.buy_exchange,
        spread.sell_exchange,
      )
      if (spread.net_bps < this.thresholdBps + rebalBps) return null

      if (this.routeFeeCeilingBlock(spread.symbol, spread.buy_exchange, spread.sell_exchange)) {
        return null
      }

      const { base, quote } = parseSymbol(spread.symbol)
      const quoteToUsdt = this.usdtPrice(quote) || 1
      const targetQuote = this.notional / quoteToUsdt

      let buyPrice = buyTick.ask
      let sellPrice = sellTick.bid
      let amount = buyPrice > 0 ? targetQuote / buyPrice : 0
      const buyFeeRate = this.settings.taker_fees[spread.buy_exchange] ?? 0.002
      const sellFeeRate = this.settings.taker_fees[spread.sell_exchange] ?? 0.002
      const feeMult = this.settings.round_trip_spread ? 2 : 1

      let realizedNetBps = spread.net_bps
      if (buyBook && sellBook) {
        const sized = this.sizeFromBooks(buyBook, sellBook, buyFeeRate, sellFeeRate, targetQuote)
        if (!sized) {
          if (doLatencyRecheck) this.latencyMissedFills += 1
          return null
        }
        spread.fillable_quote = roundMoney(sized.fillableQuote * quoteToUsdt)
        if (sized.baseAmount <= 0 || sized.fillableQuote * quoteToUsdt < this.minTradeQuote) {
          if (doLatencyRecheck) this.latencyMissedFills += 1
          return null
        }
        amount = sized.baseAmount
        buyPrice = sized.avgBuy
        sellPrice = sized.avgSell
        const realizedGross = sellPrice / buyPrice - 1
        realizedNetBps = (realizedGross - feeMult * (buyFeeRate + sellFeeRate)) * 10000
        if (realizedNetBps < this.thresholdBps + rebalBps) {
          if (doLatencyRecheck) this.latencyMissedFills += 1
          return null
        }
      }

      if (amount <= 0 || buyPrice <= 0 || sellPrice <= 0) return null

      const availQuote = this.getBalance(spread.buy_exchange, quote)
      const availBase = this.getBalance(spread.sell_exchange, base)

      const maxByQuote = availQuote / (buyPrice * (1 + buyFeeRate))
      const execAmount = roundAsset(Math.min(amount, availBase, maxByQuote))
      const execQuoteUsdt = execAmount * buyPrice * quoteToUsdt
      if (execAmount <= 0 || execQuoteUsdt < this.minTradeQuote) return null

      const buyCost = execAmount * buyPrice
      const buyFee = buyCost * buyFeeRate
      const sellProceeds = execAmount * sellPrice
      const sellFee = sellProceeds * sellFeeRate

      this.setBalance(spread.buy_exchange, quote, availQuote - (buyCost + buyFee))
      this.setBalance(
        spread.buy_exchange,
        base,
        this.getBalance(spread.buy_exchange, base) + execAmount,
      )
      this.setBalance(spread.sell_exchange, base, availBase - execAmount)
      this.setBalance(
        spread.sell_exchange,
        quote,
        this.getBalance(spread.sell_exchange, quote) + (sellProceeds - sellFee),
      )

      const feesUsdt = roundMoney((buyFee + sellFee) * quoteToUsdt)
      const pnlUsdt = roundMoney((sellProceeds - buyCost) * quoteToUsdt - feesUsdt)

      const trade: PaperFilledTrade = {
        symbol: spread.symbol,
        base,
        quote,
        buy_exchange: spread.buy_exchange,
        sell_exchange: spread.sell_exchange,
        amount: execAmount,
        buy_price: buyPrice,
        sell_price: sellPrice,
        pnl: pnlUsdt,
        fees: feesUsdt,
        net_bps: roundMoney(realizedNetBps),
        round_trip_cost: spread.round_trip_cost,
        ts: new Date(nowMs).toISOString(),
      }

      this.cumulativeGrossPnl = roundMoney(this.cumulativeGrossPnl + pnlUsdt)
      this.cumulativeTradeCount += 1
      if (pnlUsdt > 0) this.winCount += 1
      this.totalNetBpsSum = roundMoney(this.totalNetBpsSum + realizedNetBps)
      this.totalVolumeQuote = roundMoney(this.totalVolumeQuote + execQuoteUsdt)

      const symPrev = this.symbolStats.get(spread.symbol)
      if (symPrev) {
        symPrev.trades += 1
        if (pnlUsdt > 0) symPrev.wins += 1
        symPrev.gross_pnl = roundMoney(symPrev.gross_pnl + pnlUsdt)
        symPrev.volume_quote = roundMoney(symPrev.volume_quote + execQuoteUsdt)
        symPrev.net_bps_sum = roundMoney(symPrev.net_bps_sum + realizedNetBps)
      } else {
        this.symbolStats.set(spread.symbol, {
          trades: 1,
          wins: pnlUsdt > 0 ? 1 : 0,
          gross_pnl: pnlUsdt,
          volume_quote: roundMoney(execQuoteUsdt),
          net_bps_sum: roundMoney(realizedNetBps),
        })
      }

      const routeLabel = `${spread.buy_exchange}->${spread.sell_exchange}`
      const routePrev = this.routeStats.get(routeLabel)
      if (routePrev) {
        routePrev.trades += 1
        if (pnlUsdt > 0) routePrev.wins += 1
        routePrev.gross_pnl = roundMoney(routePrev.gross_pnl + pnlUsdt)
        routePrev.net_bps_sum = roundMoney(routePrev.net_bps_sum + realizedNetBps)
      } else {
        this.routeStats.set(routeLabel, {
          trades: 1,
          wins: pnlUsdt > 0 ? 1 : 0,
          gross_pnl: pnlUsdt,
          net_bps_sum: roundMoney(realizedNetBps),
        })
      }

      this.trades.unshift(trade)
      if (this.trades.length > MAX_TRADES) this.trades.pop()
      this.recentFillQuote.unshift(roundMoney(execQuoteUsdt))
      if (this.recentFillQuote.length > MAX_TRADES) this.recentFillQuote.pop()
      this.lastFired.set(routeKey, nowMs)
      this.pruneLastFired(nowMs)

      if (this.autoRebalance) {
        this.rebalanceAll(nowMs)
      }

      this.recordEquityPoint(nowMs)
      this.eventHooks.onTrade?.(trade)
      return trade
    })
  }

  previewTransferRoute(
    asset: string,
    fromExchange: string,
    toExchange: string,
  ): TransferRoutePreview {
    const assetU = asset.trim().toUpperCase()
    const fromEx = fromExchange.trim().toLowerCase()
    const toEx = toExchange.trim().toLowerCase()
    const available = fromEx && assetU ? this.getBalance(fromEx, assetU) : 0

    if (!assetU || !fromEx || !toEx) {
      return {
        supported: false,
        asset: assetU,
        from_exchange: fromEx,
        to_exchange: toEx,
        network: null,
        fee: 0,
        min: 0,
        confirm_sec: 0,
        available,
        max_sendable: 0,
        reason: 'select asset, source exchange, and destination exchange',
      }
    }
    if (fromEx === toEx) {
      return {
        supported: false,
        asset: assetU,
        from_exchange: fromEx,
        to_exchange: toEx,
        network: null,
        fee: 0,
        min: 0,
        confirm_sec: 0,
        available,
        max_sendable: 0,
        reason: 'source and destination exchanges must differ',
      }
    }

    const route = this.findTransferRoute(assetU, fromEx, toEx)
    if (!route) {
      return {
        supported: false,
        asset: assetU,
        from_exchange: fromEx,
        to_exchange: toEx,
        network: null,
        fee: 0,
        min: 0,
        confirm_sec: 0,
        available,
        max_sendable: 0,
        reason: `no shared deposit/withdrawal network for ${assetU} from ${fromEx} to ${toEx}`,
      }
    }

    const scale =
      Number.isFinite(this.transferDelayScale) && this.transferDelayScale > 0
        ? this.transferDelayScale
        : 1
    const confirmSec = this.transferDelayEnabled
      ? Math.max(1, Math.round(estimateNetworkConfirmSeconds(route.network) * scale))
      : 0
    const rawMax = Math.max(0, available - route.fee)
    const maxSendable = Math.floor(rawMax * 1e8) / 1e8

    return {
      supported: true,
      asset: assetU,
      from_exchange: fromEx,
      to_exchange: toEx,
      network: route.network,
      fee: route.fee,
      min: route.min,
      confirm_sec: confirmSec,
      available,
      max_sendable: maxSendable,
    }
  }

  async transferWithReasonLocked(
    asset: string,
    fromExchange: string,
    toExchange: string,
    amount: number,
    nowMs = Date.now(),
  ): Promise<TransferResult> {
    return this.mutex.runExclusive(() =>
      this.transferWithReason(asset, fromExchange, toExchange, amount, nowMs),
    )
  }

  async transferLocked(
    asset: string,
    fromExchange: string,
    toExchange: string,
    amount: number,
    nowMs = Date.now(),
  ): Promise<boolean> {
    const res = await this.transferWithReasonLocked(asset, fromExchange, toExchange, amount, nowMs)
    return res.ok
  }

  transfer(
    asset: string,
    fromExchange: string,
    toExchange: string,
    amount: number,
    nowMs = Date.now(),
  ): boolean {
    return this.transferWithReason(asset, fromExchange, toExchange, amount, nowMs).ok
  }

  transferWithReason(
    asset: string,
    fromExchange: string,
    toExchange: string,
    amount: number,
    nowMs = Date.now(),
  ): TransferResult {
    this.settleDueTransfers(nowMs)
    const assetU = asset.trim().toUpperCase()
    const fromEx = fromExchange.trim().toLowerCase()
    const toEx = toExchange.trim().toLowerCase()
    if (!assetU || !fromEx || !toEx) {
      return { ok: false, reason: 'asset, source exchange, and destination exchange are required' }
    }
    if (fromEx === toEx) {
      return { ok: false, reason: 'source and destination exchanges must differ' }
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, reason: 'amount must be a positive finite number' }
    }

    const route = this.findTransferRoute(assetU, fromEx, toEx)
    if (!route) {
      return {
        ok: false,
        reason: `no shared deposit/withdrawal network for ${assetU} from ${fromEx} to ${toEx}`,
      }
    }
    if (route.min > 0 && amount < route.min) {
      return {
        ok: false,
        reason: `amount ${amount} is below minimum ${route.min} ${assetU} on ${route.network ?? 'default'}`,
      }
    }

    const sourceBal = this.getBalance(fromEx, assetU)
    const needed = amount + route.fee
    if (sourceBal + 1e-12 < needed) {
      return {
        ok: false,
        reason: `insufficient ${assetU} on ${fromEx}: need ${roundAsset(needed)} (incl. ${route.fee} fee), available ${sourceBal}`,
      }
    }

    const id = this.nextTransferId++
    const cleanAmount = roundAsset(amount)
    this.setBalance(fromEx, assetU, Math.max(0, sourceBal - needed))

    let status: 'settled' | 'in_flight' = 'settled'
    let etaTs: string | null = null
    let confirmSec = 0

    if (this.transferDelayEnabled) {
      const scale = Number.isFinite(this.transferDelayScale) && this.transferDelayScale > 0
        ? this.transferDelayScale
        : 1
      confirmSec = Math.max(1, Math.round(estimateNetworkConfirmSeconds(route.network) * scale))
      const arriveAtMs = nowMs + confirmSec * 1000
      status = 'in_flight'
      etaTs = new Date(arriveAtMs).toISOString()
      this.pendingTransfers.push({
        id,
        asset: assetU,
        from_exchange: fromEx,
        to_exchange: toEx,
        amount: cleanAmount,
        fee: route.fee,
        network: route.network,
        startedMs: nowMs,
        arriveAtMs,
        confirmSec,
      })
    } else {
      this.setBalance(toEx, assetU, this.getBalance(toEx, assetU) + cleanAmount)
    }

    const prevPaid = this.withdrawalFeesPaid.get(assetU) ?? 0
    this.withdrawalFeesPaid.set(assetU, roundAsset(prevPaid + route.fee))

    const bdKey = `${fromEx}:${assetU}`
    this.feesPaidBreakdown.set(
      bdKey,
      roundAsset((this.feesPaidBreakdown.get(bdKey) ?? 0) + route.fee),
    )

    const assetPriceUsdt = this.usdtPrice(assetU)
    if (assetPriceUsdt > 0) {
      const feeUsdt = roundMoney(route.fee * assetPriceUsdt)
      this.feesPaidQuote.set(
        bdKey,
        roundMoney((this.feesPaidQuote.get(bdKey) ?? 0) + feeUsdt),
      )
    } else if (route.fee > 0) {
      // Price not loaded yet — queue units so they are priced in USDT once ticks arrive
      this.unvaluedFeeUnits.set(
        bdKey,
        roundAsset((this.unvaluedFeeUnits.get(bdKey) ?? 0) + route.fee),
      )
      if (!this.feesPaidQuote.has(bdKey)) {
        this.feesPaidQuote.set(bdKey, 0)
      }
    }

    const record: TransferRecord = {
      id,
      asset: assetU,
      from_exchange: fromEx,
      to_exchange: toEx,
      amount: cleanAmount,
      fee: route.fee,
      network: route.network,
      status,
      ts: new Date(nowMs).toISOString(),
      eta_ts: etaTs,
      confirm_sec: confirmSec,
    }
    this.transfers.unshift(record)
    if (this.transfers.length > MAX_TRADES) this.transfers.pop()

    this.recordEquityPoint(nowMs)
    this.eventHooks.onTransfer?.(record)
    return { ok: true, transfer: record }
  }

  async rebalanceAllLocked(nowMs = Date.now()): Promise<number> {
    return this.mutex.runExclusive(() => this.rebalanceAll(nowMs))
  }

  rebalanceAll(nowMs = Date.now()): number {
    this.settleDueTransfers(nowMs)
    if (this.stopReason() !== null) return 0
    let moved = 0

    // Rebalance USDT across enabled and healthy exchanges (skip blocked/cooldown venues)
    const eligibleExchanges = this.exchanges.filter((e) => this.isVenueRebalanceEligible(e))
    moved += this.rebalanceAsset('USDT', eligibleExchanges, this.notional, nowMs)

    // Rebalance each seeded base asset across its healthy listing venues
    const seenAssets = new Set<string>(['USDT'])
    for (const [sym, venuesSet] of this.listedVenues.entries()) {
      if (!this.isSymbolEnabled(sym)) continue
      const { base } = parseSymbol(sym)
      if (seenAssets.has(base)) continue
      seenAssets.add(base)
      const price = this.usdtPrice(base)
      if (price <= 0) continue
      const unit = this.notional / price
      const venues = [...venuesSet].filter((v) => this.isVenueRebalanceEligible(v))
      moved += this.rebalanceAsset(base, venues, unit, nowMs)
    }

    return moved
  }

  private rebalanceAsset(asset: string, venues: string[], unit: number, nowMs: number): number {
    if (venues.length < 2 || unit <= 0) return 0
    const floor = this.bufferTrades * unit
    const target = this.targetTrades * unit
    if (target <= floor) return 0

    // Guard against IEEE-754 rounding dropping a donor 1 ULP below `floor` and triggering
    // an immediate back-and-forth ping-pong loop when transfer delays are disabled.
    const floorEps = Math.max(1e-8, floor * 1e-6)
    const donatedInPass = new Set<string>()
    const receivedInPass = new Set<string>()

    let count = 0
    for (let step = 0; step < MAX_REBALANCE_STEPS; step++) {
      const depleted = venues
        .filter((ex) => !donatedInPass.has(ex))
        .map((ex) => ({
          ex,
          bal: this.getBalance(ex, asset) + this.incomingInFlight(ex, asset),
        }))
        .filter((x) => x.bal + floorEps < floor)
        .sort((a, b) => a.bal - b.bal)

      if (depleted.length === 0) break

      let anyMoved = false
      for (const dst of depleted) {
        const deficit = target - dst.bal
        if (deficit <= 0) continue

        const donors = venues
          .filter((ex) => ex !== dst.ex && !receivedInPass.has(ex))
          .map((ex) => {
            const bal = this.getBalance(ex, asset)
            const surplus = bal - floor
            const route = this.findTransferRoute(asset, ex, dst.ex)
            return { ex, bal, surplus, route }
          })
          .filter((d) => d.route !== null && d.surplus > (d.route?.fee ?? 0) + floorEps)
          .sort((a, b) => (a.route!.fee - b.route!.fee) || (b.surplus - a.surplus))

        for (const donor of donors) {
          const route = donor.route!
          const rawSendable = Math.min(deficit, donor.surplus - route.fee)
          const sendable = Math.floor(rawSendable * 1e10) / 1e10
          if (sendable <= 0 || (route.min > 0 && sendable < route.min)) continue

          if (this.transfer(asset, donor.ex, dst.ex, sendable, nowMs)) {
            donatedInPass.add(donor.ex)
            receivedInPass.add(dst.ex)
            count++
            anyMoved = true
            break
          }
        }
      }
      if (!anyMoved) break
    }
    return count
  }

  rebalanceFlags(): Record<string, string[]> {
    const flags: Record<string, string[]> = {}
    const quoteFloor = this.capital * this.minFraction

    for (const [key, amount] of this.balancesMap.entries()) {
      const [ex, asset] = key.split(':')
      if (!this.isExchangeEnabled(ex)) continue
      const price = this.usdtPrice(asset)
      // Skip assets whose USDT value is currently unknown instead of comparing raw coin units to USDT
      if (price <= 0) continue
      const valUsdt = (amount + this.incomingInFlight(ex, asset)) * price
      if (valUsdt < quoteFloor) {
        if (!flags[ex]) flags[ex] = []
        flags[ex].push(asset)
      }
    }
    return flags
  }

  feesPaidBreakdownDict(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {}
    for (const [key, val] of this.feesPaidBreakdown.entries()) {
      const [ex, asset] = key.split(':')
      if (!out[ex]) out[ex] = {}
      out[ex][asset] = String(val)
    }
    return out
  }

  feesPaidQuoteDict(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {}
    for (const [key, val] of this.feesPaidQuote.entries()) {
      const [ex, asset] = key.split(':')
      if (!out[ex]) out[ex] = {}
      out[ex][asset] = String(val)
    }
    return out
  }

  feesPaidQuoteTotals(): {
    by_asset: Record<string, string>
    by_exchange: Record<string, string>
    grand: string
  } {
    const byAsset: Record<string, number> = {}
    const byExchange: Record<string, number> = {}
    let grand = 0

    for (const [key, val] of this.feesPaidQuote.entries()) {
      const [ex, asset] = key.split(':')
      byAsset[asset] = roundMoney((byAsset[asset] ?? 0) + val)
      byExchange[ex] = roundMoney((byExchange[ex] ?? 0) + val)
      grand = roundMoney(grand + val)
    }

    const stringify = (m: Record<string, number>) => {
      const res: Record<string, string> = {}
      for (const [k, v] of Object.entries(m)) res[k] = String(v)
      return res
    }
    return {
      by_asset: stringify(byAsset),
      by_exchange: stringify(byExchange),
      grand: String(grand),
    }
  }

  exportSnapshot(): PaperSnapshot {
    const mapToObj = <T>(m: Map<string, T>): Record<string, T> => {
      const out: Record<string, T> = {}
      for (const [k, v] of m.entries()) out[k] = v
      return out
    }
    const listedVenues: Record<string, string[]> = {}
    for (const [sym, set] of this.listedVenues.entries()) {
      listedVenues[sym] = [...set]
    }
    return {
      exchanges: [...this.exchanges],
      balances: this.balances(),
      refPrices: mapToObj(this.refPrices),
      listedVenues,
      disabledSymbols: [...this.disabledSymbols],
      disabledExchanges: [...this.disabledExchanges],
      withdrawalFeesPaid: mapToObj(this.withdrawalFeesPaid),
      feesPaidBreakdown: mapToObj(this.feesPaidBreakdown),
      feesPaidQuote: mapToObj(this.feesPaidQuote),
      unvaluedFeeUnits: mapToObj(this.unvaluedFeeUnits),
      trades: [...this.trades],
      transfers: [...this.transfers],
      pendingTransfers: [...this.pendingTransfers],
      nextTransferId: this.nextTransferId,
      cumulativeGrossPnl: this.cumulativeGrossPnl,
      cumulativeTradeCount: this.cumulativeTradeCount,
      winCount: this.winCount,
      totalNetBpsSum: this.totalNetBpsSum,
      totalVolumeQuote: this.totalVolumeQuote,
      peakNetPnl: this.peakNetPnl,
      maxDrawdown: this.maxDrawdown,
      latencyMissedFills: this.latencyMissedFills,
      equityCurve: [...this.equityCurve],
      symbolStats: mapToObj(this.symbolStats),
      routeStats: mapToObj(this.routeStats),
    }
  }

  importSnapshot(snap: PaperSnapshot): void {
    this.exchanges = Array.isArray(snap.exchanges) ? [...snap.exchanges] : []
    this.balancesMap.clear()
    for (const [ex, assets] of Object.entries(snap.balances ?? {})) {
      for (const [asset, amt] of Object.entries(assets ?? {})) {
        if (typeof amt === 'number' && Number.isFinite(amt)) {
          this.setBalance(ex, asset, amt)
        }
      }
    }
    this.refPrices = new Map(
      Object.entries(snap.refPrices ?? {}).filter(([, v]) => typeof v === 'number' && v > 0),
    )
    this.listedVenues = new Map(
      Object.entries(snap.listedVenues ?? {}).map(([sym, arr]) => [sym, new Set(arr)]),
    )
    this.disabledSymbols = new Set(snap.disabledSymbols ?? [])
    this.disabledExchanges = new Set(snap.disabledExchanges ?? [])
    this.withdrawalFeesPaid = new Map(Object.entries(snap.withdrawalFeesPaid ?? {}))
    this.feesPaidBreakdown = new Map(Object.entries(snap.feesPaidBreakdown ?? {}))
    this.feesPaidQuote = new Map(Object.entries(snap.feesPaidQuote ?? {}))
    this.unvaluedFeeUnits = new Map(Object.entries(snap.unvaluedFeeUnits ?? {}))
    this.trades = Array.isArray(snap.trades) ? snap.trades.slice(0, MAX_TRADES) : []
    this.transfers = Array.isArray(snap.transfers) ? snap.transfers.slice(0, MAX_TRADES) : []
    this.pendingTransfers = Array.isArray(snap.pendingTransfers) ? [...snap.pendingTransfers] : []
    this.nextTransferId = typeof snap.nextTransferId === 'number' && snap.nextTransferId > 0
      ? snap.nextTransferId
      : 1
    this.cumulativeGrossPnl = Number.isFinite(snap.cumulativeGrossPnl) ? snap.cumulativeGrossPnl : 0
    this.cumulativeTradeCount = Number.isFinite(snap.cumulativeTradeCount) ? snap.cumulativeTradeCount : 0
    this.winCount = Number.isFinite(snap.winCount) ? snap.winCount : 0
    this.totalNetBpsSum = Number.isFinite(snap.totalNetBpsSum) ? snap.totalNetBpsSum : 0
    this.totalVolumeQuote = Number.isFinite(snap.totalVolumeQuote) ? snap.totalVolumeQuote : 0
    this.peakNetPnl = Number.isFinite(snap.peakNetPnl) ? snap.peakNetPnl : 0
    this.maxDrawdown = Number.isFinite(snap.maxDrawdown) ? snap.maxDrawdown : 0
    this.latencyMissedFills = Number.isFinite(snap.latencyMissedFills) ? snap.latencyMissedFills : 0
    this.equityCurve = Array.isArray(snap.equityCurve) && snap.equityCurve.length > 0
      ? snap.equityCurve.slice(-MAX_EQUITY_POINTS)
      : []
    if (this.equityCurve.length === 0) {
      this.recordEquityPoint(Date.now())
    }
    this.symbolStats = new Map(Object.entries(snap.symbolStats ?? {}))
    this.routeStats = new Map(Object.entries(snap.routeStats ?? {}))
    this.settleDueTransfers()
    this.invalidateThresholdCache()
  }
}

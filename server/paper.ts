import {
  DEFAULT_PAPER_NETWORKS,
  DEFAULT_WITHDRAWAL_FEES,
  normalizeNetwork,
} from './config.ts'
import { isTransientNetworkError, VenueUnavailableError } from './exchanges.ts'
import { AsyncMutex } from './mutex.ts'
import { parseSymbol } from './symbols.ts'
import type {
  ExchangeConnector,
  NetworkInfo,
  OrderBook,
  PaperFilledTrade,
  RuntimeSettings,
  SpreadResult,
  Tick,
  TransferRecord,
} from './types.ts'

const MAX_TRADES = 200
const MAX_REBALANCE_STEPS = 32
const MAX_SEED_FACTOR = 10
const MAX_PRICE_SPREAD = 3
const MAX_LAST_FIRED_ENTRIES = 256
const WARN_THROTTLE_MS = 60_000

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

export interface TransferRoute {
  network: string | null
  fee: number
  min: number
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
  private cumulativeGrossPnl = 0
  private cumulativeTradeCount = 0
  private symbolPnlStats = new Map<string, { sum: number; count: number }>()

  disabledSymbols = new Set<string>()
  disabledExchanges = new Set<string>()
  withdrawalFeesPaid = new Map<string, number>()
  feesPaidBreakdown = new Map<string, number>()
  feesPaidQuote = new Map<string, number>()
  trades: PaperFilledTrade[] = []
  transfers: TransferRecord[] = []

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

  reset(): void {
    this.balancesMap.clear()
    this.trades = []
    this.transfers = []
    this.cumulativeGrossPnl = 0
    this.cumulativeTradeCount = 0
    this.symbolPnlStats.clear()
    this.withdrawalFeesPaid.clear()
    this.feesPaidBreakdown.clear()
    this.feesPaidQuote.clear()
    this.lastFired.clear()
    this.recentFillQuote = []
    this.refPrices.clear()
    this.listedVenues.clear()
    this.invalidateThresholdCache()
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
    const stats = this.symbolPnlStats.get(symbol)
    let avgPnl: number
    if (stats && stats.count > 0) {
      avgPnl = stats.sum / stats.count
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
    const preNowMs = Date.now()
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
        return null
      }
    }

    return this.mutex.runExclusive(() => {
      if (!this.enabled) return null
      if (this.stopReason() !== null) return null
      if (!this.isSymbolEnabled(spread.symbol)) return null
      if (
        !this.isExchangeEnabled(spread.buy_exchange) ||
        !this.isExchangeEnabled(spread.sell_exchange)
      ) {
        return null
      }

      const nowMs = Date.now()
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
        if (!sized) return null
        spread.fillable_quote = roundMoney(sized.fillableQuote * quoteToUsdt)
        if (sized.baseAmount <= 0 || sized.fillableQuote * quoteToUsdt < this.minTradeQuote) {
          return null
        }
        amount = sized.baseAmount
        buyPrice = sized.avgBuy
        sellPrice = sized.avgSell
        const realizedGross = sellPrice / buyPrice - 1
        realizedNetBps = (realizedGross - feeMult * (buyFeeRate + sellFeeRate)) * 10000
        if (realizedNetBps < this.thresholdBps + rebalBps) {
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
      const symPrev = this.symbolPnlStats.get(spread.symbol)
      if (symPrev) {
        symPrev.sum = roundMoney(symPrev.sum + pnlUsdt)
        symPrev.count += 1
      } else {
        this.symbolPnlStats.set(spread.symbol, { sum: pnlUsdt, count: 1 })
      }

      this.trades.unshift(trade)
      if (this.trades.length > MAX_TRADES) this.trades.pop()
      this.recentFillQuote.unshift(roundMoney(execQuoteUsdt))
      if (this.recentFillQuote.length > MAX_TRADES) this.recentFillQuote.pop()
      this.lastFired.set(routeKey, nowMs)
      this.pruneLastFired(nowMs)

      if (this.autoRebalance) {
        this.rebalanceAll()
      }

      return trade
    })
  }

  async transferLocked(
    asset: string,
    fromExchange: string,
    toExchange: string,
    amount: number,
  ): Promise<boolean> {
    return this.mutex.runExclusive(() =>
      this.transfer(asset, fromExchange, toExchange, amount),
    )
  }

  transfer(
    asset: string,
    fromExchange: string,
    toExchange: string,
    amount: number,
  ): boolean {
    const assetU = asset.trim().toUpperCase()
    const fromEx = fromExchange.trim().toLowerCase()
    const toEx = toExchange.trim().toLowerCase()
    if (!assetU || !fromEx || !toEx || fromEx === toEx) return false
    if (!Number.isFinite(amount) || amount <= 0) return false

    const route = this.findTransferRoute(assetU, fromEx, toEx)
    if (!route) return false
    if (route.min > 0 && amount < route.min) return false

    const sourceBal = this.getBalance(fromEx, assetU)
    const needed = amount + route.fee
    if (sourceBal + 1e-12 < needed) return false

    this.setBalance(fromEx, assetU, Math.max(0, sourceBal - needed))
    this.setBalance(toEx, assetU, this.getBalance(toEx, assetU) + amount)

    const prevPaid = this.withdrawalFeesPaid.get(assetU) ?? 0
    this.withdrawalFeesPaid.set(assetU, roundAsset(prevPaid + route.fee))

    const bdKey = `${fromEx}:${assetU}`
    this.feesPaidBreakdown.set(
      bdKey,
      roundAsset((this.feesPaidBreakdown.get(bdKey) ?? 0) + route.fee),
    )

    const assetPriceUsdt = this.usdtPrice(assetU) || (assetU === 'USDT' ? 1 : 0)
    const feeUsdt = roundMoney(route.fee * assetPriceUsdt)
    this.feesPaidQuote.set(
      bdKey,
      roundMoney((this.feesPaidQuote.get(bdKey) ?? 0) + feeUsdt),
    )

    this.transfers.unshift({
      id: this.nextTransferId++,
      asset: assetU,
      from_exchange: fromEx,
      to_exchange: toEx,
      amount: roundAsset(amount),
      fee: route.fee,
      network: route.network,
    })
    if (this.transfers.length > MAX_TRADES) this.transfers.pop()

    return true
  }

  async rebalanceAllLocked(): Promise<number> {
    return this.mutex.runExclusive(() => this.rebalanceAll())
  }

  rebalanceAll(): number {
    if (this.stopReason() !== null) return 0
    let moved = 0

    // Rebalance USDT across enabled exchanges
    const enabledExchanges = this.exchanges.filter((e) => this.isExchangeEnabled(e))
    moved += this.rebalanceAsset('USDT', enabledExchanges, this.notional)

    // Rebalance each seeded base asset across its listing venues
    const seenAssets = new Set<string>(['USDT'])
    for (const [sym, venuesSet] of this.listedVenues.entries()) {
      if (!this.isSymbolEnabled(sym)) continue
      const { base } = parseSymbol(sym)
      if (seenAssets.has(base)) continue
      seenAssets.add(base)
      const price = this.usdtPrice(base)
      if (price <= 0) continue
      const unit = this.notional / price
      const venues = [...venuesSet].filter((v) => this.isExchangeEnabled(v))
      moved += this.rebalanceAsset(base, venues, unit)
    }

    return moved
  }

  private rebalanceAsset(asset: string, venues: string[], unit: number): number {
    if (venues.length < 2 || unit <= 0) return 0
    const floor = this.bufferTrades * unit
    const target = this.targetTrades * unit
    if (target <= floor) return 0

    let count = 0
    for (let step = 0; step < MAX_REBALANCE_STEPS; step++) {
      const depleted = venues
        .map((ex) => ({ ex, bal: this.getBalance(ex, asset) }))
        .filter((x) => x.bal < floor)
        .sort((a, b) => a.bal - b.bal)

      if (depleted.length === 0) break

      let anyMoved = false
      for (const dst of depleted) {
        const deficit = target - dst.bal
        if (deficit <= 0) continue

        const donors = venues
          .filter((ex) => ex !== dst.ex)
          .map((ex) => {
            const bal = this.getBalance(ex, asset)
            const surplus = bal - floor
            const route = this.findTransferRoute(asset, ex, dst.ex)
            return { ex, bal, surplus, route }
          })
          .filter((d) => d.route !== null && d.surplus > (d.route?.fee ?? 0))
          .sort((a, b) => (a.route!.fee - b.route!.fee) || (b.surplus - a.surplus))

        for (const donor of donors) {
          const route = donor.route!
          const sendable = Math.min(deficit, donor.surplus - route.fee)
          if (sendable <= 0 || (route.min > 0 && sendable < route.min)) continue

          if (this.transfer(asset, donor.ex, dst.ex, sendable)) {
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
      const valUsdt = amount * price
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
}

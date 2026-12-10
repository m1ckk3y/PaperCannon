import { isTransientNetworkError, VenueUnavailableError } from './exchanges.ts'
import { AsyncMutex } from './mutex.ts'
import { filterOutlierPrices, PaperEngine } from './paper.ts'
import { crossingSpreads, computeSpread } from './spread.ts'
import type {
  ExchangeConnector,
  FeeEstimate,
  OrderBook,
  RuntimeSettings,
  SpreadResult,
  Tick,
} from './types.ts'

const MAX_OPPS = 200
const MAX_BOOK_CACHE = 256
const MAX_POLL_INTERVAL_MS = 3_600_000
const MIN_POLL_INTERVAL_MS = 500
const WARN_THROTTLE_MS = 60_000
const OPP_DEDUP_MIN_MS = 10_000
const OPP_DEDUP_BPS_DELTA = 5
const MAX_OPP_DEDUP_KEYS = 256

export class MarketPipeline {
  symbols: string[]
  pool = new Map<string, Map<string, Tick>>()
  pairSpreads = new Map<string, SpreadResult[]>()
  opportunities: SpreadResult[] = []

  private bookCache = new Map<string, { tsMs: number; book: OrderBook }>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private polling = false
  private opMutex = new AsyncMutex()
  private scanMutex = new AsyncMutex()
  private lastWarnMs = new Map<string, number>()
  private lastOppLogged = new Map<string, { tsMs: number; netBps: number }>()

  constructor(
    public settings: RuntimeSettings,
    public connectors: Record<string, ExchangeConnector>,
    public paper: PaperEngine,
  ) {
    this.symbols = [...settings.symbols]
    this.paper.attachConnectors(connectors)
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
      console.warn(`[MarketPipeline] ${message}`)
    }
  }

  async listingAndPrice(
    symbol: string,
    allowedExchanges?: string[],
    options?: { skipPaperVenueRegister?: boolean },
  ): Promise<{ venues: string[]; price: number }> {
    const names = allowedExchanges ?? Object.keys(this.connectors)
    const venues: string[] = []
    const mids: number[] = []

    const results = await Promise.allSettled(
      names.map(async (name) => {
        const conn = this.connectors[name]
        if (!conn) return null
        const tick = await conn.getTicker(symbol)
        return { name, tick }
      }),
    )

    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        const { name, tick } = r.value
        const mid = (tick.bid + tick.ask) / 2
        if (mid > 0) {
          venues.push(name)
          mids.push(mid)
          this.recordTick(tick, { skipPaperVenueRegister: options?.skipPaperVenueRegister })
        }
      }
    }

    return { venues, price: filterOutlierPrices(mids) }
  }

  recordTick(tick: Tick, options?: { skipPaperVenueRegister?: boolean }): void {
    // Never resurrect a symbol that was removed while an in-flight ticker request was pending
    if (!this.symbols.includes(tick.symbol)) return
    let byEx = this.pool.get(tick.symbol)
    if (!byEx) {
      byEx = new Map<string, Tick>()
      this.pool.set(tick.symbol, byEx)
    }
    byEx.set(tick.exchange, tick)
    if (options?.skipPaperVenueRegister) return
    const mid = (tick.bid + tick.ask) / 2
    if (mid > 0 && !this.paper.hasListedVenue(tick.symbol, tick.exchange)) {
      void this.paper.runExclusive(() => {
        if (this.symbols.includes(tick.symbol)) {
          this.paper.addListedVenue(tick.symbol, tick.exchange, mid)
        }
      })
    }
  }

  async seedAll(): Promise<void> {
    await this.opMutex.runExclusive(async () => {
      const enabledExchanges = Object.keys(this.connectors).filter((ex) =>
        this.paper.isExchangeEnabled(ex),
      )

      this.opportunities = []
      this.pairSpreads.clear()
      this.lastOppLogged.clear()

      await this.paper.runExclusive(() => {
        this.paper.reset()
        this.paper.seed(enabledExchanges)
      })

      const watched = this.symbols.filter((s) => this.paper.isSymbolEnabled(s))
      const probed = await Promise.all(
        watched.map(async (symbol) => {
          const { venues, price } = await this.listingAndPrice(symbol, enabledExchanges, {
            skipPaperVenueRegister: true,
          })
          return { symbol, venues, price }
        }),
      )

      // Register USDT-quoted pairs first so cross-pairs (e.g. DOGE/BTC) resolve reference prices cleanly
      const ordered = [...probed].sort((a, b) => {
        const aUsdt = a.symbol.endsWith('/USDT') ? 0 : 1
        const bUsdt = b.symbol.endsWith('/USDT') ? 0 : 1
        return aUsdt - bUsdt
      })

      await this.paper.runExclusive(() => {
        for (const { symbol, venues, price } of ordered) {
          if (!this.symbols.includes(symbol)) continue
          this.paper.registerSymbol(symbol, price, venues)
        }
        for (const { symbol } of ordered) {
          if (!this.symbols.includes(symbol)) continue
          this.paper.seedSymbolBase(symbol)
        }
      })
      await this.scanPool()
    })
  }

  async addSymbol(canonical: string): Promise<boolean> {
    return this.opMutex.runExclusive(async () => {
      if (this.symbols.includes(canonical)) return false
      this.symbols.push(canonical)
      const enabledExchanges = Object.keys(this.connectors).filter((ex) =>
        this.paper.isExchangeEnabled(ex),
      )
      const { venues, price } = await this.listingAndPrice(canonical, enabledExchanges, {
        skipPaperVenueRegister: true,
      })
      if (!this.symbols.includes(canonical)) return false
      await this.paper.runExclusive(() => {
        this.paper.registerSymbol(canonical, price, venues)
        this.paper.seedSymbolBase(canonical)
      })
      await this.scanPool()
      return true
    })
  }

  removeSymbol(canonical: string): boolean {
    const idx = this.symbols.indexOf(canonical)
    if (idx === -1) return false
    this.symbols.splice(idx, 1)
    this.pool.delete(canonical)
    this.dropSymbol(canonical)
    this.paper.removeSymbolState(canonical)
    const suffix = `:${canonical}`
    for (const key of this.bookCache.keys()) {
      if (key.endsWith(suffix)) {
        this.bookCache.delete(key)
      }
    }
    return true
  }

  dropSymbol(symbol: string): void {
    this.pairSpreads.delete(symbol)
    this.opportunities = this.opportunities.filter((o) => o.symbol !== symbol)
    const suffix = `:${symbol}`
    for (const key of this.lastOppLogged.keys()) {
      if (key.endsWith(suffix)) {
        this.lastOppLogged.delete(key)
      }
    }
  }

  start(): void {
    if (this.running) return
    this.running = true
    // Immediate seed + poll loop in background so HTTP server binds port 3000 right away
    const enabledExchanges = Object.keys(this.connectors).filter((ex) =>
      this.paper.isExchangeEnabled(ex),
    )
    this.paper.seed(enabledExchanges)

    void this.seedAll().finally(() => {
      this.scheduleNext()
    })
  }

  stop(): void {
    this.running = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private scheduleNext(): void {
    if (!this.running) return
    const rawMs = Math.round(this.settings.poll_interval * 1000)
    const ms = Number.isFinite(rawMs)
      ? Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, rawMs))
      : 2000
    this.timer = setTimeout(() => {
      void this.pollOnce().finally(() => {
        this.scheduleNext()
      })
    }, ms)
  }

  async pollOnce(): Promise<void> {
    if (this.polling) return
    this.polling = true
    try {
      const activeSymbols = this.symbols.filter((s) => this.paper.isSymbolEnabled(s))
      if (activeSymbols.length === 0) return

      const tasks: Promise<void>[] = []
      for (const [ex, conn] of Object.entries(this.connectors)) {
        if (!this.paper.isExchangeEnabled(ex)) continue
        if (typeof conn.getTickers === 'function') {
          tasks.push(
            conn
              .getTickers(activeSymbols)
              .then((ticks) => {
                for (const tick of ticks) {
                  this.recordTick(tick)
                }
              })
              .catch((err) => {
                if (err instanceof VenueUnavailableError || isTransientNetworkError(err)) return
                this.warnThrottled(
                  `poll:${ex}`,
                  `Batch ticker poll failed on ${ex}: ${err instanceof Error ? err.message : String(err)}`,
                )
              }),
          )
        } else {
          for (const symbol of activeSymbols) {
            tasks.push(
              conn
                .getTicker(symbol)
                .then((tick) => {
                  this.recordTick(tick)
                })
                .catch((err) => {
                  if (err instanceof VenueUnavailableError || isTransientNetworkError(err)) return
                  const msg = err instanceof Error ? err.message : String(err)
                  if (!msg.includes('cooldown') && !msg.includes('not listed')) {
                    this.warnThrottled(`poll:${ex}:${symbol}`, `Ticker poll failed on ${ex} ${symbol}: ${msg}`)
                  }
                }),
            )
          }
        }
      }
      await Promise.allSettled(tasks)
      await this.scanPool()
    } finally {
      this.polling = false
    }
  }

  private scanNotional(): number {
    return this.paper.notional > 0 && Number.isFinite(this.paper.notional)
      ? this.paper.notional
      : 1000
  }

  private synthBookFromTick(tick: Tick, notional: number): OrderBook {
    const pad = notional * 1.02
    const bidSize = tick.bid > 0 ? pad / tick.bid : 1
    const askSize = tick.ask > 0 ? pad / tick.ask : 1
    return {
      exchange: tick.exchange,
      symbol: tick.symbol,
      bids: [{ price: tick.bid, size: bidSize }],
      asks: [{ price: tick.ask, size: askSize }],
    }
  }

  private pruneBookCache(now: number, ttlMs: number): void {
    if (this.bookCache.size <= MAX_BOOK_CACHE) return
    for (const [k, entry] of this.bookCache.entries()) {
      if (now - entry.tsMs >= ttlMs) {
        this.bookCache.delete(k)
      }
    }
    while (this.bookCache.size > MAX_BOOK_CACHE) {
      const oldestKey = this.bookCache.keys().next().value
      if (oldestKey === undefined) break
      this.bookCache.delete(oldestKey)
    }
  }

  private async getRealBook(exchange: string, symbol: string): Promise<OrderBook | null> {
    const conn = this.connectors[exchange]
    if (!conn) return null
    const key = `${exchange}:${symbol}`
    const ttlMs = Math.max(1000, this.settings.poll_interval * 1000)
    const cached = this.bookCache.get(key)
    const now = Date.now()
    if (cached && now - cached.tsMs < ttlMs) return cached.book
    try {
      const book = await conn.getOrderbook(symbol, this.settings.orderbook_depth)
      if (book.bids.length === 0 || book.asks.length === 0) return null
      this.bookCache.set(key, { tsMs: now, book })
      this.pruneBookCache(now, ttlMs)
      return book
    } catch (err) {
      if (err instanceof VenueUnavailableError || isTransientNetworkError(err)) return null
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('cooldown') && !msg.includes('not listed')) {
        this.warnThrottled(`book:${key}`, `Orderbook fetch failed for ${key}: ${msg}`)
      }
      return null
    }
  }

  async scanPool(): Promise<void> {
    await this.scanMutex.runExclusive(async () => {
      const nowMs = Date.now()
      const staleMs = this.settings.stale_after * 1000
      const scanNotional = this.scanNotional()
      const watchedSymbols = [...this.symbols]

      for (const symbol of watchedSymbols) {
        if (!this.symbols.includes(symbol)) continue
        if (!this.paper.isSymbolEnabled(symbol)) {
          this.pairSpreads.delete(symbol)
          continue
        }
        const ticksMap = this.pool.get(symbol)
        if (!ticksMap || ticksMap.size < 2) continue

        const liveTicks: Record<string, Tick> = {}
        const books: Record<string, OrderBook> = {}
        const fees: Record<string, FeeEstimate> = {}
        const ages: Record<string, number> = {}

        for (const [ex, tick] of ticksMap.entries()) {
          if (!this.paper.isExchangeEnabled(ex)) continue
          if (nowMs - tick.tsMs > staleMs) continue
          liveTicks[ex] = tick
          books[ex] = this.synthBookFromTick(tick, scanNotional)
          fees[ex] = {
            maker: this.settings.maker_fees[ex] ?? 0.001,
            taker: this.settings.taker_fees[ex] ?? 0.001,
          }
          ages[ex] = Math.max(0, (nowMs - tick.tsMs) / 1000)
        }

        if (Object.keys(books).length < 2) continue

        const latencyS = this.settings.execution_latency_ms / 1000
        let results = crossingSpreads(symbol, books, fees, {
          notional: scanNotional,
          depth: this.settings.orderbook_depth,
          roundTrip: this.settings.round_trip_spread,
          decayPerSecond: this.settings.spread_decay_per_second,
          latencySeconds: latencyS,
          ageByExchange: ages,
          staleAfterSeconds: this.settings.stale_after,
          staleMaxPenalty: this.settings.stale_max_penalty,
        })

        // Re-price above-threshold candidates on real depth
        const realBooks = new Map<string, OrderBook>()
        const candidates = results.filter((r) => r.net_bps > this.settings.net_bps_threshold)
        if (candidates.length > 0) {
          const neededVenues = new Set<string>()
          for (const c of candidates) {
            neededVenues.add(c.buy_exchange)
            neededVenues.add(c.sell_exchange)
          }
          await Promise.all(
            [...neededVenues].map(async (ex) => {
              const b = await this.getRealBook(ex, symbol)
              if (b) realBooks.set(ex, b)
            }),
          )
          results = results.map((r) => {
            if (r.net_bps <= this.settings.net_bps_threshold) return r
            const bBook = realBooks.get(r.buy_exchange)
            const sBook = realBooks.get(r.sell_exchange)
            if (!bBook || !sBook) return r
            try {
              return computeSpread({
                symbol,
                buyBook: bBook,
                sellBook: sBook,
                buyFee: fees[r.buy_exchange],
                sellFee: fees[r.sell_exchange],
                notional: scanNotional,
                depth: this.settings.orderbook_depth,
                roundTrip: this.settings.round_trip_spread,
                decayPerSecond: this.settings.spread_decay_per_second,
                latencySeconds: latencyS,
                buyAgeSeconds: ages[r.buy_exchange] ?? 0,
                sellAgeSeconds: ages[r.sell_exchange] ?? 0,
                staleAfterSeconds: this.settings.stale_after,
                staleMaxPenalty: this.settings.stale_max_penalty,
              })
            } catch {
              return r
            }
          })
        }

        if (!this.symbols.includes(symbol)) continue
        results.sort((a, b) => b.net_bps - a.net_bps)
        this.pairSpreads.set(symbol, results)

        const oppCooldownMs = Math.max(OPP_DEDUP_MIN_MS, this.settings.opportunity_cooldown * 1000)
        for (const res of results) {
          if (res.net_bps > this.settings.net_bps_threshold) {
            const buyTick = liveTicks[res.buy_exchange]
            const sellTick = liveTicks[res.sell_exchange]
            if (buyTick && sellTick) {
              await this.paper.execute(res, buyTick, sellTick, {
                buyBook: realBooks.get(res.buy_exchange),
                sellBook: realBooks.get(res.sell_exchange),
              })
            }
            const oppKey = `${res.buy_exchange}:${res.sell_exchange}:${res.symbol}`
            const prevOpp = this.lastOppLogged.get(oppKey)
            const logNow = Date.now()
            const shouldLog =
              !prevOpp ||
              logNow - prevOpp.tsMs >= oppCooldownMs ||
              res.net_bps >= prevOpp.netBps + OPP_DEDUP_BPS_DELTA
            if (shouldLog) {
              this.lastOppLogged.set(oppKey, { tsMs: logNow, netBps: res.net_bps })
              if (this.lastOppLogged.size > MAX_OPP_DEDUP_KEYS) {
                const oldestKey = this.lastOppLogged.keys().next().value
                if (oldestKey !== undefined) this.lastOppLogged.delete(oldestKey)
              }
              this.opportunities.unshift(res)
              if (this.opportunities.length > MAX_OPPS) this.opportunities.pop()
            }
          }
        }
      }
    })
  }
}

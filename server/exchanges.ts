import { parseSymbol, toExchangeSymbol } from './symbols.ts'
import type { ExchangeConnector, OrderBook, OrderBookLevel, Tick, VenueHealth } from './types.ts'

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const MISSING_TTL_MS = 30 * 60 * 1000
const MAX_MISSING_ENTRIES = 256
const BLOCKED_TTL_MS = 5 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 6500
const TRANSIENT_BACKOFF_BASE_MS = 10_000
const TRANSIENT_BACKOFF_MAX_MS = 60_000

export class VenueUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VenueUnavailableError'
  }
}

class ExchangeFetchError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly isNonJson = false,
  ) {
    super(message)
    this.name = 'ExchangeFetchError'
  }
}

const TRANSIENT_MSG_RE =
  /aborted due to timeout|timed out|timeout|fetch failed|econnreset|etimedout|econnrefused|eai_again|enotfound|socket|und_err_/i

/** Identifies transient upstream network/rate-limit failures (timeouts, 429, 5xx, resets). */
export function isTransientNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  if (err instanceof ExchangeFetchError) {
    return err.status === 429 || (err.status !== undefined && err.status >= 500)
  }
  const e = err as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown }
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true
  if (typeof e.code === 'string' && TRANSIENT_MSG_RE.test(e.code)) return true
  if (typeof e.message === 'string' && TRANSIENT_MSG_RE.test(e.message)) return true
  if (e.cause && e.cause !== err && isTransientNetworkError(e.cause)) return true
  return false
}

/** Per-venue backoff and health telemetry tracker for hard blocks and transient timeouts/5xx. */
export class VenueBackoff {
  private blockedUntil = 0
  private hardBlockedUntil = 0
  private transientFailures = 0
  private lastOkMs: number | null = null
  private latencyEmaMs: number | null = null
  private lastErrorMsg: string | null = null

  isBlocked(now = Date.now()): boolean {
    return now < this.blockedUntil
  }

  recordSuccess(latencyMs?: number, now = Date.now()): void {
    this.transientFailures = 0
    this.blockedUntil = 0
    this.hardBlockedUntil = 0
    this.lastOkMs = now
    this.lastErrorMsg = null
    if (latencyMs !== undefined && Number.isFinite(latencyMs) && latencyMs >= 0) {
      this.latencyEmaMs =
        this.latencyEmaMs === null
          ? Math.round(latencyMs)
          : Math.round(this.latencyEmaMs * 0.7 + latencyMs * 0.3)
    }
  }

  recordHardBlock(now = Date.now(), ttlMs = BLOCKED_TTL_MS, reason?: string): void {
    const until = now + ttlMs
    this.blockedUntil = Math.max(this.blockedUntil, until)
    this.hardBlockedUntil = Math.max(this.hardBlockedUntil, until)
    this.lastErrorMsg = reason ?? 'temporarily blocked'
  }

  recordTransientFailure(now = Date.now(), reason?: string): void {
    this.transientFailures += 1
    if (reason) this.lastErrorMsg = reason
    if (this.transientFailures >= 2) {
      const exp = Math.min(4, this.transientFailures - 2)
      const delay = Math.min(TRANSIENT_BACKOFF_MAX_MS, TRANSIENT_BACKOFF_BASE_MS * 2 ** exp)
      this.blockedUntil = Math.max(this.blockedUntil, now + delay)
    }
  }

  toHealth(exchange: string, now = Date.now()): VenueHealth {
    let status: VenueHealth['status'] = 'ok'
    if (now < this.hardBlockedUntil) {
      status = 'blocked'
    } else if (now < this.blockedUntil) {
      status = 'cooldown'
    } else if (this.transientFailures > 0) {
      status = 'degraded'
    }
    return {
      exchange,
      status,
      transport: 'rest',
      latency_ms: this.latencyEmaMs,
      last_ok_ts: this.lastOkMs !== null ? new Date(this.lastOkMs).toISOString() : null,
      cooldown_until: now < this.blockedUntil ? new Date(this.blockedUntil).toISOString() : null,
      last_error: this.lastErrorMsg,
    }
  }
}

async function runWithBackoff<T>(
  venue: string,
  backoff: VenueBackoff,
  fn: () => Promise<T>,
): Promise<T> {
  if (backoff.isBlocked()) {
    throw new VenueUnavailableError(`${venue} temporarily in cooldown`)
  }
  const startMs = Date.now()
  try {
    const result = await fn()
    backoff.recordSuccess(Date.now() - startMs)
    return result
  } catch (err) {
    if (err instanceof VenueUnavailableError) throw err
    if (isTransientNetworkError(err)) {
      const msg = err instanceof Error ? err.message : String(err)
      backoff.recordTransientFailure(Date.now(), msg)
      throw new VenueUnavailableError(`${venue} transient error: ${msg}`)
    }
    throw err
  }
}

async function fetchJson(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ status: number; data: unknown }> {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new ExchangeFetchError(`HTTP ${res.status} for ${url}`, res.status)
  }
  try {
    return { status: res.status, data: JSON.parse(text) as unknown }
  } catch {
    throw new ExchangeFetchError(`Non-JSON response (HTTP ${res.status}) for ${url}`, res.status, true)
  }
}

function parseNum(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function parseLevels(raw: unknown, depth: number): OrderBookLevel[] {
  if (!Array.isArray(raw)) return []
  const out: OrderBookLevel[] = []
  for (const row of raw.slice(0, depth)) {
    if (Array.isArray(row) && row.length >= 2) {
      const price = parseNum(row[0])
      const size = parseNum(row[1])
      if (price > 0 && size > 0) out.push({ price, size })
    }
  }
  return out
}

const KRAKEN_LEGACY_ASSET: Record<string, string[]> = {
  BTC: ['XBT', 'XXBT'],
  DOGE: ['XDG', 'XXDG'],
  ETH: ['XETH'],
  LTC: ['XLTC'],
  XRP: ['XXRP'],
  XLM: ['XXLM'],
  USD: ['ZUSD'],
  EUR: ['ZEUR'],
}

/** Resolve a Kraken result entry even when Kraken returns legacy XXBT/XDG/ZUSD keys. */
export function findKrakenEntry<T>(
  result: Record<string, T>,
  canonicalSymbol: string,
): T | undefined {
  const pair = toExchangeSymbol(canonicalSymbol, 'kraken')
  if (result[pair] !== undefined) return result[pair]
  const compact = pair.replace('/', '')
  if (result[compact] !== undefined) return result[compact]

  const { base, quote } = parseSymbol(canonicalSymbol)
  const baseAliases = [base, ...(KRAKEN_LEGACY_ASSET[base] ?? [])]
  const quoteAliases = [quote, ...(KRAKEN_LEGACY_ASSET[quote] ?? [])]
  for (const b of baseAliases) {
    for (const q of quoteAliases) {
      const slash = `${b}/${q}`
      if (result[slash] !== undefined) return result[slash]
      const joined = `${b}${q}`
      if (result[joined] !== undefined) return result[joined]
    }
  }
  return undefined
}

export function parseGateBatchTickers(
  data: unknown,
  symbols: string[],
  now = Date.now(),
): { ticks: Tick[]; foundPairs: Set<string>; totalEntries: number } {
  const ticks: Tick[] = []
  const foundPairs = new Set<string>()
  if (!Array.isArray(data)) return { ticks, foundPairs, totalEntries: 0 }

  const byPair = new Map<string, string>()
  for (const sym of symbols) {
    byPair.set(toExchangeSymbol(sym, 'gate'), sym)
  }

  for (const raw of data) {
    const entry = raw as {
      currency_pair?: string
      highest_bid?: string
      lowest_ask?: string
      last?: string
    }
    if (!entry?.currency_pair) continue
    const sym = byPair.get(entry.currency_pair)
    if (!sym) continue
    foundPairs.add(entry.currency_pair)
    const bid = parseNum(entry.highest_bid)
    const ask = parseNum(entry.lowest_ask)
    const last = entry.last ? parseNum(entry.last) : null
    if (bid > 0 && ask > 0) {
      ticks.push({ exchange: 'gate', symbol: sym, bid, ask, last, tsMs: now })
    }
  }
  return { ticks, foundPairs, totalEntries: data.length }
}

export function parseBigOneBatchTickers(
  data: unknown,
  symbols: string[],
  now = Date.now(),
): { ticks: Tick[]; foundPairs: Set<string>; totalEntries: number } {
  const ticks: Tick[] = []
  const foundPairs = new Set<string>()
  const body = data as {
    code?: number
    data?: Array<{
      asset_pair_name?: string
      bid?: { price?: string }
      ask?: { price?: string }
      close?: string
    }>
  }
  if ((body?.code ?? 0) !== 0 || !Array.isArray(body?.data)) {
    return { ticks, foundPairs, totalEntries: 0 }
  }

  const byPair = new Map<string, string>()
  for (const sym of symbols) {
    byPair.set(toExchangeSymbol(sym, 'bigone'), sym)
  }

  for (const entry of body.data) {
    if (!entry?.asset_pair_name) continue
    const sym = byPair.get(entry.asset_pair_name)
    if (!sym) continue
    foundPairs.add(entry.asset_pair_name)
    const bid = parseNum(entry.bid?.price)
    const ask = parseNum(entry.ask?.price)
    const last = entry.close ? parseNum(entry.close) : null
    if (bid > 0 && ask > 0) {
      ticks.push({ exchange: 'bigone', symbol: sym, bid, ask, last, tsMs: now })
    }
  }
  return { ticks, foundPairs, totalEntries: body.data.length }
}

export function parseBybitBatchTickers(
  data: unknown,
  symbols: string[],
  now = Date.now(),
): { ticks: Tick[]; foundPairs: Set<string>; totalEntries: number } {
  const ticks: Tick[] = []
  const foundPairs = new Set<string>()
  const body = data as {
    retCode?: number
    result?: {
      list?: Array<{
        symbol?: string
        bid1Price?: string
        ask1Price?: string
        lastPrice?: string
      }>
    }
  }
  if (body?.retCode !== 0 || !Array.isArray(body?.result?.list)) {
    return { ticks, foundPairs, totalEntries: 0 }
  }

  const byPair = new Map<string, string>()
  for (const sym of symbols) {
    byPair.set(toExchangeSymbol(sym, 'bybit'), sym)
  }

  for (const entry of body.result.list) {
    if (!entry?.symbol) continue
    const sym = byPair.get(entry.symbol)
    if (!sym) continue
    foundPairs.add(entry.symbol)
    const bid = parseNum(entry.bid1Price)
    const ask = parseNum(entry.ask1Price)
    const last = entry.lastPrice ? parseNum(entry.lastPrice) : null
    if (bid > 0 && ask > 0) {
      ticks.push({ exchange: 'bybit', symbol: sym, bid, ask, last, tsMs: now })
    }
  }
  return { ticks, foundPairs, totalEntries: body.result.list.length }
}

/** Bounded TTL cache for unlisted pairs so memory never grows unboundedly. */
class MissingCache {
  private map = new Map<string, number>()

  has(key: string): boolean {
    const ts = this.map.get(key)
    if (ts === undefined) return false
    if (Date.now() - ts < MISSING_TTL_MS) return true
    this.map.delete(key)
    return false
  }

  mark(key: string): void {
    const now = Date.now()
    if (this.map.size >= MAX_MISSING_ENTRIES) {
      for (const [k, ts] of this.map.entries()) {
        if (now - ts >= MISSING_TTL_MS) this.map.delete(k)
      }
      if (this.map.size >= MAX_MISSING_ENTRIES) {
        const oldest = this.map.keys().next().value
        if (oldest !== undefined) this.map.delete(oldest)
      }
    }
    this.map.set(key, now)
  }
}

class KrakenConnector implements ExchangeConnector {
  readonly name = 'kraken'
  private missing = new MissingCache()
  private backoff = new VenueBackoff()

  getHealth(): VenueHealth {
    return this.backoff.toHealth(this.name)
  }

  async getTickers(symbols: string[]): Promise<Tick[]> {
    const valid = symbols.filter((s) => !this.missing.has(toExchangeSymbol(s, this.name)))
    if (valid.length === 0) return []
    const pairs = valid.map((s) => toExchangeSymbol(s, this.name))
    try {
      return await runWithBackoff(this.name, this.backoff, async () => {
        const { data } = await fetchJson(
          `https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(pairs.join(','))}`,
        )
        const obj = data as {
          error?: string[]
          result?: Record<string, { a?: string[]; b?: string[]; c?: string[] }>
        }
        if (obj.error && obj.error.length > 0) {
          // Fallback to per-symbol when one pair in the batch is unknown
          const settled = await Promise.allSettled(valid.map((s) => this.getTicker(s)))
          return settled
            .filter((r): r is PromiseFulfilledResult<Tick> => r.status === 'fulfilled')
            .map((r) => r.value)
        }
        const result = obj.result ?? {}
        const now = Date.now()
        const ticks: Tick[] = []
        for (const sym of valid) {
          const entry = findKrakenEntry(result, sym)
          if (!entry) continue
          const ask = parseNum(entry.a?.[0])
          const bid = parseNum(entry.b?.[0])
          const last = parseNum(entry.c?.[0]) || null
          if (bid > 0 && ask > 0) {
            ticks.push({ exchange: this.name, symbol: sym, bid, ask, last, tsMs: now })
          }
        }
        return ticks
      })
    } catch (err) {
      if (err instanceof VenueUnavailableError) throw err
      const settled = await Promise.allSettled(valid.map((s) => this.getTicker(s)))
      return settled
        .filter((r): r is PromiseFulfilledResult<Tick> => r.status === 'fulfilled')
        .map((r) => r.value)
    }
  }

  async getTicker(symbol: string): Promise<Tick> {
    const pair = toExchangeSymbol(symbol, this.name)
    if (this.missing.has(pair)) {
      throw new VenueUnavailableError(`pair ${pair} not listed on kraken`)
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      const { data } = await fetchJson(
        `https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(pair)}`,
      )
      const obj = data as {
        error?: string[]
        result?: Record<string, { a?: string[]; b?: string[]; c?: string[] }>
      }
      if (obj.error && obj.error.length > 0) {
        if (obj.error.some((e) => e.toLowerCase().includes('unknown asset pair'))) {
          this.missing.mark(pair)
          throw new VenueUnavailableError(`pair ${pair} not listed on kraken`)
        }
        throw new Error(`Kraken error: ${obj.error.join(', ')}`)
      }
      const result = obj.result ?? {}
      const entry = findKrakenEntry(result, symbol)
      if (!entry) throw new Error(`no ticker data for ${pair}`)
      const ask = parseNum(entry.a?.[0])
      const bid = parseNum(entry.b?.[0])
      const last = parseNum(entry.c?.[0]) || null
      if (bid <= 0 || ask <= 0) throw new Error(`invalid quote for ${pair}`)
      return { exchange: this.name, symbol, bid, ask, last, tsMs: Date.now() }
    })
  }

  async getOrderbook(symbol: string, depth = 5): Promise<OrderBook> {
    const pair = toExchangeSymbol(symbol, this.name)
    if (this.missing.has(pair)) {
      throw new VenueUnavailableError(`pair ${pair} not listed on kraken`)
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      const { data } = await fetchJson(
        `https://api.kraken.com/0/public/Depth?pair=${encodeURIComponent(pair)}&count=${depth}`,
      )
      const obj = data as { result?: Record<string, { bids?: unknown[]; asks?: unknown[] }> }
      const result = obj.result ?? {}
      const entry = findKrakenEntry(result, symbol)
      if (!entry) throw new Error(`no orderbook for ${pair}`)
      return {
        exchange: this.name,
        symbol,
        bids: parseLevels(entry.bids, depth),
        asks: parseLevels(entry.asks, depth),
      }
    })
  }
}

class GateConnector implements ExchangeConnector {
  readonly name = 'gate'
  private missing = new MissingCache()
  private backoff = new VenueBackoff()

  getHealth(): VenueHealth {
    return this.backoff.toHealth(this.name)
  }

  async getTickers(symbols: string[]): Promise<Tick[]> {
    const valid = symbols.filter((s) => !this.missing.has(toExchangeSymbol(s, this.name)))
    if (valid.length === 0) return []
    if (valid.length === 1) {
      try {
        return [await this.getTicker(valid[0])]
      } catch (err) {
        if (err instanceof VenueUnavailableError) return []
        throw err
      }
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      const { data } = await fetchJson('https://api.gateio.ws/api/v4/spot/tickers')
      const { ticks, foundPairs, totalEntries } = parseGateBatchTickers(data, valid)
      if (totalEntries > 50) {
        for (const sym of valid) {
          const pair = toExchangeSymbol(sym, this.name)
          if (!foundPairs.has(pair)) this.missing.mark(pair)
        }
      }
      return ticks
    })
  }

  async getTicker(symbol: string): Promise<Tick> {
    const pair = toExchangeSymbol(symbol, this.name)
    if (this.missing.has(pair)) {
      throw new VenueUnavailableError(`pair ${pair} not listed on gate`)
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      try {
        const { data } = await fetchJson(
          `https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${encodeURIComponent(pair)}`,
        )
        if (!Array.isArray(data) || data.length === 0) {
          this.missing.mark(pair)
          throw new VenueUnavailableError(`pair ${pair} not listed on gate`)
        }
        const entry = data[0] as { highest_bid?: string; lowest_ask?: string; last?: string }
        const bid = parseNum(entry.highest_bid)
        const ask = parseNum(entry.lowest_ask)
        const last = entry.last ? parseNum(entry.last) : null
        if (bid <= 0 || ask <= 0) throw new Error(`no bid/ask for ${pair}`)
        return { exchange: this.name, symbol, bid, ask, last, tsMs: Date.now() }
      } catch (err) {
        if (err instanceof ExchangeFetchError && (err.status === 400 || err.status === 404)) {
          this.missing.mark(pair)
          throw new VenueUnavailableError(`pair ${pair} not listed on gate`)
        }
        throw err
      }
    })
  }

  async getOrderbook(symbol: string, depth = 5): Promise<OrderBook> {
    const pair = toExchangeSymbol(symbol, this.name)
    if (this.missing.has(pair)) {
      throw new VenueUnavailableError(`pair ${pair} not listed on gate`)
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      const { data } = await fetchJson(
        `https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${encodeURIComponent(pair)}&limit=${depth}&with_id=false`,
      )
      const obj = data as { bids?: unknown[]; asks?: unknown[] }
      return {
        exchange: this.name,
        symbol,
        bids: parseLevels(obj.bids, depth),
        asks: parseLevels(obj.asks, depth),
      }
    })
  }
}

class LBankConnector implements ExchangeConnector {
  readonly name = 'lbank'
  private missing = new MissingCache()
  private backoff = new VenueBackoff()

  getHealth(): VenueHealth {
    return this.backoff.toHealth(this.name)
  }

  async getTicker(symbol: string): Promise<Tick> {
    const book = await this.getOrderbook(symbol, 1)
    if (book.bids.length === 0 || book.asks.length === 0) {
      throw new Error(`empty LBank book for ${symbol}`)
    }
    const bid = book.bids[0].price
    const ask = book.asks[0].price
    return {
      exchange: this.name,
      symbol,
      bid,
      ask,
      last: (bid + ask) / 2,
      tsMs: Date.now(),
    }
  }

  async getOrderbook(symbol: string, depth = 5): Promise<OrderBook> {
    const pair = toExchangeSymbol(symbol, this.name)
    if (this.missing.has(pair)) {
      throw new VenueUnavailableError(`pair ${pair} not listed on lbank`)
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      try {
        const { data } = await fetchJson(
          `https://api.lbkex.com/v2/depth.do?symbol=${encodeURIComponent(pair)}&size=${depth}`,
          { 'User-Agent': BROWSER_UA },
        )
        const body = data as {
          result?: string | boolean
          data?: { bids?: unknown[]; asks?: unknown[] }
          msg?: string
        }
        if (String(body.result ?? 'true').toLowerCase() !== 'true') {
          this.missing.mark(pair)
          throw new VenueUnavailableError(`pair ${pair} not listed on lbank`)
        }
        return {
          exchange: this.name,
          symbol,
          bids: parseLevels(body.data?.bids, depth),
          asks: parseLevels(body.data?.asks, depth),
        }
      } catch (err) {
        if (err instanceof ExchangeFetchError) {
          if (err.status === 404) {
            this.missing.mark(pair)
            throw new VenueUnavailableError(`pair ${pair} not listed on lbank`)
          }
          if (err.status === 403 || err.isNonJson) {
            this.backoff.recordHardBlock()
            throw new VenueUnavailableError('LBank temporarily gated')
          }
        }
        throw err
      }
    })
  }
}

class BigOneConnector implements ExchangeConnector {
  readonly name = 'bigone'
  private missing = new MissingCache()
  private backoff = new VenueBackoff()

  getHealth(): VenueHealth {
    return this.backoff.toHealth(this.name)
  }

  async getTickers(symbols: string[]): Promise<Tick[]> {
    const valid = symbols.filter((s) => !this.missing.has(toExchangeSymbol(s, this.name)))
    if (valid.length === 0) return []
    if (valid.length === 1) {
      try {
        return [await this.getTicker(valid[0])]
      } catch (err) {
        if (err instanceof VenueUnavailableError) return []
        throw err
      }
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      const { data } = await fetchJson('https://big.one/api/v3/asset_pairs/tickers')
      const { ticks, foundPairs, totalEntries } = parseBigOneBatchTickers(data, valid)
      if (totalEntries > 50) {
        for (const sym of valid) {
          const pair = toExchangeSymbol(sym, this.name)
          if (!foundPairs.has(pair)) this.missing.mark(pair)
        }
      }
      return ticks
    })
  }

  async getTicker(symbol: string): Promise<Tick> {
    const pair = toExchangeSymbol(symbol, this.name)
    if (this.missing.has(pair)) {
      throw new VenueUnavailableError(`pair ${pair} not listed on bigone`)
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      try {
        const { data } = await fetchJson(
          `https://big.one/api/v3/asset_pairs/${encodeURIComponent(pair)}/ticker`,
        )
        const body = data as {
          code?: number
          data?: { bid?: { price?: string }; ask?: { price?: string }; close?: string }
        }
        if ((body.code ?? 0) !== 0) {
          this.missing.mark(pair)
          throw new VenueUnavailableError(`pair ${pair} not listed on bigone`)
        }
        const bid = parseNum(body.data?.bid?.price)
        const ask = parseNum(body.data?.ask?.price)
        const last = body.data?.close ? parseNum(body.data.close) : null
        if (bid <= 0 || ask <= 0) throw new Error(`no bid/ask for ${pair}`)
        return { exchange: this.name, symbol, bid, ask, last, tsMs: Date.now() }
      } catch (err) {
        if (err instanceof ExchangeFetchError && err.status === 404) {
          this.missing.mark(pair)
          throw new VenueUnavailableError(`pair ${pair} not listed on bigone`)
        }
        throw err
      }
    })
  }

  async getOrderbook(symbol: string, depth = 5): Promise<OrderBook> {
    const pair = toExchangeSymbol(symbol, this.name)
    if (this.missing.has(pair)) {
      throw new VenueUnavailableError(`pair ${pair} not listed on bigone`)
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      const { data } = await fetchJson(
        `https://big.one/api/v3/asset_pairs/${encodeURIComponent(pair)}/depth?limit=${depth}`,
      )
      const body = data as {
        code?: number
        data?: {
          bids?: Array<{ price: string; quantity: string }>
          asks?: Array<{ price: string; quantity: string }>
        }
      }
      if ((body.code ?? 0) !== 0) {
        throw new Error(`BigONE depth error code ${body.code}`)
      }
      const mapLevels = (arr?: Array<{ price: string; quantity: string }>): OrderBookLevel[] =>
        (arr ?? [])
          .slice(0, depth)
          .map((e) => ({ price: parseNum(e.price), size: parseNum(e.quantity) }))
          .filter((l) => l.price > 0 && l.size > 0)
      return {
        exchange: this.name,
        symbol,
        bids: mapLevels(body.data?.bids),
        asks: mapLevels(body.data?.asks),
      }
    })
  }
}

class SafeTradeConnector implements ExchangeConnector {
  readonly name = 'safetrade'
  private backoff = new VenueBackoff()
  private missing = new MissingCache()

  getHealth(): VenueHealth {
    return this.backoff.toHealth(this.name)
  }

  async getTicker(symbol: string): Promise<Tick> {
    const market = toExchangeSymbol(symbol, this.name)
    if (this.missing.has(market)) {
      throw new VenueUnavailableError(`market ${market} not listed on safetrade`)
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      try {
        const { data } = await fetchJson(
          `https://safe.trade/api/v2/peatio/public/markets/${encodeURIComponent(market)}/tickers`,
          { 'User-Agent': BROWSER_UA },
        )
        const ticker = (data as { ticker?: { sell?: string; buy?: string; last?: string } }).ticker
        if (!ticker) throw new Error(`no ticker data for ${market}`)
        const bid = parseNum(ticker.sell)
        const ask = parseNum(ticker.buy)
        const last = ticker.last ? parseNum(ticker.last) : null
        if (bid <= 0 || ask <= 0) throw new Error(`empty quote for ${market}`)
        return { exchange: this.name, symbol, bid, ask, last, tsMs: Date.now() }
      } catch (err) {
        if (err instanceof ExchangeFetchError) {
          if (err.status === 404) {
            this.missing.mark(market)
            throw new VenueUnavailableError(`market ${market} not listed on safetrade`)
          }
          // Back off both on HTTP 403/503 and on HTTP 200 Cloudflare HTML challenge pages
          if (err.status === 403 || err.status === 503 || err.isNonJson) {
            this.backoff.recordHardBlock()
            throw new VenueUnavailableError('SafeTrade temporarily gated')
          }
        }
        throw err
      }
    })
  }

  async getOrderbook(symbol: string, depth = 5): Promise<OrderBook> {
    const market = toExchangeSymbol(symbol, this.name)
    return runWithBackoff(this.name, this.backoff, async () => {
      try {
        const { data } = await fetchJson(
          `https://safe.trade/api/v2/peatio/public/markets/${encodeURIComponent(market)}/depth?limit=${depth}`,
          { 'User-Agent': BROWSER_UA },
        )
        const obj = data as { bids?: unknown[]; asks?: unknown[] }
        return {
          exchange: this.name,
          symbol,
          bids: parseLevels(obj.bids, depth),
          asks: parseLevels(obj.asks, depth),
        }
      } catch (err) {
        if (err instanceof ExchangeFetchError && (err.status === 403 || err.status === 503 || err.isNonJson)) {
          this.backoff.recordHardBlock()
          throw new VenueUnavailableError('SafeTrade temporarily gated')
        }
        throw err
      }
    })
  }
}

class BybitConnector implements ExchangeConnector {
  readonly name = 'bybit'
  private backoff = new VenueBackoff()
  private missing = new MissingCache()

  getHealth(): VenueHealth {
    return this.backoff.toHealth(this.name)
  }

  async getTickers(symbols: string[]): Promise<Tick[]> {
    const valid = symbols.filter((s) => !this.missing.has(toExchangeSymbol(s, this.name)))
    if (valid.length === 0) return []
    return runWithBackoff(this.name, this.backoff, async () => {
      try {
        const { data } = await fetchJson('https://api.bybit.com/v5/market/tickers?category=spot')
        const { ticks, foundPairs, totalEntries } = parseBybitBatchTickers(data, valid)
        if (totalEntries > 50) {
          for (const sym of valid) {
            const pair = toExchangeSymbol(sym, this.name)
            if (!foundPairs.has(pair)) this.missing.mark(pair)
          }
        }
        return ticks
      } catch (err) {
        if (err instanceof ExchangeFetchError && (err.status === 403 || err.isNonJson)) {
          this.backoff.recordHardBlock()
          throw new VenueUnavailableError('Bybit temporarily geo-blocked')
        }
        throw err
      }
    })
  }

  async getTicker(symbol: string): Promise<Tick> {
    const pair = toExchangeSymbol(symbol, this.name)
    if (this.missing.has(pair)) {
      throw new VenueUnavailableError(`pair ${pair} not listed on bybit`)
    }
    return runWithBackoff(this.name, this.backoff, async () => {
      try {
        const { data } = await fetchJson(
          `https://api.bybit.com/v5/market/tickers?category=spot&symbol=${encodeURIComponent(pair)}`,
        )
        const body = data as {
          retCode?: number
          retMsg?: string
          result?: { list?: Array<{ bid1Price?: string; ask1Price?: string; lastPrice?: string }> }
        }
        if (body.retCode !== 0) {
          if (body.retCode === 10001) {
            this.missing.mark(pair)
            throw new VenueUnavailableError(`pair ${pair} not listed on bybit`)
          }
          throw new Error(`Bybit error ${body.retCode}: ${body.retMsg ?? 'unknown'}`)
        }
        const entry = body.result?.list?.[0]
        if (!entry) throw new Error(`no ticker for ${pair}`)
        const bid = parseNum(entry.bid1Price)
        const ask = parseNum(entry.ask1Price)
        const last = entry.lastPrice ? parseNum(entry.lastPrice) : null
        if (bid <= 0 || ask <= 0) throw new Error(`empty book on Bybit for ${pair}`)
        return { exchange: this.name, symbol, bid, ask, last, tsMs: Date.now() }
      } catch (err) {
        if (err instanceof ExchangeFetchError && (err.status === 403 || err.isNonJson)) {
          this.backoff.recordHardBlock()
          throw new VenueUnavailableError('Bybit temporarily geo-blocked')
        }
        throw err
      }
    })
  }

  async getOrderbook(symbol: string, depth = 5): Promise<OrderBook> {
    const pair = toExchangeSymbol(symbol, this.name)
    return runWithBackoff(this.name, this.backoff, async () => {
      try {
        const { data } = await fetchJson(
          `https://api.bybit.com/v5/market/orderbook?category=spot&symbol=${encodeURIComponent(pair)}&limit=${depth}`,
        )
        const body = data as {
          retCode?: number
          result?: { b?: unknown[]; a?: unknown[] }
        }
        if (body.retCode !== 0) throw new Error(`Bybit orderbook error ${body.retCode}`)
        return {
          exchange: this.name,
          symbol,
          bids: parseLevels(body.result?.b, depth),
          asks: parseLevels(body.result?.a, depth),
        }
      } catch (err) {
        if (err instanceof ExchangeFetchError && (err.status === 403 || err.isNonJson)) {
          this.backoff.recordHardBlock()
          throw new VenueUnavailableError('Bybit temporarily geo-blocked')
        }
        throw err
      }
    })
  }
}

export function buildConnectors(exchanges: string[]): Record<string, ExchangeConnector> {
  const factories: Record<string, () => ExchangeConnector> = {
    kraken: () => new KrakenConnector(),
    gate: () => new GateConnector(),
    safetrade: () => new SafeTradeConnector(),
    lbank: () => new LBankConnector(),
    bigone: () => new BigOneConnector(),
    bybit: () => new BybitConnector(),
  }
  const out: Record<string, ExchangeConnector> = {}
  for (const name of exchanges) {
    const fn = factories[name]
    if (fn) out[name] = fn()
  }
  return out
}

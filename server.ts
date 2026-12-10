import crypto from 'node:crypto'
import express, { type NextFunction, type Request, type Response } from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { createDefaultPresets, createDefaultSettings } from './server/config.ts'
import { buildConnectors } from './server/exchanges.ts'
import { PaperEngine } from './server/paper.ts'
import { MarketPipeline } from './server/scanner.ts'
import { normalizeSymbol } from './server/symbols.ts'
import type { PresetRecord, SpreadResult } from './server/types.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FRONTEND_DIR = path.resolve(__dirname, 'frontend')
const FRONTEND_DIST = path.resolve(FRONTEND_DIR, 'dist')

const MAX_SYMBOLS = 30
const MAX_PRESETS = 30
const MAX_MUTATIONS_PER_MIN = 120
const RATE_WINDOW_MS = 60_000
const MAX_RATE_IPS = 1024
const PRESET_NAME_RE = /^[A-Za-z0-9._ -]{1,64}$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const ALLOWED_PRESET_KEYS = new Set([
  'threshold_bps',
  'rebalance_min_fraction',
  'trade_notional',
  'notional_abs',
  'notional_pct',
  'auto_rebalance',
  'rebalance_cost_bps',
  'buffer_trades',
  'target_trades',
  'fee_ceiling_enabled',
  'max_fee_to_margin',
  'min_trade_quote',
  'stop_pnl_loss',
  'liquidity_depth',
  'cooldown',
  'enabled',
  'capital',
  'base_seed_quote',
  'orderbook_depth',
  'poll_interval',
  'stale_after',
  'stale_max_penalty',
  'spread_decay_per_second',
  'execution_latency_ms',
  'round_trip_spread',
  'maker_fees',
  'taker_fees',
])

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

interface NumBounds {
  min?: number
  max?: number
  gt?: number
}

export function parseFiniteNum(
  raw: unknown,
  fieldName: string,
  bounds?: NumBounds,
): number {
  let n: number
  if (typeof raw === 'number') {
    n = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') {
      throw new Error(`invalid ${fieldName}`)
    }
    n = Number(trimmed)
  } else {
    throw new Error(`invalid ${fieldName}`)
  }

  if (!Number.isFinite(n)) {
    throw new Error(`invalid ${fieldName}`)
  }
  if (bounds?.gt !== undefined && !(n > bounds.gt)) {
    throw new Error(`${fieldName} must be > ${bounds.gt}`)
  }
  if (bounds?.min !== undefined && n < bounds.min) {
    throw new Error(`${fieldName} must be >= ${bounds.min}`)
  }
  if (bounds?.max !== undefined && n > bounds.max) {
    throw new Error(`${fieldName} must be <= ${bounds.max}`)
  }
  return n
}

function parseBoolStrict(raw: unknown, fieldName: string): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(s)) return true
    if (['false', '0', 'no', 'off'].includes(s)) return false
  }
  throw new Error(`invalid boolean for ${fieldName}`)
}

function parseFeeMapStrict(
  raw: unknown,
  fieldName: string,
  allowedExchanges: Set<string>,
): Record<string, number> | undefined {
  if (raw === undefined || raw === null) return undefined
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    try {
      obj = JSON.parse(trimmed) as unknown
    } catch {
      throw new Error(`invalid JSON for ${fieldName}`)
    }
  }
  if (!isPlainObject(obj)) {
    throw new Error(`invalid object for ${fieldName}`)
  }
  const out: Record<string, number> = {}
  for (const [ex, val] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(ex) || !allowedExchanges.has(ex)) {
      throw new Error(`unknown exchange '${ex}' in ${fieldName}`)
    }
    out[ex] = parseFiniteNum(val, `${fieldName}.${ex}`, { min: 0, max: 0.5 })
  }
  return out
}

function validatePresetName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('preset name must be a string')
  }
  const name = raw.trim()
  if (!name || !PRESET_NAME_RE.test(name) || name.includes('..')) {
    throw new Error('preset name must be 1-64 chars (letters, digits, spaces, ., _, -)')
  }
  return name
}

function sanitizePresetSettings(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new Error('preset settings must be a JSON object')
  }
  const entries = Object.entries(raw)
  if (entries.length === 0) {
    throw new Error('preset settings are empty')
  }
  const clean: Record<string, string> = {}
  for (const [k, v] of entries) {
    if (FORBIDDEN_KEYS.has(k) || !ALLOWED_PRESET_KEYS.has(k)) {
      throw new Error(`unsupported preset setting '${k}'`)
    }
    if (v === undefined || v === null) continue
    const str = typeof v === 'string' ? v : JSON.stringify(v)
    if (str.length > 1024) {
      throw new Error(`preset setting '${k}' exceeds max length`)
    }
    clean[k] = str
  }
  if (Object.keys(clean).length === 0) {
    throw new Error('preset settings are empty')
  }
  return clean
}

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function serializeSpread(r: SpreadResult) {
  return {
    symbol: r.symbol,
    buy_exchange: r.buy_exchange,
    sell_exchange: r.sell_exchange,
    buy_price: String(r.buy_price),
    sell_price: String(r.sell_price),
    gross_spread: String(r.gross_spread),
    total_fees: String(r.total_fees),
    slippage: String(r.slippage),
    decay: String(r.decay),
    stale_penalty: String(r.stale_penalty),
    net_spread: String(r.net_spread),
    net_bps: String(r.net_bps),
    round_trip_cost: String(r.round_trip_cost),
    round_trip: r.round_trip,
    fillable_quote: r.fillable_quote !== null ? String(r.fillable_quote) : null,
    ts: r.ts,
  }
}

export interface ApiAppOptions {
  apiToken?: string
  rateLimitPerMin?: number
  trustProxy?: boolean | number | string
}

function resolveTrustProxy(raw: boolean | number | string | undefined): boolean | number | undefined {
  if (typeof raw === 'boolean' || typeof raw === 'number') return raw
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase()
    if (!v || v === 'false' || v === '0') return false
    if (v === 'true') return true
    const n = Number(v)
    if (Number.isInteger(n) && n > 0) return n
  }
  return undefined
}

export function createApiApp(opts: ApiAppOptions = {}) {
  const settings = createDefaultSettings()
  const allowedExchanges = new Set(settings.exchanges)
  const connectors = buildConnectors(settings.exchanges)
  const paper = new PaperEngine(settings)
  const pipeline = new MarketPipeline(settings, connectors, paper)
  const presets: PresetRecord[] = createDefaultPresets()

  const apiToken = (opts.apiToken ?? '').trim()
  const rateLimitMax = opts.rateLimitPerMin ?? MAX_MUTATIONS_PER_MIN
  const mutationHits = new Map<string, number[]>()

  const app = express()
  const trustProxy = resolveTrustProxy(opts.trustProxy ?? process.env.TRUST_PROXY)
  if (trustProxy !== undefined) {
    app.set('trust proxy', trustProxy)
  }

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none')
    next()
  })

  app.use(express.json({ limit: '64kb' }))

  // Protect mutating /api/* routes: Same-Origin check, optional Bearer token, and per-IP rate limit
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next()
      return
    }

    // 1. Same-Origin verification when browser sends Origin header
    const originHeader = req.headers.origin
    if (typeof originHeader === 'string' && originHeader.length > 0) {
      try {
        const originHost = new URL(originHeader).host.toLowerCase()
        const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string'
          ? req.headers['x-forwarded-host'].split(',')[0].trim().toLowerCase()
          : ''
        const reqHost = (forwardedHost || req.headers.host || '').toLowerCase()
        if (reqHost && originHost !== reqHost) {
          res.status(403).json({ detail: 'cross-origin request blocked' })
          return
        }
      } catch {
        res.status(403).json({ detail: 'invalid Origin header' })
        return
      }
    }

    // 2. Optional Bearer token guard when ARBITRAGE_API_TOKEN is configured
    if (apiToken) {
      const auth = req.headers.authorization ?? ''
      const provided = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      if (!provided || !timingSafeTokenEqual(provided, apiToken)) {
        res.status(401).json({ detail: 'unauthorized' })
        return
      }
    }

    // 3. Sliding-window per-IP rate limit
    const ip = req.ip || req.socket.remoteAddress || 'unknown'
    const now = Date.now()
    const cutoff = now - RATE_WINDOW_MS
    const hits = (mutationHits.get(ip) ?? []).filter((ts) => ts > cutoff)
    if (hits.length >= rateLimitMax) {
      mutationHits.set(ip, hits)
      res.status(429).json({ detail: 'rate limit exceeded' })
      return
    }
    hits.push(now)
    mutationHits.set(ip, hits)
    if (mutationHits.size > MAX_RATE_IPS) {
      for (const [k, list] of mutationHits.entries()) {
        if (list.every((ts) => ts <= cutoff)) mutationHits.delete(k)
      }
      while (mutationHits.size > MAX_RATE_IPS) {
        const oldest = mutationHits.keys().next().value
        if (oldest === undefined) break
        mutationHits.delete(oldest)
      }
    }

    next()
  })

  function serializeBalances(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {}
    for (const [ex, assets] of Object.entries(paper.balances())) {
      out[ex] = {}
      for (const [asset, amt] of Object.entries(assets)) {
        out[ex][asset] = String(amt)
      }
    }
    return out
  }

  function serializeFeeMap(map: Record<string, number>): Record<string, string> {
    const out: Record<string, string> = {}
    for (const ex of settings.exchanges) {
      out[ex] = String(map[ex] ?? 0.001)
    }
    return out
  }

  function serializeWithdrawalFees(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {}
    for (const [ex, assets] of Object.entries(paper.withdrawalFees)) {
      out[ex] = {}
      for (const [a, v] of Object.entries(assets)) {
        out[ex][a] = String(v)
      }
    }
    return out
  }

  function applySettingsPatch(body: Record<string, unknown>): void {
    if (!isPlainObject(body)) {
      throw new Error('request body must be a JSON object')
    }

    // Validate all supplied fields first so a single invalid field never partially mutates state
    const ops: Array<() => void> = []

    if (body.threshold_bps !== undefined && body.threshold_bps !== null) {
      const val = parseFiniteNum(body.threshold_bps, 'threshold_bps', { min: 0, max: 100_000 })
      ops.push(() => {
        settings.net_bps_threshold = val
        paper.thresholdBps = val
      })
    }

    if (body.rebalance_min_fraction !== undefined && body.rebalance_min_fraction !== null) {
      const val = parseFiniteNum(body.rebalance_min_fraction, 'rebalance_min_fraction', {
        min: 0,
        max: 1,
      })
      ops.push(() => {
        paper.minFraction = val
      })
    }

    if (body.trade_notional !== undefined && body.trade_notional !== null) {
      const val = parseFiniteNum(body.trade_notional, 'trade_notional', { gt: 0, max: 1e9 })
      ops.push(() => {
        paper.notionalAbs = val
        paper.notionalPct = null
        paper.resolveNotional()
      })
    }

    if (body.notional_abs !== undefined && body.notional_abs !== null) {
      const val = parseFiniteNum(body.notional_abs, 'notional_abs', { gt: 0, max: 1e9 })
      ops.push(() => {
        paper.notionalAbs = val
        paper.resolveNotional()
      })
    }

    if (body.notional_pct !== undefined && body.notional_pct !== null) {
      if (typeof body.notional_pct === 'string' && body.notional_pct.trim() === '') {
        ops.push(() => {
          paper.notionalPct = null
          paper.resolveNotional()
        })
      } else {
        const val = parseFiniteNum(body.notional_pct, 'notional_pct', { gt: 0, max: 0.5 })
        ops.push(() => {
          paper.notionalPct = val
          paper.resolveNotional()
        })
      }
    }

    if (body.auto_rebalance !== undefined && body.auto_rebalance !== null) {
      const b = parseBoolStrict(body.auto_rebalance, 'auto_rebalance')
      ops.push(() => {
        paper.autoRebalance = b
      })
    }

    if (body.rebalance_cost_bps !== undefined && body.rebalance_cost_bps !== null) {
      const val = parseFiniteNum(body.rebalance_cost_bps, 'rebalance_cost_bps', {
        min: 0,
        max: 100_000,
      })
      ops.push(() => {
        paper.rebalanceCostBps = val
      })
    }

    // Validate buffer_trades and target_trades together when either is supplied
    const hasBuffer = body.buffer_trades !== undefined && body.buffer_trades !== null
    const hasTarget = body.target_trades !== undefined && body.target_trades !== null
    if (hasBuffer || hasTarget) {
      const nextBuffer = hasBuffer
        ? parseFiniteNum(body.buffer_trades, 'buffer_trades', { gt: 0, max: 1000 })
        : paper.bufferTrades
      const nextTarget = hasTarget
        ? parseFiniteNum(body.target_trades, 'target_trades', { gt: 0, max: 1000 })
        : paper.targetTrades
      if (nextBuffer >= nextTarget) {
        throw new Error(`buffer_trades (${nextBuffer}) must be < target_trades (${nextTarget})`)
      }
      ops.push(() => {
        paper.bufferTrades = nextBuffer
        paper.targetTrades = nextTarget
      })
    }

    if (body.fee_ceiling_enabled !== undefined && body.fee_ceiling_enabled !== null) {
      const b = parseBoolStrict(body.fee_ceiling_enabled, 'fee_ceiling_enabled')
      ops.push(() => {
        paper.feeCeilingEnabled = b
      })
    }

    if (body.max_fee_to_margin !== undefined && body.max_fee_to_margin !== null) {
      const val = parseFiniteNum(body.max_fee_to_margin, 'max_fee_to_margin', {
        gt: 0,
        max: 1000,
      })
      ops.push(() => {
        paper.maxFeeToMargin = val
      })
    }

    if (body.min_trade_quote !== undefined && body.min_trade_quote !== null) {
      const val = parseFiniteNum(body.min_trade_quote, 'min_trade_quote', { min: 0, max: 1e9 })
      ops.push(() => {
        paper.minTradeQuote = val
      })
    }

    if (body.stop_pnl_loss !== undefined && body.stop_pnl_loss !== null) {
      if (typeof body.stop_pnl_loss === 'string' && body.stop_pnl_loss.trim() === '') {
        ops.push(() => {
          paper.stopPnlLoss = null
          settings.paper_stop_pnl_loss = null
        })
      } else {
        const val = parseFiniteNum(body.stop_pnl_loss, 'stop_pnl_loss', { min: 0, max: 1e9 })
        ops.push(() => {
          paper.stopPnlLoss = val === 0 ? null : val
          settings.paper_stop_pnl_loss = val === 0 ? null : val
        })
      }
    }

    if (body.liquidity_depth !== undefined && body.liquidity_depth !== null) {
      const val = parseFiniteNum(body.liquidity_depth, 'liquidity_depth', { min: 1, max: 100 })
      ops.push(() => {
        paper.liquidityDepth = Math.floor(val)
      })
    }

    if (body.cooldown !== undefined && body.cooldown !== null) {
      const val = parseFiniteNum(body.cooldown, 'cooldown', { min: 0, max: 86_400 })
      ops.push(() => {
        paper.cooldown = val
      })
    }

    if (body.enabled !== undefined && body.enabled !== null) {
      const b = parseBoolStrict(body.enabled, 'enabled')
      ops.push(() => {
        paper.enabled = b
      })
    }

    if (body.capital !== undefined && body.capital !== null) {
      const val = parseFiniteNum(body.capital, 'capital', { gt: 0, max: 1e9 })
      const syncBaseSeed = body.base_seed_quote === undefined || body.base_seed_quote === null
      ops.push(() => {
        settings.paper_starting_quote = val
        paper.capital = val
        paper.resolveNotional()
        if (syncBaseSeed) {
          settings.paper_base_seed_quote = val
          paper.baseSeedQuote = val
        }
      })
    }

    if (body.base_seed_quote !== undefined && body.base_seed_quote !== null) {
      const val = parseFiniteNum(body.base_seed_quote, 'base_seed_quote', { gt: 0, max: 1e9 })
      ops.push(() => {
        settings.paper_base_seed_quote = val
        paper.baseSeedQuote = val
      })
    }

    if (body.orderbook_depth !== undefined && body.orderbook_depth !== null) {
      const val = parseFiniteNum(body.orderbook_depth, 'orderbook_depth', { min: 1, max: 100 })
      ops.push(() => {
        settings.orderbook_depth = Math.floor(val)
      })
    }

    if (body.poll_interval !== undefined && body.poll_interval !== null) {
      const val = parseFiniteNum(body.poll_interval, 'poll_interval', { min: 0.5, max: 3600 })
      ops.push(() => {
        settings.poll_interval = val
      })
    }

    if (body.stale_after !== undefined && body.stale_after !== null) {
      const val = parseFiniteNum(body.stale_after, 'stale_after', { min: 1, max: 86_400 })
      ops.push(() => {
        settings.stale_after = val
      })
    }

    if (body.stale_max_penalty !== undefined && body.stale_max_penalty !== null) {
      const val = parseFiniteNum(body.stale_max_penalty, 'stale_max_penalty', { min: 0, max: 1 })
      ops.push(() => {
        settings.stale_max_penalty = val
      })
    }

    if (body.spread_decay_per_second !== undefined && body.spread_decay_per_second !== null) {
      const val = parseFiniteNum(body.spread_decay_per_second, 'spread_decay_per_second', {
        min: 0,
        max: 10,
      })
      ops.push(() => {
        settings.spread_decay_per_second = val
      })
    }

    if (body.execution_latency_ms !== undefined && body.execution_latency_ms !== null) {
      const val = parseFiniteNum(body.execution_latency_ms, 'execution_latency_ms', {
        min: 0,
        max: 60_000,
      })
      ops.push(() => {
        settings.execution_latency_ms = Math.floor(val)
      })
    }

    if (body.round_trip_spread !== undefined && body.round_trip_spread !== null) {
      const b = parseBoolStrict(body.round_trip_spread, 'round_trip_spread')
      ops.push(() => {
        settings.round_trip_spread = b
      })
    }

    const makerFees = parseFeeMapStrict(body.maker_fees, 'maker_fees', allowedExchanges)
    if (makerFees) {
      ops.push(() => {
        for (const [ex, val] of Object.entries(makerFees)) {
          settings.maker_fees[ex] = val
        }
      })
    }

    const takerFees = parseFeeMapStrict(body.taker_fees, 'taker_fees', allowedExchanges)
    if (takerFees) {
      ops.push(() => {
        for (const [ex, val] of Object.entries(takerFees)) {
          settings.taker_fees[ex] = val
        }
      })
    }

    // Commit atomically after all validations passed
    for (const op of ops) op()
    paper.invalidateThresholdCache()
  }

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' })
  })

  app.get('/api/symbols', (_req, res) => {
    res.json({ symbols: pipeline.symbols })
  })

  app.post('/api/symbols', async (req, res) => {
    try {
      const body = req.body as { symbol?: unknown }
      if (typeof body?.symbol !== 'string') {
        res.status(400).json({ detail: 'symbol must be a string' })
        return
      }
      const canonical = normalizeSymbol(body.symbol)
      if (!pipeline.symbols.includes(canonical) && pipeline.symbols.length >= MAX_SYMBOLS) {
        res.status(400).json({ detail: `maximum of ${MAX_SYMBOLS} watched symbols reached` })
        return
      }
      const added = await pipeline.addSymbol(canonical)
      res.json({ symbol: canonical, added, symbols: pipeline.symbols })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  app.delete('/api/symbols', async (req, res) => {
    try {
      if (typeof req.query.symbol !== 'string') {
        res.status(400).json({ detail: 'symbol query parameter must be a string' })
        return
      }
      const canonical = normalizeSymbol(req.query.symbol)
      const removed = await paper.runExclusive(() => pipeline.removeSymbol(canonical))
      res.json({ symbol: canonical, removed, symbols: pipeline.symbols })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  app.get('/api/state', (_req, res) => {
    const nowMs = Date.now()
    const staleMs = settings.stale_after * 1000

    const ticks: Record<string, Record<string, object>> = {}
    for (const [sym, byEx] of pipeline.pool.entries()) {
      ticks[sym] = {}
      for (const [ex, t] of byEx.entries()) {
        ticks[sym][ex] = {
          bid: String(t.bid),
          ask: String(t.ask),
          last: t.last !== null ? String(t.last) : null,
          ts: new Date(t.tsMs).toISOString(),
          stale: nowMs - t.tsMs > staleMs,
        }
      }
    }

    const spreads: Record<string, object[]> = {}
    for (const [sym, results] of pipeline.pairSpreads.entries()) {
      spreads[sym] = results.map(serializeSpread)
    }

    const opportunities = pipeline.opportunities
      .filter(
        (o) =>
          paper.isSymbolEnabled(o.symbol) &&
          paper.isExchangeEnabled(o.buy_exchange) &&
          paper.isExchangeEnabled(o.sell_exchange),
      )
      .map(serializeSpread)

    const [effMin, effMax] = paper.effectiveThresholdRange()

    const withdrawalFeesPaidStr: Record<string, string> = {}
    for (const [a, v] of paper.withdrawalFeesPaid.entries()) {
      withdrawalFeesPaidStr[a] = String(v)
    }

    res.json({
      now: new Date(nowMs).toISOString(),
      exchanges: settings.exchanges,
      symbols: pipeline.symbols,
      threshold_bps: String(settings.net_bps_threshold),
      ticks,
      spreads,
      opportunities,
      presets: presets.map((p) => ({
        name: p.name,
        settings: { ...p.settings },
        is_active: p.is_active,
      })),
      paper: {
        enabled: paper.enabled,
        trades: paper.trades.map((t) => ({
          symbol: t.symbol,
          base: t.base,
          quote: t.quote,
          buy_exchange: t.buy_exchange,
          sell_exchange: t.sell_exchange,
          amount: String(t.amount),
          buy_price: String(t.buy_price),
          sell_price: String(t.sell_price),
          pnl: String(t.pnl),
          fees: String(t.fees),
          net_bps: String(t.net_bps),
          round_trip_cost: String(t.round_trip_cost),
          ts: t.ts,
        })),
        balances: serializeBalances(),
        rebalance: paper.rebalanceFlags(),
        min_fraction: String(paper.minFraction),
        notional: String(paper.notional),
        notional_pct: paper.notionalPct !== null ? String(paper.notionalPct) : null,
        capital: String(paper.capital),
        auto_rebalance: paper.autoRebalance,
        pnl_gross: String(paper.totalPnl()),
        pnl_net: String(paper.netPnl()),
        rebalance_cost_quote: String(paper.rebalanceCostTotal()),
        withdrawal_fees: serializeWithdrawalFees(),
        withdrawal_fees_paid: withdrawalFeesPaidStr,
        withdrawal_fees_breakdown: paper.feesPaidBreakdownDict(),
        withdrawal_fees_quote: paper.feesPaidQuoteDict(),
        withdrawal_fees_quote_totals: paper.feesPaidQuoteTotals(),
        stop_pnl_loss: paper.stopPnlLoss !== null ? String(paper.stopPnlLoss) : null,
        halt_reason: paper.stopReason(),
        disabled_symbols: [...paper.disabledSymbols].sort(),
        disabled_exchanges: [...paper.disabledExchanges].sort(),
        transfers: paper.transfers.map((tr) => ({
          id: tr.id,
          asset: tr.asset,
          from_exchange: tr.from_exchange,
          to_exchange: tr.to_exchange,
          amount: String(tr.amount),
          fee: String(tr.fee),
          network: tr.network,
        })),
        rebalance_cost_bps: String(paper.rebalanceCostBps),
        buffer_trades: String(paper.bufferTrades),
        target_trades: String(paper.targetTrades),
        fee_ceiling_enabled: paper.feeCeilingEnabled,
        max_fee_to_margin: String(paper.maxFeeToMargin),
        min_trade_quote: String(paper.minTradeQuote),
        liquidity_depth: paper.liquidityDepth,
        cooldown: paper.cooldown,
        notional_abs: String(paper.notionalAbs),
        orderbook_depth: settings.orderbook_depth,
        poll_interval: settings.poll_interval,
        stale_after: settings.stale_after,
        stale_max_penalty: String(settings.stale_max_penalty),
        spread_decay_per_second: String(settings.spread_decay_per_second),
        execution_latency_ms: settings.execution_latency_ms,
        round_trip_spread: settings.round_trip_spread,
        maker_fees: serializeFeeMap(settings.maker_fees),
        taker_fees: serializeFeeMap(settings.taker_fees),
        effective_threshold_bps: String(settings.net_bps_threshold + effMin),
        effective_threshold_min: String(settings.net_bps_threshold + effMin),
        effective_threshold_max: String(settings.net_bps_threshold + effMax),
      },
    })
  })

  app.post('/api/paper/pause', async (_req, res) => {
    await paper.runExclusive(() => {
      paper.enabled = false
    })
    res.json({ enabled: false })
  })

  app.post('/api/paper/resume', async (_req, res) => {
    await paper.runExclusive(() => {
      paper.enabled = true
    })
    res.json({ enabled: true })
  })

  app.post('/api/paper/rebalance', async (_req, res) => {
    try {
      const transfers = await paper.rebalanceAllLocked()
      res.json({ ok: true, transfers, balances: serializeBalances() })
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : 'rebalance failed' })
    }
  })

  app.post('/api/paper/trading-toggle', async (req, res) => {
    try {
      const body = req.body as { kind?: unknown; key?: unknown; enabled?: unknown }
      if (typeof body?.key !== 'string' || !body.key.trim()) {
        res.status(400).json({ detail: 'key must be a non-empty string' })
        return
      }
      if (typeof body?.enabled !== 'boolean') {
        res.status(400).json({ detail: 'enabled must be a boolean' })
        return
      }
      const enabledFlag = body.enabled
      if (body.kind === 'symbol') {
        const canonical = normalizeSymbol(body.key)
        await paper.runExclusive(() => {
          paper.setSymbolEnabled(canonical, enabledFlag)
          if (!enabledFlag) pipeline.dropSymbol(canonical)
        })
      } else if (body.kind === 'exchange') {
        const ex = body.key.trim().toLowerCase()
        if (!allowedExchanges.has(ex)) {
          res.status(400).json({ detail: `unknown exchange '${body.key}'` })
          return
        }
        await paper.runExclusive(() => {
          paper.setExchangeEnabled(ex, enabledFlag)
        })
      } else {
        res.status(400).json({ detail: "kind must be 'symbol' or 'exchange'" })
        return
      }
      res.json({
        ok: true,
        disabled_symbols: [...paper.disabledSymbols].sort(),
        disabled_exchanges: [...paper.disabledExchanges].sort(),
      })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/paper/transfer', async (req, res) => {
    try {
      const body = req.body as {
        asset?: unknown
        from_exchange?: unknown
        to_exchange?: unknown
        amount?: unknown
      }
      if (
        typeof body?.asset !== 'string' ||
        typeof body?.from_exchange !== 'string' ||
        typeof body?.to_exchange !== 'string'
      ) {
        res.status(400).json({ detail: 'asset, from_exchange, and to_exchange must be strings' })
        return
      }
      const amount = parseFiniteNum(body.amount, 'amount', { gt: 0, max: 1e9 })
      const ok = await paper.transferLocked(
        body.asset,
        body.from_exchange,
        body.to_exchange,
        amount,
      )
      if (!ok) {
        res.status(400).json({
          detail: 'transfer failed: insufficient balance, unsupported route, or invalid arguments',
        })
        return
      }
      res.json({ ok: true, balances: serializeBalances() })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/paper/reset', async (_req, res) => {
    try {
      await pipeline.seedAll()
      res.json({ ok: true, balances: serializeBalances() })
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : 'reset failed' })
    }
  })

  app.patch('/api/settings', async (req, res) => {
    try {
      const snapshot = await paper.runExclusive(() => {
        applySettingsPatch((req.body ?? {}) as Record<string, unknown>)
        const [effMin] = paper.effectiveThresholdRange()
        return {
          threshold_bps: String(settings.net_bps_threshold),
          rebalance_min_fraction: String(paper.minFraction),
          trade_notional: String(paper.notional),
          notional_pct: paper.notionalPct !== null ? String(paper.notionalPct) : null,
          auto_rebalance: paper.autoRebalance,
          rebalance_cost_bps: String(paper.rebalanceCostBps),
          buffer_trades: String(paper.bufferTrades),
          target_trades: String(paper.targetTrades),
          fee_ceiling_enabled: paper.feeCeilingEnabled,
          max_fee_to_margin: String(paper.maxFeeToMargin),
          min_trade_quote: String(paper.minTradeQuote),
          liquidity_depth: paper.liquidityDepth,
          cooldown: paper.cooldown,
          enabled: paper.enabled,
          capital: String(paper.capital),
          base_seed_quote: String(paper.baseSeedQuote),
          stop_pnl_loss: paper.stopPnlLoss !== null ? String(paper.stopPnlLoss) : null,
          orderbook_depth: settings.orderbook_depth,
          poll_interval: settings.poll_interval,
          stale_after: settings.stale_after,
          maker_fees: serializeFeeMap(settings.maker_fees),
          taker_fees: serializeFeeMap(settings.taker_fees),
          effective_threshold_bps: String(settings.net_bps_threshold + effMin),
          withdrawal_fees: serializeWithdrawalFees(),
        }
      })
      res.json(snapshot)
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  app.get('/api/settings/presets', (_req, res) => {
    res.json({ presets })
  })

  app.post('/api/settings/presets', (req, res) => {
    try {
      const body = req.body as { name?: unknown; settings?: unknown }
      const name = validatePresetName(body?.name)
      const cleanSettings = sanitizePresetSettings(body?.settings)
      const existing = presets.find((p) => p.name === name)
      if (existing) {
        existing.settings = cleanSettings
      } else {
        if (presets.length >= MAX_PRESETS) {
          res.status(400).json({ detail: `maximum of ${MAX_PRESETS} presets reached` })
          return
        }
        presets.push({ name, settings: cleanSettings, is_active: false })
      }
      res.json({ name, saved: true })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/settings/presets/activate', async (req, res) => {
    try {
      const body = req.body as { name?: unknown; settings?: unknown }
      const name = validatePresetName(body?.name)
      const preset = presets.find((p) => p.name === name)
      if (!preset) {
        res.status(404).json({ detail: `preset '${name}' not found` })
        return
      }
      let nextSettings = preset.settings
      if (body?.settings !== undefined && body.settings !== null) {
        const cleanPatch = sanitizePresetSettings(body.settings)
        nextSettings = { ...preset.settings, ...cleanPatch }
      }
      await paper.runExclusive(() => {
        applySettingsPatch(nextSettings)
      })
      preset.settings = nextSettings
      for (const p of presets) {
        p.is_active = p.name === name
      }
      res.json({ name, active: true })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  app.delete('/api/settings/presets/:name', (req, res) => {
    try {
      const name = validatePresetName(req.params.name)
      const idx = presets.findIndex((p) => p.name === name)
      const deleted = idx !== -1
      if (deleted) presets.splice(idx, 1)
      res.json({ name, deleted })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  // Global Express JSON error handler (handles malformed JSON, oversized payloads, unexpected errors)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const typed = err as { status?: number; type?: string; message?: string }
    if (typed?.type === 'entity.too.large' || typed?.status === 413) {
      res.status(413).json({ detail: 'request payload too large' })
      return
    }
    if (err instanceof SyntaxError && (typed?.status === 400 || typed?.type === 'entity.parse.failed')) {
      res.status(400).json({ detail: 'malformed JSON body' })
      return
    }
    console.error('[Server] Unhandled error:', err)
    res.status(500).json({ detail: 'internal server error' })
  })

  return { app, pipeline, paper, settings }
}

async function startServer() {
  const { app, pipeline } = createApiApp()
  const isProd = process.env.NODE_ENV === 'production'
  const port = Number(process.env.PORT || 3000)
  let viteServer: ViteDevServer | null = null

  if (isProd) {
    app.use(express.static(FRONTEND_DIST))
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(FRONTEND_DIST, 'index.html'))
    })
  } else {
    viteServer = await createViteServer({
      root: FRONTEND_DIR,
      configFile: path.join(FRONTEND_DIR, 'vite.config.ts'),
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    })
    app.use(viteServer.middlewares)
  }

  pipeline.start()

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`PaperCannon listening on http://0.0.0.0:${port}`)
  })

  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    pipeline.stop()
    void (async () => {
      try {
        await viteServer?.close()
      } catch {
        // Ignore Vite shutdown errors
      }
      server.close(() => process.exit(0))
    })()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void startServer()
}

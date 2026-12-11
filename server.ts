import express, { type NextFunction, type Request, type Response } from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { AlertManager } from './server/alerts.ts'
import { createDefaultPresets, createDefaultSettings } from './server/config.ts'
import { buildConnectors } from './server/exchanges.ts'
import { PaperEngine } from './server/paper.ts'
import { BUILTIN_RECORDING, MarketRecorder } from './server/replay.ts'
import type { AppRouteContext } from './server/routes/context.ts'
import { createExportRouter } from './server/routes/export.ts'
import { createPaperRouter } from './server/routes/paper.ts'
import { createReplayRouter } from './server/routes/replay.ts'
import { createSettingsRouter } from './server/routes/settings.ts'
import { createSymbolsRouter } from './server/routes/symbols.ts'
import { MarketPipeline } from './server/scanner.ts'
import {
  buildStatePayload,
  serializeBalancesMap,
  serializeFeeMap,
  serializeWithdrawalFees,
  SseBroker,
} from './server/sse.ts'
import {
  LocalStorageStore,
  validateRecordingId,
  type PersistedState,
} from './server/storage.ts'
import type {
  PresetRecord,
  ReplayRecording,
  ReplayRecordingMeta,
} from './server/types.ts'
import {
  csvCell,
  MAX_PRESETS,
  MAX_SYMBOLS,
  parseFiniteNum,
  timingSafeTokenEqual,
} from './server/validation.ts'

export { csvCell, parseFiniteNum }

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FRONTEND_DIR = path.resolve(__dirname, 'frontend')
const FRONTEND_DIST = path.resolve(FRONTEND_DIR, 'dist')

const MAX_MUTATIONS_PER_MIN = 120
const RATE_WINDOW_MS = 60_000
const MAX_RATE_IPS = 1024

export interface ApiAppOptions {
  apiToken?: string
  rateLimitPerMin?: number
  trustProxy?: boolean | number | string
  persistDir?: string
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
  const alerts = new AlertManager()
  const recorder = new MarketRecorder()
  const store = opts.persistDir ? new LocalStorageStore(opts.persistDir) : null
  const memoryRecordings = new Map<string, ReplayRecording>()

  // Append durable trade & transfer audit events to local NDJSON log when persistence is enabled
  if (store) {
    paper.setEventHooks({
      onTrade: (trade) => store.appendEvent({ kind: 'trade', ts: trade.ts, data: trade }),
      onTransfer: (transfer) =>
        store.appendEvent({
          kind: 'transfer',
          ts: transfer.ts ?? new Date().toISOString(),
          data: transfer,
        }),
    })
  }

  // Restore persisted state when persistDir is enabled and a valid snapshot exists
  let restoredState = false
  if (store) {
    const saved = store.loadState()
    if (saved) {
      try {
        if (saved.settings) {
          Object.assign(settings, saved.settings, {
            exchanges: [...settings.exchanges],
            maker_fees: { ...settings.maker_fees, ...saved.settings.maker_fees },
            taker_fees: { ...settings.taker_fees, ...saved.settings.taker_fees },
          })
          paper.enabled = settings.paper_enabled
          paper.notionalAbs = settings.paper_trade_notional
          paper.capital = settings.paper_starting_quote
          paper.notionalPct = settings.paper_notional_pct
          paper.baseSeedQuote = settings.paper_base_seed_quote
          paper.cooldown = settings.opportunity_cooldown
          paper.minFraction = settings.paper_rebalance_min_fraction
          paper.autoRebalance = settings.paper_auto_rebalance
          paper.bufferTrades = settings.paper_rebalance_buffer_trades
          paper.targetTrades = settings.paper_rebalance_target_trades
          paper.rebalanceCostBps = settings.paper_rebalance_cost_bps
          paper.feeCeilingEnabled = settings.paper_fee_ceiling_enabled
          paper.maxFeeToMargin = settings.paper_max_fee_to_margin_ratio
          paper.minTradeQuote = settings.paper_min_trade_quote
          paper.liquidityDepth = settings.paper_liquidity_depth
          paper.thresholdBps = settings.net_bps_threshold
          paper.stopPnlLoss = settings.paper_stop_pnl_loss
          paper.transferDelayEnabled = settings.transfer_delay_enabled
          paper.transferDelayScale = settings.transfer_delay_scale
          paper.simulateLatencyRecheck = settings.simulate_latency_recheck
          paper.resolveNotional()
        }
        if (Array.isArray(saved.symbols) && saved.symbols.length > 0) {
          pipeline.symbols = saved.symbols.slice(0, MAX_SYMBOLS)
        }
        if (Array.isArray(saved.presets) && saved.presets.length > 0) {
          presets.splice(0, presets.length, ...saved.presets.slice(0, MAX_PRESETS))
        }
        if (saved.alerts) {
          alerts.config = { ...alerts.config, ...saved.alerts }
        }
        if (Array.isArray(saved.opportunities)) {
          pipeline.opportunities = saved.opportunities.slice(0, 200)
        }
        paper.importSnapshot(saved.paper)
        restoredState = true
      } catch {
        restoredState = false
      }
    }
  }

  function buildPersistedState(): PersistedState {
    return {
      version: 1,
      savedAt: new Date().toISOString(),
      symbols: [...pipeline.symbols],
      settings: {
        ...settings,
        paper_enabled: paper.enabled,
        paper_trade_notional: paper.notionalAbs,
        paper_starting_quote: paper.capital,
        paper_notional_pct: paper.notionalPct,
        paper_base_seed_quote: paper.baseSeedQuote,
        opportunity_cooldown: paper.cooldown,
        paper_rebalance_min_fraction: paper.minFraction,
        paper_auto_rebalance: paper.autoRebalance,
        paper_rebalance_buffer_trades: paper.bufferTrades,
        paper_rebalance_target_trades: paper.targetTrades,
        paper_rebalance_cost_bps: paper.rebalanceCostBps,
        paper_fee_ceiling_enabled: paper.feeCeilingEnabled,
        paper_max_fee_to_margin_ratio: paper.maxFeeToMargin,
        paper_min_trade_quote: paper.minTradeQuote,
        paper_liquidity_depth: paper.liquidityDepth,
        net_bps_threshold: paper.thresholdBps,
        paper_stop_pnl_loss: paper.stopPnlLoss,
        transfer_delay_enabled: paper.transferDelayEnabled,
        transfer_delay_scale: paper.transferDelayScale,
        simulate_latency_recheck: paper.simulateLatencyRecheck,
      },
      presets: presets.map((p) => ({
        name: p.name,
        settings: { ...p.settings },
        is_active: p.is_active,
      })),
      alerts: { ...alerts.config },
      opportunities: pipeline.opportunities.slice(0, 200),
      paper: paper.exportSnapshot(),
    }
  }

  function schedulePersist(): void {
    store?.scheduleSave(buildPersistedState)
  }

  function flushPersist(): void {
    store?.flushSave(buildPersistedState)
  }

  const stateDeps = { settings, pipeline, paper, presets, alerts, recorder }
  const sseBroker = new SseBroker(stateDeps)

  function notifyMutation(): void {
    schedulePersist()
    sseBroker.broadcastFullState()
  }

  function broadcastMarketDelta(): void {
    sseBroker.broadcastMarketDelta()
  }

  function saveRecordedSession(rec: ReplayRecording): ReplayRecordingMeta {
    if (store) {
      return store.saveRecording(rec)
    }
    memoryRecordings.set(rec.id, rec)
    return {
      id: rec.id,
      name: rec.name,
      created_at: rec.created_at,
      symbols: rec.symbols,
      frame_count: rec.frame_count,
      builtin: false,
      has_books: rec.has_books ?? rec.frames.some((f) => Boolean(f.books)),
    }
  }

  function listAllRecordings(): ReplayRecordingMeta[] {
    const builtinMeta: ReplayRecordingMeta = {
      id: BUILTIN_RECORDING.id,
      name: BUILTIN_RECORDING.name,
      created_at: BUILTIN_RECORDING.created_at,
      symbols: BUILTIN_RECORDING.symbols,
      frame_count: BUILTIN_RECORDING.frame_count,
      builtin: true,
      has_books: BUILTIN_RECORDING.has_books,
    }
    const diskList = store ? store.listRecordings() : []
    const memList: ReplayRecordingMeta[] = [...memoryRecordings.values()].map((r) => ({
      id: r.id,
      name: r.name,
      created_at: r.created_at,
      symbols: r.symbols,
      frame_count: r.frame_count,
      builtin: false,
      has_books: r.has_books ?? r.frames.some((f) => Boolean(f.books)),
    }))
    const seen = new Set<string>([builtinMeta.id])
    const combined: ReplayRecordingMeta[] = [builtinMeta]
    for (const item of [...diskList, ...memList]) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        combined.push(item)
      }
    }
    return combined
  }

  function loadRecordingById(id: string): ReplayRecording | null {
    if (id === BUILTIN_RECORDING.id) return BUILTIN_RECORDING
    const cleanId = validateRecordingId(id)
    if (store) {
      const disk = store.loadRecording(cleanId)
      if (disk) return disk
    }
    return memoryRecordings.get(cleanId) ?? null
  }

  // Automatically save live recordings when they reach the maximum frame cap
  recorder.setOnAutoStop((rec) => {
    try {
      saveRecordedSession(rec)
    } catch (err) {
      console.warn(
        `[Recorder] Failed to auto-save completed recording: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    sseBroker.broadcastFullState()
  })

  pipeline.setCallbacks({
    onOpportunity: (spread) => alerts.notifyOpportunity(spread),
    onHalt: (reason) => alerts.notifyHalt(reason),
    onFrame: (frame) => {
      recorder.captureFrame(frame)
    },
    onStateChange: () => notifyMutation(),
    onMarketTick: () => broadcastMarketDelta(),
  })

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
        const forwardedHost =
          typeof req.headers['x-forwarded-host'] === 'string'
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

  const routeCtx: AppRouteContext = {
    settings,
    allowedExchanges,
    paper,
    pipeline,
    presets,
    alerts,
    recorder,
    store,
    memoryRecordings,
    serializeBalances: () => serializeBalancesMap(paper.balances()),
    serializeFeeMap: (map) => serializeFeeMap(settings.exchanges, map),
    serializeWithdrawalFees: () => serializeWithdrawalFees(paper.withdrawalFees),
    saveRecordedSession,
    listAllRecordings,
    loadRecordingById,
    notifyMutation,
    broadcastMarketDelta,
  }

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' })
  })

  app.get('/api/state', (_req, res) => {
    res.json(buildStatePayload(stateDeps))
  })

  app.get('/api/stream', (req, res) => {
    sseBroker.handleSubscribe(req, res)
  })

  app.use('/api/symbols', createSymbolsRouter(routeCtx))
  app.use('/api/paper', createPaperRouter(routeCtx))
  app.use('/api/settings', createSettingsRouter(routeCtx))
  app.use('/api/replay', createReplayRouter(routeCtx))
  app.use('/api/export', createExportRouter(routeCtx))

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

  function closeStreams(): void {
    sseBroker.closeAll()
  }

  return { app, pipeline, paper, settings, recorder, store, restoredState, flushPersist, closeStreams }
}

async function startServer() {
  const persistDir = process.env.ARBITRAGE_DATA_DIR || path.resolve(__dirname, 'data')
  const { app, pipeline, restoredState, flushPersist, closeStreams } = createApiApp({ persistDir })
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

  pipeline.start({ skipInitialReset: restoredState })

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`PaperCannon listening on http://0.0.0.0:${port}`)
  })

  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    pipeline.stop()
    closeStreams()
    flushPersist()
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

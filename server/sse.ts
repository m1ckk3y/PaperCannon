import type { Request, Response } from 'express'
import type { AlertManager } from './alerts.ts'
import type { PaperEngine } from './paper.ts'
import type { MarketRecorder } from './replay.ts'
import type { MarketPipeline } from './scanner.ts'
import type { PresetRecord, RuntimeSettings, SpreadResult } from './types.ts'
import { getVenueLabels } from './venues.ts'

const MAX_SSE_CLIENTS = 32
const MARKET_DELTA_MIN_INTERVAL_MS = 250

export function serializeSpread(r: SpreadResult) {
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

export function serializeBalancesMap(
  raw: Record<string, Record<string, number>>,
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {}
  for (const [ex, assets] of Object.entries(raw)) {
    out[ex] = {}
    for (const [asset, amt] of Object.entries(assets)) {
      out[ex][asset] = String(amt)
    }
  }
  return out
}

export function serializeFeeMap(
  exchanges: string[],
  map: Record<string, number>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const ex of exchanges) {
    out[ex] = String(map[ex] ?? 0.001)
  }
  return out
}

export function serializeWithdrawalFees(
  fees: Record<string, Record<string, number>>,
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {}
  for (const [ex, assets] of Object.entries(fees)) {
    out[ex] = {}
    for (const [a, v] of Object.entries(assets)) {
      out[ex][a] = String(v)
    }
  }
  return out
}

export interface StateBuilderDeps {
  settings: RuntimeSettings
  pipeline: MarketPipeline
  paper: PaperEngine
  presets: PresetRecord[]
  alerts: AlertManager
  recorder: MarketRecorder
}

function buildTicksAndSpreads(deps: Pick<StateBuilderDeps, 'settings' | 'pipeline'>, nowMs: number) {
  const staleMs = deps.settings.stale_after * 1000
  const ticks: Record<string, Record<string, object>> = {}
  for (const [sym, byEx] of deps.pipeline.pool.entries()) {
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
  for (const [sym, results] of deps.pipeline.pairSpreads.entries()) {
    spreads[sym] = results.map(serializeSpread)
  }

  return { ticks, spreads }
}

/** Build a lightweight market-only SSE delta frame (ticks, spreads, health, recording). */
export function buildMarketDeltaPayload(deps: StateBuilderDeps) {
  const nowMs = Date.now()
  const { ticks, spreads } = buildTicksAndSpreads(deps, nowMs)
  return {
    now: new Date(nowMs).toISOString(),
    ticks,
    spreads,
    exchange_health: deps.pipeline.exchangeHealth(),
    recording: deps.recorder.status(),
  }
}

/** Build the complete `/api/state` and initial SSE snapshot payload. */
export function buildStatePayload(deps: StateBuilderDeps) {
  const { settings, pipeline, paper, presets, alerts, recorder } = deps
  const nowMs = Date.now()
  const inFlightMap = paper.inFlightBalances(nowMs)
  const { ticks, spreads } = buildTicksAndSpreads(deps, nowMs)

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

  return {
    now: new Date(nowMs).toISOString(),
    exchanges: settings.exchanges,
    exchange_labels: getVenueLabels(),
    symbols: pipeline.symbols,
    threshold_bps: String(settings.net_bps_threshold),
    ticks,
    spreads,
    opportunities,
    exchange_health: pipeline.exchangeHealth(),
    recording: recorder.status(),
    alerts: {
      min_bps: alerts.config.min_bps !== null ? String(alerts.config.min_bps) : null,
      sound_enabled: alerts.config.sound_enabled,
      alert_on_halt: alerts.config.alert_on_halt,
      webhook_configured: Boolean(alerts.config.webhook_url),
    },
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
      balances: serializeBalancesMap(paper.balances()),
      in_flight: serializeBalancesMap(inFlightMap),
      analytics: paper.analytics(),
      rebalance: paper.rebalanceFlags(),
      min_fraction: String(paper.minFraction),
      notional: String(paper.notional),
      notional_pct: paper.notionalPct !== null ? String(paper.notionalPct) : null,
      capital: String(paper.capital),
      auto_rebalance: paper.autoRebalance,
      pnl_gross: String(paper.totalPnl()),
      pnl_net: String(paper.netPnl()),
      rebalance_cost_quote: String(paper.rebalanceCostTotal()),
      withdrawal_fees: serializeWithdrawalFees(paper.withdrawalFees),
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
        status: tr.status ?? 'settled',
        ts: tr.ts ?? null,
        eta_ts: tr.eta_ts ?? null,
        confirm_sec: tr.confirm_sec ?? 0,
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
      simulate_latency_recheck: paper.simulateLatencyRecheck,
      transfer_delay_enabled: paper.transferDelayEnabled,
      transfer_delay_scale: String(paper.transferDelayScale),
      round_trip_spread: settings.round_trip_spread,
      maker_fees: serializeFeeMap(settings.exchanges, settings.maker_fees),
      taker_fees: serializeFeeMap(settings.exchanges, settings.taker_fees),
      effective_threshold_bps: String(settings.net_bps_threshold + effMin),
      effective_threshold_min: String(settings.net_bps_threshold + effMin),
      effective_threshold_max: String(settings.net_bps_threshold + effMax),
    },
  }
}

export class SseBroker {
  private clients = new Set<Response>()
  private timer: ReturnType<typeof setInterval> | null = null
  private lastDeltaSentMs = 0

  constructor(private deps: StateBuilderDeps) {}

  handleSubscribe(req: Request, res: Response): void {
    if (this.clients.size >= MAX_SSE_CLIENTS) {
      res.status(503).json({ detail: 'too many active stream clients' })
      return
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()

    this.clients.add(res)
    // Emit initial full state as default unnamed data frame for backward compatibility
    res.write(`data: ${JSON.stringify(buildStatePayload(this.deps))}\n\n`)

    if (!this.timer) {
      this.timer = setInterval(() => {
        this.broadcastMarketDelta(true)
      }, 1000)
    }

    req.on('close', () => {
      this.clients.delete(res)
      if (this.clients.size === 0 && this.timer) {
        clearInterval(this.timer)
        this.timer = null
      }
    })
  }

  /** Push a full snapshot when paper balances, trades, settings, symbols, or presets change. */
  broadcastFullState(): void {
    if (this.clients.size === 0) return
    const frame = `data: ${JSON.stringify(buildStatePayload(this.deps))}\n\n`
    this.writeToAll(frame)
  }

  /** Push a compact named `market` event for tick/spread/health updates without resending full history. */
  broadcastMarketDelta(force = false): void {
    if (this.clients.size === 0) return
    const now = Date.now()
    if (!force && now - this.lastDeltaSentMs < MARKET_DELTA_MIN_INTERVAL_MS) return
    this.lastDeltaSentMs = now
    const frame = `event: market\ndata: ${JSON.stringify(buildMarketDeltaPayload(this.deps))}\n\n`
    this.writeToAll(frame)
  }

  private writeToAll(frame: string): void {
    for (const client of this.clients) {
      try {
        client.write(frame)
      } catch {
        this.clients.delete(client)
      }
    }
  }

  closeAll(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    for (const client of this.clients) {
      try {
        client.end()
      } catch {
        // Ignore
      }
    }
    this.clients.clear()
  }
}

import { validateWebhookUrl, type AlertManager } from '../alerts.ts'
import type { PaperEngine } from '../paper.ts'
import type { MarketRecorder } from '../replay.ts'
import type { MarketPipeline } from '../scanner.ts'
import type { LocalStorageStore } from '../storage.ts'
import type {
  PresetRecord,
  ReplayRecording,
  ReplayRecordingMeta,
  RuntimeSettings,
} from '../types.ts'
import {
  isPlainObject,
  parseBoolStrict,
  parseFeeMapStrict,
  parseFiniteNum,
} from '../validation.ts'

export interface AppRouteContext {
  settings: RuntimeSettings
  allowedExchanges: Set<string>
  paper: PaperEngine
  pipeline: MarketPipeline
  presets: PresetRecord[]
  alerts: AlertManager
  recorder: MarketRecorder
  store: LocalStorageStore | null
  memoryRecordings: Map<string, ReplayRecording>
  serializeBalances: () => Record<string, Record<string, string>>
  serializeFeeMap: (map: Record<string, number>) => Record<string, string>
  serializeWithdrawalFees: () => Record<string, Record<string, string>>
  saveRecordedSession: (rec: ReplayRecording) => ReplayRecordingMeta
  listAllRecordings: () => ReplayRecordingMeta[]
  loadRecordingById: (id: string) => ReplayRecording | null
  notifyMutation: () => void
  broadcastMarketDelta: () => void
}

export function applySettingsPatch(
  ctx: Pick<AppRouteContext, 'settings' | 'paper' | 'alerts' | 'allowedExchanges'>,
  body: Record<string, unknown>,
): void {
  const { settings, paper, alerts, allowedExchanges } = ctx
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
      settings.paper_enabled = b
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

  if (body.simulate_latency_recheck !== undefined && body.simulate_latency_recheck !== null) {
    const b = parseBoolStrict(body.simulate_latency_recheck, 'simulate_latency_recheck')
    ops.push(() => {
      settings.simulate_latency_recheck = b
      paper.simulateLatencyRecheck = b
    })
  }

  if (body.transfer_delay_enabled !== undefined && body.transfer_delay_enabled !== null) {
    const b = parseBoolStrict(body.transfer_delay_enabled, 'transfer_delay_enabled')
    ops.push(() => {
      settings.transfer_delay_enabled = b
      paper.transferDelayEnabled = b
    })
  }

  if (body.transfer_delay_scale !== undefined && body.transfer_delay_scale !== null) {
    const val = parseFiniteNum(body.transfer_delay_scale, 'transfer_delay_scale', {
      min: 0.01,
      max: 10,
    })
    ops.push(() => {
      settings.transfer_delay_scale = val
      paper.transferDelayScale = val
    })
  }

  if (body.round_trip_spread !== undefined && body.round_trip_spread !== null) {
    const b = parseBoolStrict(body.round_trip_spread, 'round_trip_spread')
    ops.push(() => {
      settings.round_trip_spread = b
    })
  }

  if (body.alert_min_bps !== undefined && body.alert_min_bps !== null) {
    if (typeof body.alert_min_bps === 'string' && body.alert_min_bps.trim() === '') {
      ops.push(() => {
        alerts.config.min_bps = null
      })
    } else {
      const val = parseFiniteNum(body.alert_min_bps, 'alert_min_bps', { min: 0, max: 100_000 })
      ops.push(() => {
        alerts.config.min_bps = val
      })
    }
  }

  if (body.alert_sound !== undefined && body.alert_sound !== null) {
    const b = parseBoolStrict(body.alert_sound, 'alert_sound')
    ops.push(() => {
      alerts.config.sound_enabled = b
    })
  }

  if (body.alert_on_halt !== undefined && body.alert_on_halt !== null) {
    const b = parseBoolStrict(body.alert_on_halt, 'alert_on_halt')
    ops.push(() => {
      alerts.config.alert_on_halt = b
    })
  }

  if (body.alert_webhook_url !== undefined && body.alert_webhook_url !== null) {
    const cleanUrl = validateWebhookUrl(body.alert_webhook_url)
    ops.push(() => {
      alerts.config.webhook_url = cleanUrl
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

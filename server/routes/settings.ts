import { Router } from 'express'
import { MAX_PRESETS, sanitizePresetSettings, validatePresetName } from '../validation.ts'
import { applySettingsPatch, type AppRouteContext } from './context.ts'

export function createSettingsRouter(ctx: AppRouteContext): Router {
  const router = Router()

  router.patch('/', async (req, res) => {
    try {
      const snapshot = await ctx.paper.runExclusive(() => {
        applySettingsPatch(ctx, (req.body ?? {}) as Record<string, unknown>)
        const [effMin] = ctx.paper.effectiveThresholdRange()
        return {
          threshold_bps: String(ctx.settings.net_bps_threshold),
          rebalance_min_fraction: String(ctx.paper.minFraction),
          trade_notional: String(ctx.paper.notional),
          notional_pct: ctx.paper.notionalPct !== null ? String(ctx.paper.notionalPct) : null,
          auto_rebalance: ctx.paper.autoRebalance,
          rebalance_cost_bps: String(ctx.paper.rebalanceCostBps),
          buffer_trades: String(ctx.paper.bufferTrades),
          target_trades: String(ctx.paper.targetTrades),
          fee_ceiling_enabled: ctx.paper.feeCeilingEnabled,
          max_fee_to_margin: String(ctx.paper.maxFeeToMargin),
          min_trade_quote: String(ctx.paper.minTradeQuote),
          liquidity_depth: ctx.paper.liquidityDepth,
          cooldown: ctx.paper.cooldown,
          enabled: ctx.paper.enabled,
          capital: String(ctx.paper.capital),
          base_seed_quote: String(ctx.paper.baseSeedQuote),
          stop_pnl_loss: ctx.paper.stopPnlLoss !== null ? String(ctx.paper.stopPnlLoss) : null,
          orderbook_depth: ctx.settings.orderbook_depth,
          poll_interval: ctx.settings.poll_interval,
          stale_after: ctx.settings.stale_after,
          execution_latency_ms: ctx.settings.execution_latency_ms,
          simulate_latency_recheck: ctx.paper.simulateLatencyRecheck,
          transfer_delay_enabled: ctx.paper.transferDelayEnabled,
          transfer_delay_scale: String(ctx.paper.transferDelayScale),
          alert_min_bps:
            ctx.alerts.config.min_bps !== null ? String(ctx.alerts.config.min_bps) : null,
          alert_sound: ctx.alerts.config.sound_enabled,
          alert_on_halt: ctx.alerts.config.alert_on_halt,
          alert_webhook_configured: Boolean(ctx.alerts.config.webhook_url),
          maker_fees: ctx.serializeFeeMap(ctx.settings.maker_fees),
          taker_fees: ctx.serializeFeeMap(ctx.settings.taker_fees),
          effective_threshold_bps: String(ctx.settings.net_bps_threshold + effMin),
          withdrawal_fees: ctx.serializeWithdrawalFees(),
        }
      })
      ctx.notifyMutation()
      res.json(snapshot)
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/presets', (_req, res) => {
    res.json({ presets: ctx.presets })
  })

  router.post('/presets', (req, res) => {
    try {
      const body = req.body as { name?: unknown; settings?: unknown }
      const name = validatePresetName(body?.name)
      const cleanSettings = sanitizePresetSettings(body?.settings)
      const existing = ctx.presets.find((p) => p.name === name)
      if (existing) {
        existing.settings = cleanSettings
      } else {
        if (ctx.presets.length >= MAX_PRESETS) {
          res.status(400).json({ detail: `maximum of ${MAX_PRESETS} presets reached` })
          return
        }
        ctx.presets.push({ name, settings: cleanSettings, is_active: false })
      }
      ctx.notifyMutation()
      res.json({ name, saved: true })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  router.post('/presets/activate', async (req, res) => {
    try {
      const body = req.body as { name?: unknown; settings?: unknown }
      const name = validatePresetName(body?.name)
      const preset = ctx.presets.find((p) => p.name === name)
      if (!preset) {
        res.status(404).json({ detail: `preset '${name}' not found` })
        return
      }
      let nextSettings = preset.settings
      if (body?.settings !== undefined && body.settings !== null) {
        const cleanPatch = sanitizePresetSettings(body.settings)
        nextSettings = { ...preset.settings, ...cleanPatch }
      }
      await ctx.paper.runExclusive(() => {
        applySettingsPatch(ctx, nextSettings)
      })
      preset.settings = nextSettings
      for (const p of ctx.presets) {
        p.is_active = p.name === name
      }
      ctx.notifyMutation()
      res.json({ name, active: true })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  router.delete('/presets/:name', (req, res) => {
    try {
      const name = validatePresetName(req.params.name)
      const idx = ctx.presets.findIndex((p) => p.name === name)
      const deleted = idx !== -1
      if (deleted) ctx.presets.splice(idx, 1)
      ctx.notifyMutation()
      res.json({ name, deleted })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  return router
}

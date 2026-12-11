import { Router } from 'express'
import { BUILTIN_RECORDING, runReplayBacktest, type ReplayOverrides } from '../replay.ts'
import { validateRecordingId } from '../storage.ts'
import {
  isPlainObject,
  parseBoolStrict,
  parseFiniteNum,
  validatePresetName,
} from '../validation.ts'
import type { AppRouteContext } from './context.ts'

export function createReplayRouter(ctx: AppRouteContext): Router {
  const router = Router()

  router.get('/recordings', (_req, res) => {
    res.json({
      recordings: ctx.listAllRecordings(),
      recording: ctx.recorder.status(),
    })
  })

  router.post('/record/start', (req, res) => {
    const body = (req.body ?? {}) as { name?: unknown }
    const name = typeof body.name === 'string' ? body.name : undefined
    ctx.recorder.start(name)
    ctx.broadcastMarketDelta()
    res.json({ ok: true, recording: ctx.recorder.status() })
  })

  router.post('/record/stop', (_req, res) => {
    try {
      const rec = ctx.recorder.stop()
      if (!rec) {
        ctx.broadcastMarketDelta()
        res.json({ ok: true, saved: false, recording: ctx.recorder.status() })
        return
      }
      const meta = ctx.saveRecordedSession(rec)
      ctx.broadcastMarketDelta()
      res.json({ ok: true, saved: true, meta, recording: ctx.recorder.status() })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  router.delete('/recordings/:id', (req, res) => {
    try {
      const id = validateRecordingId(req.params.id)
      if (id === BUILTIN_RECORDING.id) {
        res.status(400).json({ detail: 'built-in sample recording cannot be deleted' })
        return
      }
      const deletedDisk = ctx.store ? ctx.store.deleteRecording(id) : false
      const deletedMem = ctx.memoryRecordings.delete(id)
      res.json({ id, deleted: deletedDisk || deletedMem })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  router.post('/run', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        recording_id?: unknown
        preset_name?: unknown
        overrides?: unknown
      }
      const recordingId =
        typeof body.recording_id === 'string' && body.recording_id.trim()
          ? body.recording_id.trim()
          : BUILTIN_RECORDING.id
      const recording = ctx.loadRecordingById(recordingId)
      if (!recording) {
        res.status(404).json({ detail: `recording '${recordingId}' not found` })
        return
      }

      const overrides: ReplayOverrides = {}
      let presetName: string | null = null

      if (typeof body.preset_name === 'string' && body.preset_name.trim()) {
        const cleanPresetName = validatePresetName(body.preset_name)
        const preset = ctx.presets.find((p) => p.name === cleanPresetName)
        if (!preset) {
          res.status(404).json({ detail: `preset '${cleanPresetName}' not found` })
          return
        }
        presetName = preset.name
        const ps = preset.settings
        if (ps.threshold_bps) overrides.threshold_bps = parseFiniteNum(ps.threshold_bps, 'threshold_bps', { min: 0, max: 100_000 })
        if (ps.notional_pct) overrides.notional_pct = parseFiniteNum(ps.notional_pct, 'notional_pct', { gt: 0, max: 0.5 })
        if (ps.capital) overrides.capital = parseFiniteNum(ps.capital, 'capital', { gt: 0, max: 1e9 })
        if (ps.buffer_trades) overrides.buffer_trades = parseFiniteNum(ps.buffer_trades, 'buffer_trades', { gt: 0, max: 1000 })
        if (ps.target_trades) overrides.target_trades = parseFiniteNum(ps.target_trades, 'target_trades', { gt: 0, max: 1000 })
        if (ps.auto_rebalance) overrides.auto_rebalance = parseBoolStrict(ps.auto_rebalance, 'auto_rebalance')
        if (ps.transfer_delay_enabled) overrides.transfer_delay_enabled = parseBoolStrict(ps.transfer_delay_enabled, 'transfer_delay_enabled')
      }

      if (body.overrides !== undefined && body.overrides !== null) {
        if (!isPlainObject(body.overrides)) {
          throw new Error('overrides must be a JSON object')
        }
        const ov = body.overrides
        if (ov.threshold_bps !== undefined && ov.threshold_bps !== null) {
          overrides.threshold_bps = parseFiniteNum(ov.threshold_bps, 'threshold_bps', { min: 0, max: 100_000 })
        }
        if (ov.notional_pct !== undefined && ov.notional_pct !== null) {
          overrides.notional_pct = parseFiniteNum(ov.notional_pct, 'notional_pct', { gt: 0, max: 0.5 })
        }
        if (ov.capital !== undefined && ov.capital !== null) {
          overrides.capital = parseFiniteNum(ov.capital, 'capital', { gt: 0, max: 1e9 })
        }
        if (ov.auto_rebalance !== undefined && ov.auto_rebalance !== null) {
          overrides.auto_rebalance = parseBoolStrict(ov.auto_rebalance, 'auto_rebalance')
        }
        if (ov.transfer_delay_enabled !== undefined && ov.transfer_delay_enabled !== null) {
          overrides.transfer_delay_enabled = parseBoolStrict(ov.transfer_delay_enabled, 'transfer_delay_enabled')
        }
        if (ov.transfer_delay_scale !== undefined && ov.transfer_delay_scale !== null) {
          overrides.transfer_delay_scale = parseFiniteNum(ov.transfer_delay_scale, 'transfer_delay_scale', { min: 0.01, max: 10 })
        }
        if (ov.cooldown !== undefined && ov.cooldown !== null) {
          overrides.cooldown = parseFiniteNum(ov.cooldown, 'cooldown', { min: 0, max: 3600 })
        }
        if (ov.round_trip_spread !== undefined && ov.round_trip_spread !== null) {
          overrides.round_trip_spread = parseBoolStrict(ov.round_trip_spread, 'round_trip_spread')
        }
        if (ov.use_orderbook_depth !== undefined && ov.use_orderbook_depth !== null) {
          overrides.use_orderbook_depth = parseBoolStrict(ov.use_orderbook_depth, 'use_orderbook_depth')
        }
        if (ov.execution_latency_ms !== undefined && ov.execution_latency_ms !== null) {
          overrides.execution_latency_ms = Math.floor(
            parseFiniteNum(ov.execution_latency_ms, 'execution_latency_ms', { min: 0, max: 60_000 }),
          )
        }
        if (ov.simulate_latency_recheck !== undefined && ov.simulate_latency_recheck !== null) {
          overrides.simulate_latency_recheck = parseBoolStrict(
            ov.simulate_latency_recheck,
            'simulate_latency_recheck',
          )
        }
        if (ov.slippage_stress_bps !== undefined && ov.slippage_stress_bps !== null) {
          overrides.slippage_stress_bps = parseFiniteNum(
            ov.slippage_stress_bps,
            'slippage_stress_bps',
            { min: 0, max: 500 },
          )
        }
      }

      const result = await runReplayBacktest(recording, ctx.settings, overrides, presetName)
      res.json(result)
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  return router
}

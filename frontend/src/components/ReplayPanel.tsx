import { memo, useCallback, useEffect, useState } from 'react'
import type {
  Preset,
  RecordingStatus,
  ReplayRecordingMeta,
  ReplayRunResult,
} from '../types.ts'
import { fmt, safeJson } from '../utils/format.ts'
import { EquityCurveChart } from './AnalyticsPanel.tsx'
import { SectionHeading } from './Common.tsx'

interface ReplayPanelProps {
  presets: Preset[]
  recordingStatus: RecordingStatus | undefined
  onRefreshState: () => Promise<void>
}

interface CompareRun extends ReplayRunResult {
  runId: number
  label: string
}

export const ReplayPanel = memo(function ReplayPanel({
  presets,
  recordingStatus,
  onRefreshState,
}: ReplayPanelProps) {
  const [recordings, setRecordings] = useState<ReplayRecordingMeta[]>([])
  const [selectedId, setSelectedId] = useState('sample-volatile-session')
  const [presetName, setPresetName] = useState('')
  const [thresholdBps, setThresholdBps] = useState('20')
  const [notionalPct, setNotionalPct] = useState('0.37')
  const [autoRebalance, setAutoRebalance] = useState(true)
  const [transferDelays, setTransferDelays] = useState(false)
  const [recordName, setRecordName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [runs, setRuns] = useState<CompareRun[]>([])

  const loadRecordings = useCallback(async () => {
    try {
      const res = await fetch('/api/replay/recordings')
      if (!res.ok) return
      const data = await safeJson<{ recordings?: ReplayRecordingMeta[] }>(res)
      if (Array.isArray(data.recordings)) {
        setRecordings(data.recordings)
      }
    } catch {
      // Ignore transient fetch errors
    }
  }, [])

  useEffect(() => {
    let active = true
    fetch('/api/replay/recordings')
      .then((res) => (res.ok ? safeJson<{ recordings?: ReplayRecordingMeta[] }>(res) : null))
      .then((data) => {
        if (active && data && Array.isArray(data.recordings)) {
          setRecordings(data.recordings)
        }
      })
      .catch(() => {
        // Ignore transient fetch errors
      })
    return () => {
      active = false
    }
  }, [])

  async function toggleRecording() {
    setBusy(true)
    setError(null)
    try {
      if (recordingStatus?.active) {
        const res = await fetch('/api/replay/record/stop', { method: 'POST' })
        const data = await safeJson<{ detail?: string; meta?: ReplayRecordingMeta }>(res)
        if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
        await loadRecordings()
        if (data.meta?.id) setSelectedId(data.meta.id)
      } else {
        const res = await fetch('/api/replay/record/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: recordName.trim() || undefined }),
        })
        const data = await safeJson<{ detail?: string }>(res)
        if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
        setRecordName('')
      }
      await onRefreshState()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function deleteSelectedRecording() {
    if (!selectedId || selectedId === 'sample-volatile-session') return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/replay/recordings/${encodeURIComponent(selectedId)}`, {
        method: 'DELETE',
      })
      const data = await safeJson<{ detail?: string }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      setSelectedId('sample-volatile-session')
      await loadRecordings()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function runBacktest(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const overrides: Record<string, unknown> = {
        auto_rebalance: autoRebalance,
        transfer_delay_enabled: transferDelays,
      }
      if (thresholdBps.trim()) overrides.threshold_bps = Number(thresholdBps)
      if (notionalPct.trim()) overrides.notional_pct = Number(notionalPct)

      const res = await fetch('/api/replay/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recording_id: selectedId,
          preset_name: presetName || undefined,
          overrides,
        }),
      })
      const data = await safeJson<ReplayRunResult & { detail?: string }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)

      const labelParts = [
        presetName ? `preset:${presetName}` : `thr:${thresholdBps || 'def'}bps`,
        transferDelays ? 'delays:on' : 'delays:off',
        autoRebalance ? 'rebal:on' : 'rebal:off',
      ]
      setRuns((prev) => [
        { ...data, runId: Date.now(), label: labelParts.join(' · ') },
        ...prev.slice(0, 7),
      ])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const latest = runs[0] ?? null
  const activeRec = recordings.find((r) => r.id === selectedId)

  return (
    <section className="panel panel--grow">
      <SectionHeading
        title="Replay backtester"
        right={
          <span className="panel__hint">
            {recordingStatus?.active
              ? `REC · ${recordingStatus.frame_count} frames`
              : `${recordings.length} recordings`}
          </span>
        }
      />

      {/* Live market recorder bar */}
      <div className="replay-toolbar">
        <div className="replay-recorder">
          <input
            type="text"
            className="paper-transfer__field mono"
            placeholder="Recording label (optional)…"
            aria-label="Recording label"
            value={recordName}
            onChange={(e) => setRecordName(e.target.value)}
            disabled={busy || Boolean(recordingStatus?.active)}
          />
          <button
            type="button"
            className={`btn btn--sm ${recordingStatus?.active ? 'btn--warn' : 'btn--ghost'}`}
            onClick={() => void toggleRecording()}
            disabled={busy}
          >
            {recordingStatus?.active
              ? `Stop & Save (${recordingStatus.frame_count})`
              : 'Record Live'}
          </button>
        </div>

        {/* Backtest config form */}
        <form className="replay-form" onSubmit={runBacktest}>
          <label className="replay-field">
            <span>Recording</span>
            <div className="replay-select-row">
              <select
                className="paper-transfer__field"
                aria-label="Replay recording"
                value={selectedId}
                onChange={(e) => setSelectedId(e.target.value)}
              >
                {recordings.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} ({r.frame_count}f)
                  </option>
                ))}
              </select>
              {activeRec && !activeRec.builtin && (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => void deleteSelectedRecording()}
                  disabled={busy}
                  title="Delete recording"
                >
                  ×
                </button>
              )}
            </div>
          </label>

          <label className="replay-field">
            <span>Preset</span>
            <select
              className="paper-transfer__field"
              aria-label="Backtest preset"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
            >
              <option value="">Custom overrides</option>
              {presets.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          <label className="replay-field replay-field--sm">
            <span>Min bps</span>
            <input
              type="text"
              className="paper-transfer__field mono"
              value={thresholdBps}
              onChange={(e) => setThresholdBps(e.target.value)}
              inputMode="decimal"
            />
          </label>

          <label className="replay-field replay-field--sm">
            <span>Size %</span>
            <input
              type="text"
              className="paper-transfer__field mono"
              value={notionalPct}
              onChange={(e) => setNotionalPct(e.target.value)}
              inputMode="decimal"
            />
          </label>

          <label className="replay-check">
            <input
              type="checkbox"
              checked={autoRebalance}
              onChange={(e) => setAutoRebalance(e.target.checked)}
            />
            <span>Auto-rebal</span>
          </label>

          <label className="replay-check">
            <input
              type="checkbox"
              checked={transferDelays}
              onChange={(e) => setTransferDelays(e.target.checked)}
            />
            <span>Chain delays</span>
          </label>

          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? 'Running…' : 'Run Backtest'}
          </button>
        </form>
      </div>

      {error && (
        <div className="ticker-add__error" role="alert">
          {error}
        </div>
      )}

      {latest ? (
        <div className="replay-results">
          <div className="kpi-grid">
            <div className="kpi-cell">
              <span className="kpi-cell__label">Net PnL</span>
              <span className={`kpi-cell__val num ${latest.net_pnl >= 0 ? 'pos' : 'neg'}`}>
                {latest.net_pnl >= 0 ? '+' : ''}
                {fmt(latest.net_pnl, 2)}
              </span>
              <span className="kpi-cell__sub">
                gross {fmt(latest.gross_pnl, 2)} · rebal -{fmt(latest.rebalance_cost, 2)}
              </span>
            </div>
            <div className="kpi-cell">
              <span className="kpi-cell__label">Trades / Win %</span>
              <span className="kpi-cell__val num">
                {latest.trades_count} · {fmt(latest.win_rate, 0)}%
              </span>
              <span className="kpi-cell__sub">{latest.transfers_count} transfers</span>
            </div>
            <div className="kpi-cell">
              <span className="kpi-cell__label">Avg net spread</span>
              <span className="kpi-cell__val num pos">+{fmt(latest.avg_net_bps, 1)} bps</span>
              <span className="kpi-cell__sub">{latest.frames_processed} frames</span>
            </div>
            <div className="kpi-cell">
              <span className="kpi-cell__label">Max drawdown</span>
              <span className={`kpi-cell__val num ${latest.max_drawdown > 0 ? 'neg' : ''}`}>
                -{fmt(latest.max_drawdown, 2)}
              </span>
              <span className="kpi-cell__sub">USDT</span>
            </div>
            <div className="kpi-cell">
              <span className="kpi-cell__label">Volume</span>
              <span className="kpi-cell__val num">${fmt(latest.total_volume_quote, 0)}</span>
              <span className="kpi-cell__sub">{latest.recording_id}</span>
            </div>
          </div>

          <div className="analytics-chart-wrap">
            <EquityCurveChart points={latest.equity_curve} height={124} />
          </div>

          {runs.length > 0 && (
            <div className="analytics-subpanel">
              <div className="analytics-subpanel__title">Run comparison ({runs.length})</div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Configuration</th>
                      <th className="data-table__num">Trades</th>
                      <th className="data-table__num">Gross</th>
                      <th className="data-table__num">Rebal</th>
                      <th className="data-table__num">Net PnL</th>
                      <th className="data-table__num">Max DD</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((r) => (
                      <tr key={r.runId}>
                        <td className="mono">{r.label}</td>
                        <td className="data-table__num num">{r.trades_count}</td>
                        <td className="data-table__num num">{fmt(r.gross_pnl, 2)}</td>
                        <td className="data-table__num num muted">-{fmt(r.rebalance_cost, 2)}</td>
                        <td className={`data-table__num num ${r.net_pnl >= 0 ? 'pos' : 'neg'}`}>
                          {r.net_pnl >= 0 ? '+' : ''}
                          {fmt(r.net_pnl, 2)}
                        </td>
                        <td className="data-table__num num">-{fmt(r.max_drawdown, 2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="panel__empty">
          Select a recording (or use the built-in volatile session) and click Run Backtest to compare parameters offline.
        </div>
      )}
    </section>
  )
})

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ArbState, Preset, Spread, TickSnapshot } from './types.ts'

type Theme = 'dark' | 'light'

const FMT4 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 })
const FMT2 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const FMT3 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })
const FMT0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
// Pairs quoted in a sub-cent asset (DOGE/BTC ~ 9.3e-7, XRP/BTC ~ 1.58e-5)
// fall below what 4 decimal places can express — they'd render as "0.0000".
// Switch to significant digits below 1e-4 so they stay readable.
const FMT_SMALL = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 })

function num(s: string): number {
  const n = Number(s)
  return Number.isFinite(n) ? n : 0
}

function fmt(n: number, digits = 4): string {
  if (!Number.isFinite(n)) return '0'
  if (n !== 0 && Math.abs(n) < 1e-4 && digits > 0) {
    return FMT_SMALL.format(n)
  }
  const f = digits <= 0 ? FMT0 : digits <= 2 ? FMT2 : digits <= 3 ? FMT3 : FMT4
  return f.format(n)
}

function bpsStr(s: string): string {
  const v = num(s)
  return `${v >= 0 ? '+' : ''}${fmt(v, 2)} bps`
}

function formatTime(ts: string | null | undefined): string {
  if (!ts) return '—'
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString()
}

async function safeJson<T = Record<string, unknown>>(res: Response): Promise<T> {
  const text = await res.text()
  if (!text) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    return {} as T
  }
}

/** Human label for an exchange ticker. */
function exchangeLabel(key: string): string {
  const labels: Record<string, string> = {
    kraken: 'Kraken',
    gate: 'Gate.io',
    safetrade: 'SafeTrade',
    lbank: 'LBank',
    bigone: 'BigONE',
    bybit: 'Bybit',
  }
  return labels[key] ?? key
}

/* ------------------------------------------------------------------ */
/* Small building blocks                                               */
/* ------------------------------------------------------------------ */

function SectionHeading({
  title,
  right,
}: {
  title: string
  right?: ReactNode
}) {
  return (
    <div className="section-heading">
      <h2>{title}</h2>
      {right && <div className="section-heading__right">{right}</div>}
    </div>
  )
}

function ExchangeBadge({ name }: { name: string }) {
  return <span className={`ex-badge ex-badge--${name}`}>{exchangeLabel(name)}</span>
}

function PriceCell({ tick }: { tick?: TickSnapshot }) {
  if (!tick) return <td className="tk-cell tk-cell--empty">—</td>
  return (
    <td className={`tk-cell${tick.stale ? ' tk-cell--stale' : ''}`}>
      <div className="num tk-cell__bid">{fmt(num(tick.bid))}</div>
      <div className="num tk-cell__ask">{fmt(num(tick.ask))}</div>
    </td>
  )
}

/* ------------------------------------------------------------------ */
/* Settings Drawer Component                                           */
/* ------------------------------------------------------------------ */

/** Select value used for the "+ create new preset" option. */
const PRESET_NEW = '__new__'

/** Decode a preset fee map (stored as a JSON string) into an object. */
function parseFeeMap(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {}
  try {
    const data = JSON.parse(raw)
    return typeof data === 'object' && data !== null ? (data as Record<string, string>) : {}
  } catch {
    return {}
  }
}

/** Parse a stored boolean ("true"/"false"/"1"/"0"/...) into a bool or null. */
function parseBool(raw: string | null | undefined): boolean | null {
  if (raw == null || raw === '') return null
  const v = raw.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true
  if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false
  return null
}

/** Merge server fee values into form state, keeping already-typed entries. */
function mergeFees(
  current: Record<string, string>,
  server: Record<string, string> | null | undefined,
): Record<string, string> {
  if (!server) return current
  const merged = { ...current }
  for (const [ex, v] of Object.entries(server)) {
    if (v && !merged[ex]) merged[ex] = v
  }
  return merged
}

/** Overlay preset fee values onto the form, letting the preset win for listed exchanges. */
function overrideFees(
  current: Record<string, string>,
  raw: string | null | undefined,
): Record<string, string> {
  const server = parseFeeMap(raw)
  const out = { ...current }
  for (const [ex, v] of Object.entries(server)) {
    if (v) out[ex] = v
  }
  return out
}

interface SettingsDrawerProps {
  isOpen: boolean
  onClose: () => void
  state: ArbState | null
  setThreshold: string
  setRebalance: string
  setNotional: string
  setBuffer: string
  setTarget: string
  setNotionalAbs: string
  setMinFill: string
  setLiqDepth: string
  setCooldown: string
  setRebalCost: string
  setCapital: string
  setStopLoss: string
  setBookDepth: string
  setPollInterval: string
  setStaleAfter: string
  setMakerFees: Record<string, string>
  setTakerFees: Record<string, string>
  setMaxFeeToMargin: string
  onThresholdChange: (v: string) => void
  onRebalanceChange: (v: string) => void
  onNotionalChange: (v: string) => void
  onBufferChange: (v: string) => void
  onTargetChange: (v: string) => void
  onNotionalAbsChange: (v: string) => void
  onMinFillChange: (v: string) => void
  onLiqDepthChange: (v: string) => void
  onCooldownChange: (v: string) => void
  onRebalCostChange: (v: string) => void
  onCapitalChange: (v: string) => void
  onStopLossChange: (v: string) => void
  onBookDepthChange: (v: string) => void
  onPollIntervalChange: (v: string) => void
  onStaleAfterChange: (v: string) => void
  onMakerFeeChange: (ex: string, v: string) => void
  onTakerFeeChange: (ex: string, v: string) => void
  onAutoRebalanceChange: (checked: boolean) => void
  onMaxFeeToMarginChange: (v: string) => void
  onFeeCeilingChange: (checked: boolean) => void
  presets: Preset[]
  presetBusy: boolean
  selectedPreset: string | null
  creatingNew: boolean
  presetName: string
  autoRebalance: boolean | null
  feeCeiling: boolean | null
  onSavePreset: (name: string) => Promise<void>
  onDeletePreset: (name: string) => Promise<void>
  onPresetChange: (v: string) => void
  onPresetNameChange: (v: string) => void
  onRebalance: () => void
  onApply: () => void
  hasPending: boolean
  pendingCount: number
  isBusy: boolean
  error: string | null
}

const SettingsDrawer = memo(function SettingsDrawer({
  isOpen,
  onClose,
  state,
  setThreshold,
  setRebalance,
  setNotional,
  setBuffer,
  setTarget,
  setNotionalAbs,
  setMinFill,
  setLiqDepth,
  setCooldown,
  setRebalCost,
  setCapital,
  setStopLoss,
  setBookDepth,
  setPollInterval,
  setStaleAfter,
  setMakerFees,
  setTakerFees,
  setMaxFeeToMargin,
  onThresholdChange,
  onRebalanceChange,
  onNotionalChange,
  onBufferChange,
  onTargetChange,
  onNotionalAbsChange,
  onMinFillChange,
  onLiqDepthChange,
  onCooldownChange,
  onRebalCostChange,
  onCapitalChange,
  onStopLossChange,
  onBookDepthChange,
  onPollIntervalChange,
  onStaleAfterChange,
  onMakerFeeChange,
  onTakerFeeChange,
  onAutoRebalanceChange,
  onMaxFeeToMarginChange,
  onFeeCeilingChange,
  presets,
  presetBusy,
  selectedPreset,
  creatingNew,
  presetName,
  autoRebalance,
  feeCeiling,
  onSavePreset,
  onDeletePreset,
  onPresetChange,
  onPresetNameChange,
  onRebalance,
  onApply,
  hasPending,
  pendingCount,
  isBusy,
  error,
}: SettingsDrawerProps) {
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null)
  const activePresetName = presets.find((p) => p.is_active)?.name ?? ''
  const selectValue = creatingNew ? PRESET_NEW : selectedPreset ?? ''
  return (
    <>
      {isOpen && <div className="drawer-overlay" onClick={onClose} />}
      <div className={`drawer${isOpen ? ' drawer--open' : ''}`} aria-hidden={!isOpen}>
        {isOpen && (
          <>
            <div className="drawer__header">
          <h3 className="drawer__title">Settings</h3>
          <button
            className="drawer__close"
            onClick={onClose}
            aria-label="Close settings"
            type="button"
          >
            ✕
          </button>
        </div>

        <div className="drawer__content">
          <div className="settings-group settings-group--wide">
            <div className="settings-group__title">Presets</div>
            {presets.length === 0 ? (
              <div className="paper-setting__hint">
                No presets saved yet. Edit a setting below, then save it as a
                preset.
              </div>
            ) : (
              <div className="preset-row">
                <select
                  className="preset-select"
                  aria-label="Settings preset"
                  value={selectValue}
                  onChange={(e) => {
                    setDeleteConfirm(null)
                    onPresetChange(e.target.value)
                  }}
                  disabled={presetBusy}
                >
                  <option value="" disabled>
                    — select a preset —
                  </option>
                  {presets.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name}
                      {p.is_active ? ' · active' : ''}
                    </option>
                  ))}
                  <option
                    value={PRESET_NEW}
                    disabled={presetBusy}
                  >
                    + create new preset
                  </option>
                </select>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => setDeleteConfirm(selectedPreset ?? activePresetName)}
                  disabled={presetBusy || (!selectedPreset && !activePresetName)}
                  title="Delete the selected preset (or the active one)"
                >
                  Delete
                </button>
              </div>
            )}
            {deleteConfirm !== null && (
              <div className="preset-delete__confirm">
                <span>Delete {deleteConfirm}?</span>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={async () => {
                    await onDeletePreset(deleteConfirm)
                    setDeleteConfirm(null)
                  }}
                  disabled={presetBusy}
                >
                  Delete
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => setDeleteConfirm(null)}
                >
                  Cancel
                </button>
              </div>
            )}
            {creatingNew && (
              <div className="preset-save">
                <input
                  className="paper-setting__field mono"
                  type="text"
                  placeholder="preset name"
                  value={presetName}
                  onChange={(e) => onPresetNameChange(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => onSavePreset(presetName)}
                  disabled={presetBusy || !presetName.trim() || !hasPending}
                  title="Save current settings as a new preset"
                >
                  Save
                </button>
              </div>
            )}
            {creatingNew && (
              <div className="preset-save__hint">
                Save stores the current settings as a new preset (not active).
                Apply creates it and applies it immediately.
              </div>
            )}
          </div>

          <div className="settings-group">
            <div className="settings-group__title">Entry &amp; sizing</div>
            <label className="paper-setting">
              <span className="paper-setting__name">Threshold (bps)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.threshold_bps ?? '30'}
                value={setThreshold}
                onChange={(e) => onThresholdChange(e.target.value)}
                inputMode="decimal"
              />
              {state?.paper.effective_threshold_min &&
                state.paper.effective_threshold_max &&
                state.paper.effective_threshold_max !==
                  state.paper.effective_threshold_min && (
                  <span className="paper-setting__hint">
                    effective entry {bpsStr(state.paper.effective_threshold_min)} –{' '}
                    {bpsStr(state.paper.effective_threshold_max)}
                  </span>
                )}
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">
                Trade size %
                {state?.paper.notional_pct && state?.paper.notional && (
                  <span className="paper-setting__hint">
                    {' '}= {fmt(num(state.paper.notional), 0)} USDT
                  </span>
                )}
              </span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.notional_pct ?? '0.37'}
                value={setNotional}
                onChange={(e) => onNotionalChange(e.target.value)}
                inputMode="decimal"
                title="Clear this field and hit Apply to switch off percent sizing (empty = disable)"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Absolute notional</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.notional_abs ?? '500'}
                value={setNotionalAbs}
                onChange={(e) => onNotionalAbsChange(e.target.value)}
                inputMode="decimal"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Min fill (quote)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.min_trade_quote ?? '50'}
                value={setMinFill}
                onChange={(e) => onMinFillChange(e.target.value)}
                inputMode="decimal"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Liquidity depth</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={String(state?.paper.liquidity_depth ?? 20)}
                value={setLiqDepth}
                onChange={(e) => onLiqDepthChange(e.target.value)}
                inputMode="numeric"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Cooldown (s)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={String(state?.paper.cooldown ?? 5)}
                value={setCooldown}
                onChange={(e) => onCooldownChange(e.target.value)}
                inputMode="decimal"
              />
            </label>
          </div>

          <div className="settings-group">
            <div className="settings-group__title">Rebalance</div>
            <label className="paper-setting">
              <span className="paper-setting__name">Buffer (trades)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.buffer_trades ?? '1'}
                value={setBuffer}
                onChange={(e) => onBufferChange(e.target.value)}
                inputMode="decimal"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Refill to (trades)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.target_trades ?? '3'}
                value={setTarget}
                onChange={(e) => onTargetChange(e.target.value)}
                inputMode="decimal"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Rebalance min fraction</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.min_fraction ?? '0.1'}
                value={setRebalance}
                onChange={(e) => onRebalanceChange(e.target.value)}
                inputMode="decimal"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">incl. rebalance (bps)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.rebalance_cost_bps ?? '8'}
                value={setRebalCost}
                onChange={(e) => onRebalCostChange(e.target.value)}
                inputMode="decimal"
              />
              <span className="paper-setting__hint">
                fallback when a route's fee can't be priced
              </span>
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Seed capital / venue</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.capital ?? '1000'}
                value={setCapital}
                onChange={(e) => onCapitalChange(e.target.value)}
                inputMode="decimal"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Stop at loss (USDT)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.stop_pnl_loss ?? 'off'}
                value={setStopLoss}
                onChange={(e) => onStopLossChange(e.target.value)}
                inputMode="decimal"
              />
              <span className="paper-setting__hint">
                net PnL · 0 = off
              </span>
            </label>
            <label className="paper-toggle">
              <input
                type="checkbox"
                checked={autoRebalance ?? (state?.paper.auto_rebalance ?? true)}
                onChange={(e) => onAutoRebalanceChange(e.target.checked)}
              />
              <span>Auto-rebalance</span>
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Max fee / margin (×)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={state?.paper.max_fee_to_margin ?? '1.5'}
                value={setMaxFeeToMargin}
                onChange={(e) => onMaxFeeToMarginChange(e.target.value)}
                inputMode="decimal"
              />
              <span className="paper-setting__hint">
                veto a route when its refill fee exceeds this × the band's margin
              </span>
            </label>
            <label className="paper-toggle">
              <input
                type="checkbox"
                checked={feeCeiling ?? (state?.paper.fee_ceiling_enabled ?? true)}
                onChange={(e) => onFeeCeilingChange(e.target.checked)}
              />
              <span>Block unprofitable routes (fee ceiling)</span>
            </label>
          </div>

          <div className="settings-group">
            <div className="settings-group__title">Market data</div>
            <label className="paper-setting">
              <span className="paper-setting__name">Book depth (scan)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={String(state?.paper.orderbook_depth ?? 5)}
                value={setBookDepth}
                onChange={(e) => onBookDepthChange(e.target.value)}
                inputMode="numeric"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Poll interval (s)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={String(state?.paper.poll_interval ?? 1)}
                value={setPollInterval}
                onChange={(e) => onPollIntervalChange(e.target.value)}
                inputMode="decimal"
              />
            </label>
            <label className="paper-setting">
              <span className="paper-setting__name">Stale after (s)</span>
              <input
                className="paper-setting__field mono"
                type="text"
                placeholder={String(state?.paper.stale_after ?? 15)}
                value={setStaleAfter}
                onChange={(e) => onStaleAfterChange(e.target.value)}
                inputMode="decimal"
              />
            </label>
          </div>

          <div className="settings-group settings-group--wide">
            <div className="settings-group__title">Exchange fees (maker / taker %)</div>
            <div className="fee-grid">
              {(state?.exchanges ?? []).map((ex) => (
                <div key={ex} className="fee-grid__row">
                  <ExchangeBadge name={ex} />
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.maker_fees?.[ex] ?? '0.001'}
                    value={setMakerFees[ex] ?? ''}
                    onChange={(e) => onMakerFeeChange(ex, e.target.value)}
                    inputMode="decimal"
                    aria-label={`${exchangeLabel(ex)} maker fee`}
                    title="maker fee (fraction)"
                  />
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.taker_fees?.[ex] ?? '0.001'}
                    value={setTakerFees[ex] ?? ''}
                    onChange={(e) => onTakerFeeChange(ex, e.target.value)}
                    inputMode="decimal"
                    aria-label={`${exchangeLabel(ex)} taker fee`}
                    title="taker fee (fraction)"
                  />
                </div>
              ))}
            </div>
          </div>

          {error && <div className="drawer__error">{error}</div>}
        </div>

            <div className="drawer__footer">
              <button
                type="button"
                className="btn btn--ghost"
                onClick={onRebalance}
                disabled={isBusy}
                title="Refill depleted venues now (lazy rebalance)"
              >
                Rebalance
              </button>
              <span className="drawer__pending" hidden={!hasPending}>
                {pendingCount} pending
              </span>
              <button
                type="button"
                className="btn btn--primary"
                onClick={onApply}
                disabled={isBusy || presetBusy || !hasPending}
              >
                Apply
              </button>
            </div>
          </>
        )}
      </div>
    </>
  )
})

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */

export default function App() {
  const [theme, setThemeState] = useState<Theme>(() =>
    (document.documentElement.dataset.theme as Theme) ?? 'dark',
  )
  const [state, setState] = useState<ArbState | null>(null)
  // Monotonic request counter: a poll started BEFORE a mutation can land
  // AFTER the mutation's own refresh(), overwriting fresh data with a stale
  // snapshot until the next tick. Only the newest response wins.
  const stateSeq = useRef(0)
  const [connected, setConnected] = useState<boolean>(false)
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null)
  const [newSymbol, setNewSymbol] = useState('')
  const [symbolBusy, setSymbolBusy] = useState(false)
  const [symbolError, setSymbolError] = useState<string | null>(null)
  const [paperBusy, setPaperBusy] = useState(false)
  const [paperError, setPaperError] = useState<string | null>(null)
  const [tfAsset, setTfAsset] = useState('')
  const [tfFrom, setTfFrom] = useState('')
  const [tfTo, setTfTo] = useState('')
  const [tfAmount, setTfAmount] = useState('')
  const [setThreshold, setSetThreshold] = useState('')
  const [setRebalance, setSetRebalance] = useState('')
  const [setNotional, setSetNotional] = useState('')
  //: True when the user deliberately emptied the "Trade size %" field. An
  //: empty string must then be SENT (the backend reads "" as "clear to None",
  //: switching percent-sizing off); `put()` drops empty values, so without
  //: this flag the feature is unreachable from the form.
  const [notionalPctCleared, setNotionalPctCleared] = useState(false)
  const [setBuffer, setSetBuffer] = useState('')
  const [setTarget, setSetTarget] = useState('')
  const [setNotionalAbs, setSetNotionalAbs] = useState('')
  const [setMinFill, setSetMinFill] = useState('')
  const [setLiqDepth, setSetLiqDepth] = useState('')
  const [setCooldown, setSetCooldown] = useState('')
  const [setRebalCost, setSetRebalCost] = useState('')
  const [setCapital, setSetCapital] = useState('')
  const [setStopLoss, setSetStopLoss] = useState('')
  const [setBookDepth, setSetBookDepth] = useState('')
  const [setPollInterval, setSetPollInterval] = useState('')
  const [setStaleAfter, setSetStaleAfter] = useState('')
  const [setMakerFees, setSetMakerFees] = useState<Record<string, string>>({})
  const [setTakerFees, setSetTakerFees] = useState<Record<string, string>>({})
  const [setMaxFeeToMargin, setSetMaxFeeToMargin] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [presetBusy, setPresetBusy] = useState(false)
  const [selectedPreset, setSelectedPreset] = useState<string | null>(null)
  const [presetDirty, setPresetDirty] = useState(false)
  const [creatingNew, setCreatingNew] = useState(false)
  const [presetName, setPresetName] = useState('')
  const [setAutoRebalance, setSetAutoRebalance] = useState<boolean | null>(null)
  const [setFeeCeiling, setSetFeeCeiling] = useState<boolean | null>(null)
  const [toggleBusy, setToggleBusy] = useState(false)

  function toggleTheme() {
    setThemeState((prev) => {
      const next: Theme = prev === 'dark' ? 'light' : 'dark'
      document.documentElement.dataset.theme = next
      try {
        localStorage.setItem('arb.theme', next)
      } catch {
        /* ignore */
      }
      return next
    })
  }

  /* Poll the backend state sequentially (chained setTimeout prevents request pileup). */
  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    let activeController: AbortController | null = null

    async function tick() {
      const seq = ++stateSeq.current
      activeController = new AbortController()
      try {
        const res = await fetch('/api/state', { signal: activeController.signal })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = await safeJson<ArbState>(res)
        if (cancelled || seq !== stateSeq.current || !data.paper) return
        setState(data)
        setConnected(true)
        setLastUpdate(new Date())
      } catch {
        if (!cancelled && seq === stateSeq.current) setConnected(false)
      } finally {
        activeController = null
        if (!cancelled) {
          timer = window.setTimeout(tick, 1000)
        }
      }
    }

    void tick()
    return () => {
      cancelled = true
      activeController?.abort()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [])

  /** Force one immediate state refresh (used after mutations). */
  async function refresh() {
    const seq = ++stateSeq.current
    try {
      const res = await fetch('/api/state')
      if (!res.ok) return
      const data = await safeJson<ArbState>(res)
      // A poll that started earlier must not overwrite this fresher result.
      if (seq !== stateSeq.current || !data.paper) return
      setState(data)
      setConnected(true)
      setLastUpdate(new Date())
    } catch {
      if (seq === stateSeq.current) setConnected(false)
    }
  }

  async function addSymbol() {
    const sym = newSymbol.trim()
    if (!sym || symbolBusy) return
    setSymbolBusy(true)
    setSymbolError(null)
    try {
      const res = await fetch('/api/symbols', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: sym }),
      })
      const data = await safeJson<{ detail?: string; symbols?: string[] }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      if (Array.isArray(data.symbols)) {
        setState((prev) => (prev ? { ...prev, symbols: data.symbols! } : prev))
      }
      setNewSymbol('')
    } catch (e) {
      setSymbolError(e instanceof Error ? e.message : String(e))
    } finally {
      setSymbolBusy(false)
    }
  }

  async function removeSymbol(sym: string) {
    if (symbolBusy) return
    setSymbolBusy(true)
    setSymbolError(null)
    try {
      const res = await fetch(
        `/api/symbols?symbol=${encodeURIComponent(sym)}`,
        { method: 'DELETE' },
      )
      const data = await safeJson<{ detail?: string; symbols?: string[] }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      if (Array.isArray(data.symbols)) {
        setState((prev) => (prev ? { ...prev, symbols: data.symbols! } : prev))
      }
    } catch (e) {
      setSymbolError(e instanceof Error ? e.message : String(e))
    } finally {
      setSymbolBusy(false)
    }
  }

  /** Collect every non-empty settings field into a PATCH payload (memoized). */
  const pendingPayload = useMemo<Record<string, unknown>>(() => {
    const payload: Record<string, unknown> = {}
    const put = (key: string, raw: string) => {
      const v = raw.trim()
      if (v) payload[key] = v
    }
    put('threshold_bps', setThreshold)
    put('rebalance_min_fraction', setRebalance)
    // Percent sizing is the ONE field where an empty value carries meaning:
    // "" clears it (the engine falls back to the absolute notional).
    if (setNotional.trim()) payload.notional_pct = setNotional.trim()
    else if (notionalPctCleared) payload.notional_pct = ''
    put('notional_abs', setNotionalAbs)
    put('min_trade_quote', setMinFill)
    put('buffer_trades', setBuffer)
    put('target_trades', setTarget)
    put('max_fee_to_margin', setMaxFeeToMargin)
    put('rebalance_cost_bps', setRebalCost)
    put('capital', setCapital)
    // Stop-limits: sent only when filled. Entering 0 clears the limit (the
    // backend treats 0 / empty as "no limit"), so the field doubles as an
    // off-switch without needing a separate toggle.
    if (setStopLoss.trim()) payload.stop_pnl_loss = setStopLoss.trim()
    if (setLiqDepth.trim()) payload.liquidity_depth = Number(setLiqDepth)
    if (setCooldown.trim()) payload.cooldown = Number(setCooldown)
    if (setBookDepth.trim()) payload.orderbook_depth = Number(setBookDepth)
    if (setPollInterval.trim()) payload.poll_interval = Number(setPollInterval)
    if (setStaleAfter.trim()) payload.stale_after = Number(setStaleAfter)
    const maker: Record<string, string> = {}
    for (const [ex, v] of Object.entries(setMakerFees)) if (v.trim()) maker[ex] = v
    if (Object.keys(maker).length) payload.maker_fees = maker
    const taker: Record<string, string> = {}
    for (const [ex, v] of Object.entries(setTakerFees)) if (v.trim()) taker[ex] = v
    if (Object.keys(taker).length) payload.taker_fees = taker
    if (setAutoRebalance !== null) payload.auto_rebalance = setAutoRebalance
    if (setFeeCeiling !== null) payload.fee_ceiling_enabled = setFeeCeiling
    return payload
  }, [
    setThreshold,
    setRebalance,
    setNotional,
    notionalPctCleared,
    setNotionalAbs,
    setMinFill,
    setBuffer,
    setTarget,
    setMaxFeeToMargin,
    setRebalCost,
    setCapital,
    setStopLoss,
    setLiqDepth,
    setCooldown,
    setBookDepth,
    setPollInterval,
    setStaleAfter,
    setMakerFees,
    setTakerFees,
    setAutoRebalance,
    setFeeCeiling,
  ])

  const pendingCount = Object.keys(pendingPayload).length
  const hasPending = pendingCount > 0

  async function saveSettings(body: object) {
    if (paperBusy) return
    // Validate BEFORE the request: a typo like '1e' or '5.5.5' becomes NaN,
    // and JSON.stringify serialises NaN as null, which the backend reads as
    // "field not sent" — the save would silently do nothing.
    for (const [key, value] of Object.entries(body)) {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        setPaperError(`invalid number: ${key}`)
        return
      }
    }
    setPaperBusy(true)
    setPaperError(null)
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await safeJson<{ detail?: string }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      await refresh()
      // Reset the WHOLE form: leaving stop-loss / auto-rebalance / fee-ceiling
      // behind meant the next PATCH re-sent stale values over the new config.
      clearForm()
    } catch (e) {
      setPaperError(e instanceof Error ? e.message : String(e))
    } finally {
      setPaperBusy(false)
    }
  }

  async function paperAction(endpoint: string, body?: object) {
    if (paperBusy) return
    setPaperBusy(true)
    setPaperError(null)
    try {
      const res = await fetch(`/api/paper/${endpoint}`, {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
      const data = await safeJson<{ detail?: string }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      setTfAmount('')
      await refresh()
    } catch (e) {
      setPaperError(e instanceof Error ? e.message : String(e))
    } finally {
      setPaperBusy(false)
    }
  }

  /** Populate the form from live state, keeping values the user already typed. */
  function loadCurrentSettingsIntoForm() {
    const p = state?.paper
    if (!p) return
    // Fresh load from the live settings: every field is reset to its current
    // value so a previously selected preset (or the user's in-progress edits)
    // can never leak into this context. Edits made after this load are kept
    // because this function is only (re)run on preset change, not on typing.
    setSetThreshold(state?.threshold_bps ?? '')
    setSetRebalance(p.min_fraction ?? '')
    setSetNotional(p.notional_pct ?? '')
    setNotionalPctCleared(false)
    setSetNotionalAbs(p.notional_abs ?? '')
    setSetMinFill(p.min_trade_quote ?? '')
    setSetLiqDepth(String(p.liquidity_depth))
    setSetCooldown(String(p.cooldown))
    setSetBuffer(p.buffer_trades ?? '')
    setSetTarget(p.target_trades ?? '')
    setSetRebalCost(p.rebalance_cost_bps ?? '')
    setSetCapital(p.capital ?? '')
    setSetStopLoss(p.stop_pnl_loss ?? '')
    setSetBookDepth(String(p.orderbook_depth))
    setSetPollInterval(String(p.poll_interval))
    setSetStaleAfter(String(p.stale_after))
    setSetMaxFeeToMargin(p.max_fee_to_margin ?? '')
    setSetAutoRebalance(p.auto_rebalance)
    setSetFeeCeiling(p.fee_ceiling_enabled)
    setSetMakerFees(mergeFees({}, p.maker_fees))
    setSetTakerFees(mergeFees({}, p.taker_fees))
  }

  /** Populate the form from a preset, overlaying its stored values on live settings. */
  function loadPresetSettings(settings: Record<string, string> | undefined) {
    loadCurrentSettingsIntoForm()
    if (!settings) return
    const s = settings
    if (s.threshold_bps !== undefined && s.threshold_bps !== '') setSetThreshold(s.threshold_bps)
    if (s.rebalance_min_fraction !== undefined && s.rebalance_min_fraction !== '')
      setSetRebalance(s.rebalance_min_fraction)
    if (s.notional_pct !== undefined && s.notional_pct !== '') setSetNotional(s.notional_pct)
    if (s.notional_abs !== undefined && s.notional_abs !== '') setSetNotionalAbs(s.notional_abs)
    if (s.min_trade_quote !== undefined && s.min_trade_quote !== '') setSetMinFill(s.min_trade_quote)
    if (s.liquidity_depth !== undefined && s.liquidity_depth !== '') setSetLiqDepth(s.liquidity_depth)
    if (s.cooldown !== undefined && s.cooldown !== '') setSetCooldown(s.cooldown)
    if (s.buffer_trades !== undefined && s.buffer_trades !== '') setSetBuffer(s.buffer_trades)
    if (s.target_trades !== undefined && s.target_trades !== '') setSetTarget(s.target_trades)
    if (s.rebalance_cost_bps !== undefined && s.rebalance_cost_bps !== '')
      setSetRebalCost(s.rebalance_cost_bps)
    if (s.capital !== undefined && s.capital !== '') setSetCapital(s.capital)
    if (s.stop_pnl_loss !== undefined && s.stop_pnl_loss !== '') setSetStopLoss(s.stop_pnl_loss)
    if (s.orderbook_depth !== undefined && s.orderbook_depth !== '') setSetBookDepth(s.orderbook_depth)
    if (s.poll_interval !== undefined && s.poll_interval !== '') setSetPollInterval(s.poll_interval)
    if (s.stale_after !== undefined && s.stale_after !== '') setSetStaleAfter(s.stale_after)
    if (s.max_fee_to_margin !== undefined && s.max_fee_to_margin !== '')
      setSetMaxFeeToMargin(s.max_fee_to_margin)
    const autoRebal = parseBool(s.auto_rebalance)
    const feeCeil = parseBool(s.fee_ceiling_enabled)
    if (autoRebal !== null) setSetAutoRebalance(autoRebal)
    if (feeCeil !== null) setSetFeeCeiling(feeCeil)
    setSetMakerFees((prev) => overrideFees(prev, s.maker_fees))
    setSetTakerFees((prev) => overrideFees(prev, s.taker_fees))
  }

  /** Clear all form fields back to the empty (live) state. */
  function clearForm() {
    setSetThreshold('')
    setSetRebalance('')
    setSetNotional('')
    setNotionalPctCleared(false)
    setSetBuffer('')
    setSetTarget('')
    setSetNotionalAbs('')
    setSetMinFill('')
    setSetLiqDepth('')
    setSetCooldown('')
    setSetRebalCost('')
    setSetCapital('')
    setSetStopLoss('')
    setSetBookDepth('')
    setSetPollInterval('')
    setSetStaleAfter('')
    setSetMaxFeeToMargin('')
    setSetMakerFees({})
    setSetTakerFees({})
    setSetAutoRebalance(null)
    setSetFeeCeiling(null)
    setPresetDirty(false)
  }

  /** Suggest the next free preset name. */
  function nextPresetName(presets: Preset[]): string {
    let n = 1
    const existing = new Set(presets.map((p) => p.name))
    while (existing.has(`preset-${n}`)) n++
    return `preset-${n}`
  }

  /** Serialize the form for storage in a preset (all values as strings). */
  function buildPresetPayload(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(pendingPayload)) {
      if (typeof v === 'number' && !Number.isFinite(v)) {
        throw new Error(`invalid number: ${k}`)
      }
      out[k] = typeof v === 'string' ? v : JSON.stringify(v)
    }
    return out
  }

  /** Apply settings: live, or (create, if needed) and activate the selected/new preset. */
  async function applySettings() {
    if (creatingNew) {
      const name = presetName.trim()
      if (!name) return
      setPresetBusy(true)
      setPaperError(null)
      try {
        const presetSettings = buildPresetPayload()
        const res = await fetch('/api/settings/presets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, settings: presetSettings }),
        })
        const data = await safeJson<{ detail?: string }>(res)
        if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
        const res2 = await fetch('/api/settings/presets/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        })
        const data2 = await safeJson<{ detail?: string }>(res2)
        if (!res2.ok) throw new Error(data2.detail || `HTTP ${res2.status}`)
        await refresh()
        setSelectedPreset(null)
        setCreatingNew(false)
        setPresetName('')
        clearForm()
      } catch (e) {
        setPaperError(e instanceof Error ? e.message : String(e))
      } finally {
        setPresetBusy(false)
      }
    } else if (selectedPreset) {
      setPresetBusy(true)
      setPaperError(null)
      try {
        // When the user edited fields after picking a preset, save & apply those edits;
        // otherwise activate the stored preset as-is.
        const payload = presetDirty
          ? { name: selectedPreset, settings: buildPresetPayload() }
          : { name: selectedPreset }
        const res = await fetch('/api/settings/presets/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const data = await safeJson<{ detail?: string }>(res)
        if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
        await refresh()
        setSelectedPreset(null)
        clearForm()
      } catch (e) {
        setPaperError(e instanceof Error ? e.message : String(e))
      } finally {
        setPresetBusy(false)
      }
    } else {
      await saveSettings(pendingPayload)
    }
  }

  /** Handle preset selection in the drawer. */
  function onPresetChange(v: string) {
    const presetList = state?.presets ?? []
    setPresetDirty(false)
    if (v === PRESET_NEW) {
      setCreatingNew(true)
      setSelectedPreset(null)
      setPresetName(nextPresetName(presetList))
      loadCurrentSettingsIntoForm()
    } else if (v) {
      setCreatingNew(false)
      setSelectedPreset(v)
      const preset = presetList.find((p) => p.name === v)
      loadPresetSettings(preset?.settings)
    } else {
      setCreatingNew(false)
      setSelectedPreset(null)
      clearForm()
    }
  }

  /** Save the current settings as a named preset and select it. */
  async function savePreset(name: string) {
    if (presetBusy || !name.trim()) return
    setPresetBusy(true)
    setPaperError(null)
    try {
      const presetSettings = buildPresetPayload()
      const res = await fetch('/api/settings/presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), settings: presetSettings }),
      })
      const data = await safeJson<{ detail?: string }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      await refresh()
      setSelectedPreset(name.trim())
      setPresetDirty(false)
      setCreatingNew(false)
      setPresetName('')
    } catch (e) {
      setPaperError(e instanceof Error ? e.message : String(e))
    } finally {
      setPresetBusy(false)
    }
  }

  /** Delete a named preset. */
  async function deletePreset(name: string) {
    if (presetBusy) return
    setPresetBusy(true)
    setPaperError(null)
    try {
      const res = await fetch(`/api/settings/presets/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      })
      const data = await safeJson<{ detail?: string }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      await refresh()
      if (selectedPreset === name) {
        setSelectedPreset(null)
        clearForm()
      }
    } catch (e) {
      setPaperError(e instanceof Error ? e.message : String(e))
    } finally {
      setPresetBusy(false)
    }
  }

  /** Flip trading for one pair or one venue (paper execution only). */
  async function toggleTrading(kind: 'symbol' | 'exchange', key: string, enabled: boolean) {
    if (toggleBusy) return
    setToggleBusy(true)
    setPaperError(null)
    try {
      const res = await fetch('/api/paper/trading-toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, key, enabled }),
      })
      if (!res.ok) {
        const data = await safeJson<{ detail?: string }>(res)
        throw new Error(data.detail || `HTTP ${res.status}`)
      }
      await refresh()
    } catch (e) {
      setPaperError(e instanceof Error ? e.message : String(e))
    } finally {
      setToggleBusy(false)
    }
  }

  const exchanges = state?.exchanges ?? []
  const symbols = useMemo(
    () => state?.symbols ?? ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'],
    [state?.symbols],
  )
  const disabledSymbols = state?.paper.disabled_symbols ?? []
  const disabledExchanges = state?.paper.disabled_exchanges ?? []

  /* The backend already filters opportunities down to enabled venues/pairs. */
  const visibleOpportunities = state?.opportunities ?? []

  /* Best opportunity currently in view (for the hero strip). */
  const bestOpp = useMemo(
    () =>
      (state?.opportunities ?? []).reduce<Spread | null>(
        (best, o) => (best === null || num(o.net_bps) > num(best.net_bps) ? o : best),
        null,
      ),
    [state?.opportunities],
  )

  /* Compact per-symbol best spread (for the top row). */
  const bestBySymbol = useMemo(() => {
    const out: Record<string, { spread: number; leg: string }> = {}
    for (const [sym, spreads] of Object.entries(state?.spreads ?? {})) {
      const best = spreads[0]
      if (best) out[sym] = { spread: num(best.net_bps), leg: `${best.buy_exchange}→${best.sell_exchange}` }
    }
    return out
  }, [state?.spreads])

  /* Assets to show in the balances table: every base/quote leg of the watched pairs. */
  const balanceAssets = useMemo(() => {
    const assets: string[] = []
    for (const sym of symbols) {
      const [base, quote] = sym.split(/[/-]/)
      for (const a of [base, quote]) {
        if (a && !assets.includes(a)) assets.push(a)
      }
    }
    return assets
  }, [symbols])

  /* Default the transfer dropdowns once state arrives, so the form is usable
     without a first click: prefer an asset the chosen source actually holds. */
  const tfSourceBalance = (ex: string, asset: string) =>
    num(state?.paper.balances?.[ex]?.[asset] ?? '0')
  const affordable = useMemo(
    () =>
      balanceAssets.filter(
        (a) => tfFrom !== '' && num(state?.paper.balances?.[tfFrom]?.[a] ?? '0') > 0,
      ),
    [balanceAssets, tfFrom, state?.paper.balances],
  )
  const assetDefault = affordable[0] ?? balanceAssets[0] ?? ''
  // The asset actually used by the form: tfAsset may have been removed from the
  // watchlist since it was chosen, in which case silently falling back to
  // assetDefault would submit a symbol the dropdown no longer shows.
  const activeAsset = balanceAssets.includes(tfAsset) ? tfAsset : assetDefault

  const pnlNet = num(state?.paper.pnl_net ?? '0')
  const pnlNetAcc = pnlNet >= 0 ? 'green' : 'red'

  return (
    <div className="app">
      {/* Sticky Header with Net PnL */}
      <header className="sticky-header" role="banner">
        <div className="sticky-header__left">
          <div className="topbar__brand">
            <span className="topbar__dot" aria-hidden="true" />
            <span className="topbar__title">PaperCannon</span>
            <span className="topbar__tag">paper</span>
          </div>
        </div>

        <div className="sticky-header__center" />

        <div className="sticky-header__right">
          <span className="topbar__time mono">
            {lastUpdate ? lastUpdate.toLocaleTimeString() : '—'}
          </span>
          <button
            type="button"
            className="sticky-header__settings-btn"
            onClick={() => setSettingsOpen(true)}
            aria-label="Open settings"
            title="Settings"
          >
            {/* Same 16px / 1.8-stroke outline style as the theme toggle: an
                emoji gear rendered differently on every OS and looked pasted
                in next to the hand-drawn sun/moon icons. */}
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.8" />
              <path
                d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="theme-toggle"
            onClick={toggleTheme}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            aria-pressed={theme === 'light'}
          >
            {theme === 'dark' ? (
              /* sun */
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle cx="12" cy="12" r="4" stroke="currentColor" strokeWidth="1.8" />
                <path
                  d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              /* moon */
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                  d="M21 12.8A8.5 8.5 0 0 1 11.2 3a8.5 8.5 0 1 0 9.8 9.8Z"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>
        </div>
      </header>

      {/* Two-column layout */}
      <div className="layout">
        {/* Left column: Market & Execution (60%) */}
        <main className="layout__left">
          {/* Hero strip: current best opportunity + net PnL */}
          <div className="hero-row">
          <section className={bestOpp ? 'hero' : 'hero hero--empty'}>
            {bestOpp ? (
              <>
                <div className="hero__main">
                  <div className="hero__label">Best opportunity</div>
                  <div className="hero__value num hero__value--green">
                    {bpsStr(bestOpp.net_bps)}
                  </div>
                  <div className="hero__leg">
                    {bestOpp.symbol} · buy on{' '}
                    <strong>{exchangeLabel(bestOpp.buy_exchange)}</strong> · sell on{' '}
                    <strong>{exchangeLabel(bestOpp.sell_exchange)}</strong>
                  </div>
                </div>
                <div className="hero__side">
                  <div className="hero__kv">
                    <span className="hero__k">buy @</span>
                    <span className="num">{fmt(num(bestOpp.buy_price))}</span>
                  </div>
                  <div className="hero__kv">
                    <span className="hero__k">sell @</span>
                    <span className="num">{fmt(num(bestOpp.sell_price))}</span>
                  </div>
                  <div className="hero__kv">
                    <span className="hero__k">fees</span>
                    <span className="num">{fmt(num(bestOpp.total_fees) * 100, 3)}%</span>
                  </div>
                  <div className="hero__kv">
                    <span className="hero__k">slippage</span>
                    <span className="num">{fmt(num(bestOpp.slippage) * 100, 3)}%</span>
                  </div>
                </div>
              </>
            ) : (
              <div className="hero__main">
                <div className="hero__label">Best opportunity</div>
                <div className="hero__value num">—</div>
                <div className="hero__leg">
                  No spread above {state ? bpsStr(state.threshold_bps) : 'threshold'} yet.
                  Waiting for a cross-exchange edge…
                </div>
              </div>
            )}
          </section>

          {/* Net PnL tile, sits to the right of Best opportunity */}
          {state?.paper.enabled && (
            <section className={`pnl-tile pnl-tile--${pnlNetAcc}`} aria-live="polite" aria-atomic="true">
              <div className="pnl-tile__label">Net PnL</div>
              <div className="pnl-tile__value num">
                {pnlNet >= 0 ? '+' : ''}{fmt(pnlNet, 4)}
              </div>
              <div className="pnl-tile__unit mono">USDT</div>
              <div className="pnl-tile__breakdown mono">
                <span>gross {fmt(num(state.paper.pnl_gross), 2)}</span>
                <span>rebal −{fmt(num(state.paper.rebalance_cost_quote), 2)}</span>
              </div>
              {state.paper.halt_reason && (
                <div className="pnl-tile__halt mono" role="status">
                  Halted: {state.paper.halt_reason}
                </div>
              )}
            </section>
          )}
          </div>

          {/* Tickers + symbol management */}
          <section className="panel panel--tickers">
            <SectionHeading
              title="Tickers"
              right={
                <span className="panel__hint">
                  bid / ask · {symbols.length} pairs
                </span>
              }
            />
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Pair</th>
                    {exchanges.map((e) => {
                      const on = !disabledExchanges.includes(e)
                      return (
                        <th key={e} className="data-table__ex">
                          <div className="ex-head">
                            <ExchangeBadge name={e} />
                            <button
                              type="button"
                              className={`trade-toggle${on ? ' trade-toggle--on' : ''}`}
                              onClick={() => toggleTrading('exchange', e, !on)}
                              disabled={toggleBusy}
                              aria-pressed={on}
                              aria-label={`Trading on ${exchangeLabel(e)}: ${on ? 'enabled' : 'disabled'}`}
                              title={on ? `Disable trading on ${exchangeLabel(e)}` : `Enable trading on ${exchangeLabel(e)}`}
                            >
                              {on ? 'on' : 'off'}
                            </button>
                          </div>
                        </th>
                      )
                    })}
                    <th className="data-table__num">Net bps</th>
                  </tr>
                </thead>
                <tbody>
                  {symbols.map((sym) => {
                    const symOn = !disabledSymbols.includes(sym)
                    return (
                    <tr key={sym} className={symOn ? undefined : 'row--off'}>
                      <td className="data-table__pair mono">
                        <div className="pair-cell">
                          <span className="pair-name">{sym}</span>
                          <button
                            type="button"
                            className={`trade-toggle${symOn ? ' trade-toggle--on' : ''}`}
                            onClick={() => toggleTrading('symbol', sym, !symOn)}
                            disabled={toggleBusy}
                            aria-pressed={symOn}
                            aria-label={`Trading ${sym}: ${symOn ? 'enabled' : 'disabled'}`}
                            title={symOn ? `Disable trading ${sym}` : `Enable trading ${sym}`}
                          >
                            {symOn ? 'on' : 'off'}
                          </button>
                          <button
                            type="button"
                            className="row-remove"
                            onClick={() => removeSymbol(sym)}
                            disabled={symbolBusy}
                            aria-label={`Remove ${sym}`}
                            title={`Remove ${sym}`}
                          >
                            ×
                          </button>
                        </div>
                      </td>
                      {exchanges.map((e) => (
                        <PriceCell key={e} tick={state?.ticks?.[sym]?.[e]} />
                      ))}
                      <td className="data-table__num">
                        {bestBySymbol[sym] ? (
                          <>
                            <div
                              className={`num tk-bps ${bestBySymbol[sym].spread >= 0 ? 'pos' : 'neg'}`}
                            >
                              {bpsStr(String(bestBySymbol[sym].spread))}
                            </div>
                            <div className="tk-leg num">{bestBySymbol[sym].leg}</div>
                          </>
                        ) : (
                          <span className="tk-cell--empty">—</span>
                        )}
                      </td>
                    </tr>
                    )
                  })}
                  {symbols.length === 0 && (
                    <tr>
                      <td colSpan={exchanges.length + 2} className="tk-cell--empty">
                        No pairs watched. Add one below.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <form
              className="ticker-add"
              onSubmit={(e) => {
                e.preventDefault()
                addSymbol()
              }}
            >
              <input
                className="ticker-add__input mono"
                type="text"
                placeholder="Add pair — e.g. BTC/USDT, DOGE/USDT, XRP-USDT…"
                value={newSymbol}
                onChange={(e) => setNewSymbol(e.target.value)}
                spellCheck={false}
                autoComplete="off"
              />
              <button
                type="submit"
                className="btn btn--primary"
                disabled={symbolBusy || !newSymbol.trim()}
              >
                {symbolBusy ? 'Adding…' : 'Add'}
              </button>
            </form>
            {symbolError && <div className="ticker-add__error">{symbolError}</div>}
            {!state?.ticks && (
              <div className="panel__empty">Waiting for first tick snapshot…</div>
            )}
          </section>

          {/* Executed trades */}
          <section className="panel">
            <SectionHeading
              title="Trades log"
              right={
                state?.paper.trades?.length ? (
                  <span className="panel__count">
                    {Math.min(25, state.paper.trades.length)} of {state.paper.trades.length}
                  </span>
                ) : null
              }
            />
            {state?.paper.trades?.length ? (
              <div className="table-wrap table-wrap--scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Pair</th>
                      <th className="data-table__num">Amount</th>
                      <th className="data-table__num">Buy @</th>
                      <th className="data-table__num">Sell @</th>
                      <th className="data-table__num">Fees</th>
                      <th className="data-table__num">PnL</th>
                      <th className="data-table__num">At</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.paper.trades.slice(0, 25).map((t, idx) => (
                      <tr key={`${t.ts}-${t.symbol}-${t.buy_exchange}-${t.sell_exchange}-${idx}`}>
                        <td className="data-table__pair mono">{t.symbol}</td>
                        <td className="data-table__num num">{fmt(num(t.amount), 4)}</td>
                        <td className="data-table__num num">
                          <span className="venue-price">
                            <ExchangeBadge name={t.buy_exchange} />
                            <span>{fmt(num(t.buy_price))}</span>
                          </span>
                        </td>
                        <td className="data-table__num num">
                          <span className="venue-price">
                            <ExchangeBadge name={t.sell_exchange} />
                            <span>{fmt(num(t.sell_price))}</span>
                          </span>
                        </td>
                        <td className="data-table__num num">{fmt(num(t.fees), 4)}</td>
                        <td
                          className={`data-table__num num ${num(t.pnl) >= 0 ? 'pos' : 'neg'}`}
                        >
                          {num(t.pnl) >= 0 ? '+' : ''}
                          {fmt(num(t.pnl), 4)}
                        </td>
                        <td className="data-table__num mono muted">
                          {formatTime(t.ts)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="panel__empty">
                {state?.paper.enabled
                  ? 'No trades executed yet — waiting for a spread above threshold.'
                  : 'Paper engine is paused.'}
              </div>
            )}
          </section>

          {/* Recent opportunities */}
          <section className="panel">
            <SectionHeading
              title="Recent opportunities"
              right={
                state ? (
                  <span className="panel__count">
                    {Math.min(40, visibleOpportunities.length)} of {visibleOpportunities.length} logged
                  </span>
                ) : null
              }
            />
            {state && visibleOpportunities.length === 0 ? (
              <div className="panel__empty">
                No opportunities above {bpsStr(state.threshold_bps)} have been detected yet.
                This is normal for liquid pairs.
              </div>
            ) : (
              <div className="table-wrap table-wrap--scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Pair</th>
                      <th className="data-table__num">Buy @</th>
                      <th className="data-table__num">Sell @</th>
                      <th className="data-table__num">Fees</th>
                      <th className="data-table__num">Slippage</th>
                      <th className="data-table__num">Net bps</th>
                      <th className="data-table__num">Fillable (quote)</th>
                      <th className="data-table__num">At</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleOpportunities.slice(0, 40).map((o, idx) => (
                      <tr key={`${o.ts ?? ''}-${o.symbol}-${o.buy_exchange}-${o.sell_exchange}-${idx}`}>
                        <td className="data-table__pair mono">{o.symbol}</td>
                        <td className="data-table__num num">
                          <span className="venue-price">
                            <ExchangeBadge name={o.buy_exchange} />
                            <span>{fmt(num(o.buy_price))}</span>
                          </span>
                        </td>
                        <td className="data-table__num num">
                          <span className="venue-price">
                            <ExchangeBadge name={o.sell_exchange} />
                            <span>{fmt(num(o.sell_price))}</span>
                          </span>
                        </td>
                        <td className="data-table__num num">
                          {fmt(num(o.total_fees) * 100, 3)}%
                        </td>
                        <td className="data-table__num num">
                          {fmt(num(o.slippage) * 100, 3)}%
                        </td>
                        <td className="data-table__num num pos">{bpsStr(o.net_bps)}</td>
                        <td className="data-table__num num">
                          {o.fillable_quote !== null
                            ? fmt(num(o.fillable_quote), 2) + ' USDT'
                            : '—'}
                        </td>
                        <td className="data-table__num mono muted">
                          {formatTime(o.ts)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </main>

        {/* Right column: Portfolio & Control (40%) */}
        <aside className="layout__right">
          {/* Paper trading status & controls */}
          <section className="panel">
            <SectionHeading
              title="Paper trading"
              right={
                <span className="paper-status">
                  <span
                    className={`conn__dot ${state?.paper.enabled ? 'paper-on' : 'paper-off'}`}
                    aria-hidden="true"
                  />
                  {state?.paper.enabled ? 'executing' : 'paused'}
                </span>
              }
            />

            {/* Paper controls: pause/resume, reset, manual transfer */}
            <div className="paper-controls">
              <div className="paper-controls__btns">
                <button
                  type="button"
                  className={`btn ${state?.paper.enabled ? 'btn--warn' : 'btn--primary'}`}
                  onClick={() =>
                    paperAction(state?.paper.enabled ? 'pause' : 'resume')
                  }
                  disabled={paperBusy}
                >
                  {state?.paper.enabled ? 'Pause' : 'Resume'}
                </button>
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => paperAction('reset')}
                  disabled={paperBusy}
                >
                  Reset
                </button>
              </div>

              {paperError && <div className="paper-controls__error">{paperError}</div>}
            </div>

            {/* Balances table: rows = assets from watched pairs, columns = exchanges */}
            <SectionHeading
              title="Balances"
              right={<span className="panel__hint">{balanceAssets.length} assets</span>}
            />
            <div className="table-wrap">
              <table className="data-table data-table--balances">
                <thead>
                  <tr>
                    <th>Asset</th>
                    {exchanges.map((ex) => (
                      <th key={ex} className="data-table__num">
                        <ExchangeBadge name={ex} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {balanceAssets.map((asset) => (
                    <tr key={asset}>
                      <td className="data-table__pair mono">{asset}</td>
                      {exchanges.map((ex) => {
                        const v = state?.paper.balances?.[ex]?.[asset]
                        return (
                          <td key={ex} className="data-table__num num">
                            {v === undefined ? (
                              <span className="tk-cell--empty">—</span>
                            ) : (
                              <span className={num(v) > 0 ? '' : 'muted'}>{fmt(num(v), 4)}</span>
                            )}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                  {balanceAssets.length === 0 && (
                    <tr>
                      <td colSpan={exchanges.length + 1} className="tk-cell--empty">
                        No pairs watched yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Rebalance flags */}
            {Object.entries(state?.paper.rebalance ?? {}).length > 0 && (
              <div className="rebalance">
                {Object.entries(state?.paper.rebalance ?? {}).map(([ex, assets]) => (
                  <span key={ex} className="rebalance__flag">
                    <ExchangeBadge name={ex} /> rebalance:{' '}
                    <span className="mono">{assets.join(', ')}</span>
                  </span>
                ))}
              </div>
            )}

            {/* Cost-aware gate summary lives in Settings, next to Threshold. */}

            {/* Withdrawal fees paid: asset × venue matrix, full width, same
                shape as Balances — every watched asset on every venue. */}
            {state && (
              <>
                <SectionHeading
                  title="Withdrawal fees paid"
                  right={<span className="panel__hint">asset × venue</span>}
                />
                <div className="table-wrap">
                  <table className="data-table data-table--fees">
                    <thead>
                      <tr>
                        <th>Asset</th>
                        {exchanges.map((ex) => (
                          <th key={ex} className="data-table__num">
                            <ExchangeBadge name={ex} />
                          </th>
                        ))}
                        <th className="data-table__num data-table__total">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {balanceAssets.map((asset) => {
                        // Everything is priced in USDT: summing raw coin units
                        // across BTC/ETH/USDT is meaningless, so the matrix shows
                        // comparable amounts only.
                        const fq = state.paper.withdrawal_fees_quote ?? {}
                        const rowTotal = num(
                          state.paper.withdrawal_fees_quote_totals?.by_asset?.[asset] ?? '0',
                        )
                        return (
                          <tr key={asset}>
                            <td className="data-table__pair mono">{asset}</td>
                            {exchanges.map((ex) => {
                              const v = num(fq[ex]?.[asset] ?? '0')
                              return (
                                <td key={ex} className="data-table__num num">
                                  {v > 0 ? fmt(v, 2) : <span className="tk-cell--empty">—</span>}
                                </td>
                              )
                            })}
                            <td className="data-table__num num data-table__total">
                              {rowTotal > 0 ? fmt(rowTotal, 2) : <span className="tk-cell--empty">—</span>}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td className="data-table__total">Total</td>
                        {exchanges.map((ex) => {
                          const colTotal = num(
                            state.paper.withdrawal_fees_quote_totals?.by_exchange?.[ex] ?? '0',
                          )
                          return (
                            <td key={ex} className="data-table__num num">
                              {colTotal > 0 ? fmt(colTotal, 2) : <span className="tk-cell--empty">—</span>}
                            </td>
                          )
                        })}
                        <td className="data-table__num num data-table__grand data-table__total">
                          {(() => {
                            const usd = num(
                              state.paper.withdrawal_fees_quote_totals?.grand ?? '0',
                            )
                            return usd > 0 ? fmt(usd, 2) : <span className="tk-cell--empty">—</span>
                          })()}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </>
            )}

            {/* Rebalance moves: manual transfer + history table */}
            {state && (
              <>
                <SectionHeading title="Rebalance moves" />

                {/* Manual transfer: dropdowns instead of free-text, so a typo
                    cannot fail the transfer or name an unknown venue/asset. */}
                <form
                  className="paper-transfer paper-transfer--panel"
                  onSubmit={(e) => {
                    e.preventDefault()
                    paperAction('transfer', {
                      asset: activeAsset,
                      from_exchange: tfFrom,
                      to_exchange: tfTo,
                      amount: tfAmount.trim(),
                    })
                  }}
                >
                  <select
                    className="paper-transfer__field"
                    value={activeAsset}
                    onChange={(e) => setTfAsset(e.target.value)}
                    aria-label="Asset to transfer"
                  >
                    {balanceAssets.map((a) => {
                      const have = tfFrom ? tfSourceBalance(tfFrom, a) : 0
                      return (
                        <option key={a} value={a}>
                          {a}{tfFrom ? ` · ${fmt(have, 4)}` : ''}
                        </option>
                      )
                    })}
                  </select>
                  <select
                    className="paper-transfer__field paper-transfer__field--ex"
                    value={tfFrom}
                    onChange={(e) => setTfFrom(e.target.value)}
                    aria-label="From exchange"
                  >
                    <option value="">from…</option>
                    {exchanges.map((ex) => (
                      <option key={ex} value={ex} disabled={ex === tfTo}>
                        {exchangeLabel(ex)}
                      </option>
                    ))}
                  </select>
                  <span className="route-arrow">→</span>
                  <select
                    className="paper-transfer__field paper-transfer__field--ex"
                    value={tfTo}
                    onChange={(e) => setTfTo(e.target.value)}
                    aria-label="To exchange"
                  >
                    <option value="">to…</option>
                    {exchanges.map((ex) => (
                      <option key={ex} value={ex} disabled={ex === tfFrom}>
                        {exchangeLabel(ex)}
                      </option>
                    ))}
                  </select>
                  <input
                    className="paper-transfer__field mono"
                    placeholder="amount"
                    value={tfAmount}
                    onChange={(e) => setTfAmount(e.target.value)}
                    inputMode="decimal"
                    aria-label="Amount"
                  />
                  <button
                    type="submit"
                    className="btn btn--ghost"
                    disabled={
                      paperBusy ||
                      !activeAsset ||
                      !tfFrom ||
                      !tfTo ||
                      !tfAmount.trim() ||
                      tfFrom === tfTo
                    }
                  >
                    Transfer
                  </button>
                </form>

                {state.paper.transfers?.length > 0 ? (
                  <div className="table-wrap">
                    <table className="data-table data-table--transfers">
                      <thead>
                        <tr>
                          <th>Asset</th>
                          <th>From</th>
                          <th>To</th>
                          <th className="data-table__net">Network</th>
                          <th className="data-table__num">Amount</th>
                          <th className="data-table__num">Fee</th>
                        </tr>
                      </thead>
                      <tbody>
                        {state.paper.transfers.slice(0, 6).map((t, idx) => (
                          <tr key={t.id ?? `${idx}-${t.asset}-${t.from_exchange}-${t.to_exchange}-${t.amount}`}>
                            <td className="mono">{t.asset}</td>
                            <td><ExchangeBadge name={t.from_exchange} /></td>
                            <td><ExchangeBadge name={t.to_exchange} /></td>
                            <td className="mono data-table__net">{t.network ?? '—'}</td>
                            <td className="data-table__num num">{fmt(num(t.amount), 2)}</td>
                            <td className="data-table__num num muted">{fmt(num(t.fee), 4)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="panel__empty">No moves yet.</div>
                )}
              </>
            )}
          </section>
        </aside>
      </div>

      {/* Settings Drawer */}
      <SettingsDrawer
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        state={state}
        setThreshold={setThreshold}
        setRebalance={setRebalance}
        setNotional={setNotional}
        setBuffer={setBuffer}
        setTarget={setTarget}
        setNotionalAbs={setNotionalAbs}
        setMinFill={setMinFill}
        setLiqDepth={setLiqDepth}
        setCooldown={setCooldown}
        setRebalCost={setRebalCost}
        setCapital={setCapital}
        setStopLoss={setStopLoss}
        setBookDepth={setBookDepth}
        setPollInterval={setPollInterval}
        setStaleAfter={setStaleAfter}
        setMakerFees={setMakerFees}
        setTakerFees={setTakerFees}
        setMaxFeeToMargin={setMaxFeeToMargin}
        onThresholdChange={(v) => { setSetThreshold(v); setPresetDirty(true) }}
        onRebalanceChange={(v) => { setSetRebalance(v); setPresetDirty(true) }}
        onNotionalChange={(v) => {
          setSetNotional(v)
          // Empty = "clear percent sizing"; any keystroke undoes that intent.
          setNotionalPctCleared(v.trim() === '')
          setPresetDirty(true)
        }}
        onBufferChange={(v) => { setSetBuffer(v); setPresetDirty(true) }}
        onTargetChange={(v) => { setSetTarget(v); setPresetDirty(true) }}
        onNotionalAbsChange={(v) => { setSetNotionalAbs(v); setPresetDirty(true) }}
        onMinFillChange={(v) => { setSetMinFill(v); setPresetDirty(true) }}
        onLiqDepthChange={(v) => { setSetLiqDepth(v); setPresetDirty(true) }}
        onCooldownChange={(v) => { setSetCooldown(v); setPresetDirty(true) }}
        onRebalCostChange={(v) => { setSetRebalCost(v); setPresetDirty(true) }}
        onCapitalChange={(v) => { setSetCapital(v); setPresetDirty(true) }}
        onStopLossChange={(v) => { setSetStopLoss(v); setPresetDirty(true) }}
        onBookDepthChange={(v) => { setSetBookDepth(v); setPresetDirty(true) }}
        onPollIntervalChange={(v) => { setSetPollInterval(v); setPresetDirty(true) }}
        onStaleAfterChange={(v) => { setSetStaleAfter(v); setPresetDirty(true) }}
        onMakerFeeChange={(ex, v) => {
          setSetMakerFees((p) => ({ ...p, [ex]: v }))
          setPresetDirty(true)
        }}
        onTakerFeeChange={(ex, v) => {
          setSetTakerFees((p) => ({ ...p, [ex]: v }))
          setPresetDirty(true)
        }}
        onAutoRebalanceChange={(v) => { setSetAutoRebalance(v); setPresetDirty(true) }}
        onMaxFeeToMarginChange={(v) => { setSetMaxFeeToMargin(v); setPresetDirty(true) }}
        onFeeCeilingChange={(v) => { setSetFeeCeiling(v); setPresetDirty(true) }}
        presets={state?.presets ?? []}
        presetBusy={presetBusy}
        selectedPreset={selectedPreset}
        creatingNew={creatingNew}
        presetName={presetName}
        autoRebalance={setAutoRebalance}
        feeCeiling={setFeeCeiling}
        onSavePreset={savePreset}
        onDeletePreset={deletePreset}
        onPresetChange={onPresetChange}
        onPresetNameChange={setPresetName}
        onRebalance={() => paperAction('rebalance')}
        onApply={applySettings}
        hasPending={hasPending}
        pendingCount={pendingCount}
        isBusy={paperBusy}
        error={paperError}
      />

      <footer className="footer">
        <span className={`conn ${connected ? 'conn--ok' : 'conn--down'}`}>
          <span className="conn__dot" aria-hidden="true" />
          {connected ? 'live' : 'offline'}
        </span>
      </footer>
    </div>
  )
}

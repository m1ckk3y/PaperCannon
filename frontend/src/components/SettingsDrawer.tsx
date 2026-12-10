import { memo, useEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react'
import type { ArbState, Preset } from '../types.ts'
import {
  bpsStr,
  exchangeLabel,
  fmt,
  mergeFees,
  num,
  overrideFees,
  parseBool,
  safeJson,
} from '../utils/format.ts'
import { ExchangeBadge } from './Common.tsx'

/** Select value used for the "+ create new preset" option. */
const PRESET_NEW = '__new__'

interface SettingsFormState {
  threshold: string
  rebalance: string
  notional: string
  notionalPctCleared: boolean
  buffer: string
  target: string
  notionalAbs: string
  minFill: string
  liqDepth: string
  cooldown: string
  rebalCost: string
  capital: string
  stopLoss: string
  bookDepth: string
  pollInterval: string
  staleAfter: string
  maxFeeToMargin: string
  executionLatencyMs: string
  transferDelayScale: string
  alertMinBps: string
  alertWebhookUrl: string
  alertWebhookTouched: boolean
  makerFees: Record<string, string>
  takerFees: Record<string, string>
  autoRebalance: boolean | null
  feeCeiling: boolean | null
  simulateLatencyRecheck: boolean | null
  transferDelayEnabled: boolean | null
  alertSound: boolean | null
  alertOnHalt: boolean | null
}

const EMPTY_FORM: SettingsFormState = {
  threshold: '',
  rebalance: '',
  notional: '',
  notionalPctCleared: false,
  buffer: '',
  target: '',
  notionalAbs: '',
  minFill: '',
  liqDepth: '',
  cooldown: '',
  rebalCost: '',
  capital: '',
  stopLoss: '',
  bookDepth: '',
  pollInterval: '',
  staleAfter: '',
  maxFeeToMargin: '',
  executionLatencyMs: '',
  transferDelayScale: '',
  alertMinBps: '',
  alertWebhookUrl: '',
  alertWebhookTouched: false,
  makerFees: {},
  takerFees: {},
  autoRebalance: null,
  feeCeiling: null,
  simulateLatencyRecheck: null,
  transferDelayEnabled: null,
  alertSound: null,
  alertOnHalt: null,
}

type StringFormField = Exclude<
  keyof SettingsFormState,
  | 'makerFees'
  | 'takerFees'
  | 'notionalPctCleared'
  | 'alertWebhookTouched'
  | 'autoRebalance'
  | 'feeCeiling'
  | 'simulateLatencyRecheck'
  | 'transferDelayEnabled'
  | 'alertSound'
  | 'alertOnHalt'
>

type BoolFormField =
  | 'autoRebalance'
  | 'feeCeiling'
  | 'simulateLatencyRecheck'
  | 'transferDelayEnabled'
  | 'alertSound'
  | 'alertOnHalt'

type FormAction =
  | { type: 'set'; field: StringFormField; value: string }
  | { type: 'setNotional'; value: string }
  | { type: 'setWebhook'; value: string }
  | { type: 'setFee'; side: 'makerFees' | 'takerFees'; exchange: string; value: string }
  | { type: 'setBool'; field: BoolFormField; value: boolean }
  | { type: 'replace'; next: SettingsFormState }
  | { type: 'clear' }

function formReducer(state: SettingsFormState, action: FormAction): SettingsFormState {
  switch (action.type) {
    case 'set':
      return { ...state, [action.field]: action.value }
    case 'setNotional':
      return {
        ...state,
        notional: action.value,
        notionalPctCleared: action.value.trim() === '',
      }
    case 'setWebhook':
      return {
        ...state,
        alertWebhookUrl: action.value,
        alertWebhookTouched: true,
      }
    case 'setFee':
      return {
        ...state,
        [action.side]: { ...state[action.side], [action.exchange]: action.value },
      }
    case 'setBool':
      return { ...state, [action.field]: action.value }
    case 'replace':
      return action.next
    case 'clear':
      return EMPTY_FORM
  }
}

function buildLiveForm(state: ArbState | null): SettingsFormState {
  const p = state?.paper
  if (!p) return EMPTY_FORM
  return {
    threshold: state?.threshold_bps ?? '',
    rebalance: p.min_fraction ?? '',
    notional: p.notional_pct ?? '',
    notionalPctCleared: false,
    notionalAbs: p.notional_abs ?? '',
    minFill: p.min_trade_quote ?? '',
    liqDepth: String(p.liquidity_depth),
    cooldown: String(p.cooldown),
    buffer: p.buffer_trades ?? '',
    target: p.target_trades ?? '',
    rebalCost: p.rebalance_cost_bps ?? '',
    capital: p.capital ?? '',
    stopLoss: p.stop_pnl_loss ?? '',
    bookDepth: String(p.orderbook_depth),
    pollInterval: String(p.poll_interval),
    staleAfter: String(p.stale_after),
    maxFeeToMargin: p.max_fee_to_margin ?? '',
    executionLatencyMs: String(p.execution_latency_ms ?? 0),
    transferDelayScale: p.transfer_delay_scale ?? '1',
    alertMinBps: state?.alerts?.min_bps ?? '',
    alertWebhookUrl: '',
    alertWebhookTouched: false,
    autoRebalance: p.auto_rebalance,
    feeCeiling: p.fee_ceiling_enabled,
    simulateLatencyRecheck: p.simulate_latency_recheck ?? false,
    transferDelayEnabled: p.transfer_delay_enabled ?? false,
    alertSound: state?.alerts?.sound_enabled ?? false,
    alertOnHalt: state?.alerts?.alert_on_halt ?? true,
    makerFees: mergeFees({}, p.maker_fees),
    takerFees: mergeFees({}, p.taker_fees),
  }
}

function buildPresetForm(
  state: ArbState | null,
  settings: Record<string, string> | undefined,
): SettingsFormState {
  const base = buildLiveForm(state)
  if (!settings) return base
  const s = settings
  const next: SettingsFormState = { ...base }
  if (s.threshold_bps) next.threshold = s.threshold_bps
  if (s.rebalance_min_fraction) next.rebalance = s.rebalance_min_fraction
  if (s.notional_pct) next.notional = s.notional_pct
  if (s.notional_abs) next.notionalAbs = s.notional_abs
  if (s.min_trade_quote) next.minFill = s.min_trade_quote
  if (s.liquidity_depth) next.liqDepth = s.liquidity_depth
  if (s.cooldown) next.cooldown = s.cooldown
  if (s.buffer_trades) next.buffer = s.buffer_trades
  if (s.target_trades) next.target = s.target_trades
  if (s.rebalance_cost_bps) next.rebalCost = s.rebalance_cost_bps
  if (s.capital) next.capital = s.capital
  if (s.stop_pnl_loss) next.stopLoss = s.stop_pnl_loss
  if (s.orderbook_depth) next.bookDepth = s.orderbook_depth
  if (s.poll_interval) next.pollInterval = s.poll_interval
  if (s.stale_after) next.staleAfter = s.stale_after
  if (s.max_fee_to_margin) next.maxFeeToMargin = s.max_fee_to_margin
  if (s.execution_latency_ms) next.executionLatencyMs = s.execution_latency_ms
  if (s.transfer_delay_scale) next.transferDelayScale = s.transfer_delay_scale
  const autoRebal = parseBool(s.auto_rebalance)
  const feeCeil = parseBool(s.fee_ceiling_enabled)
  const simLat = parseBool(s.simulate_latency_recheck)
  const trDelay = parseBool(s.transfer_delay_enabled)
  if (autoRebal !== null) next.autoRebalance = autoRebal
  if (feeCeil !== null) next.feeCeiling = feeCeil
  if (simLat !== null) next.simulateLatencyRecheck = simLat
  if (trDelay !== null) next.transferDelayEnabled = trDelay
  next.makerFees = overrideFees(next.makerFees, s.maker_fees)
  next.takerFees = overrideFees(next.takerFees, s.taker_fees)
  return next
}

function nextPresetName(presets: Preset[]): string {
  let n = 1
  const existing = new Set(presets.map((p) => p.name))
  while (existing.has(`preset-${n}`)) n++
  return `preset-${n}`
}

export interface SettingsDrawerProps {
  isOpen: boolean
  onClose: () => void
  state: ArbState | null
  paperBusy: boolean
  onRefresh: () => Promise<void>
  onRebalance: () => Promise<boolean>
  triggerRef: RefObject<HTMLButtonElement | null>
}

function SettingsDrawerImpl({
  isOpen,
  onClose,
  state,
  paperBusy,
  onRefresh,
  onRebalance,
  triggerRef,
}: SettingsDrawerProps) {
  const [form, dispatch] = useReducer(formReducer, EMPTY_FORM)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [presetBusy, setPresetBusy] = useState(false)
  const [selectedPreset, setSelectedPreset] = useState<string | null>(null)
  const [presetDirty, setPresetDirty] = useState(false)
  const [creatingNew, setCreatingNew] = useState(false)
  const [presetName, setPresetName] = useState('')
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null)
  const [settingsError, setSettingsError] = useState<string | null>(null)

  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const wasOpenRef = useRef(false)

  // Keyboard dismissal (Escape) + focus management when opening/closing the dialog
  useEffect(() => {
    if (isOpen) {
      closeBtnRef.current?.focus()
      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          onClose()
        }
      }
      window.addEventListener('keydown', handleKeyDown)
      wasOpenRef.current = true
      return () => window.removeEventListener('keydown', handleKeyDown)
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false
      triggerRef.current?.focus()
    }
  }, [isOpen, onClose, triggerRef])

  const presets = state?.presets ?? []
  const activePresetName = presets.find((p) => p.is_active)?.name ?? ''
  const selectValue = creatingNew ? PRESET_NEW : selectedPreset ?? ''

  const pendingPayload = useMemo<Record<string, unknown>>(() => {
    const payload: Record<string, unknown> = {}
    const put = (key: string, raw: string) => {
      const v = raw.trim()
      if (v) payload[key] = v
    }
    put('threshold_bps', form.threshold)
    put('rebalance_min_fraction', form.rebalance)
    if (form.notional.trim()) payload.notional_pct = form.notional.trim()
    else if (form.notionalPctCleared) payload.notional_pct = ''
    put('notional_abs', form.notionalAbs)
    put('min_trade_quote', form.minFill)
    put('buffer_trades', form.buffer)
    put('target_trades', form.target)
    put('max_fee_to_margin', form.maxFeeToMargin)
    put('rebalance_cost_bps', form.rebalCost)
    put('capital', form.capital)
    if (form.stopLoss.trim()) payload.stop_pnl_loss = form.stopLoss.trim()
    if (form.liqDepth.trim()) payload.liquidity_depth = Number(form.liqDepth)
    if (form.cooldown.trim()) payload.cooldown = Number(form.cooldown)
    if (form.bookDepth.trim()) payload.orderbook_depth = Number(form.bookDepth)
    if (form.pollInterval.trim()) payload.poll_interval = Number(form.pollInterval)
    if (form.staleAfter.trim()) payload.stale_after = Number(form.staleAfter)
    if (form.executionLatencyMs.trim()) payload.execution_latency_ms = Number(form.executionLatencyMs)
    if (form.transferDelayScale.trim()) payload.transfer_delay_scale = Number(form.transferDelayScale)
    if (form.alertMinBps.trim()) payload.alert_min_bps = Number(form.alertMinBps)
    if (form.alertWebhookTouched) payload.alert_webhook_url = form.alertWebhookUrl.trim()
    const maker: Record<string, string> = {}
    for (const [ex, v] of Object.entries(form.makerFees)) if (v.trim()) maker[ex] = v
    if (Object.keys(maker).length) payload.maker_fees = maker
    const taker: Record<string, string> = {}
    for (const [ex, v] of Object.entries(form.takerFees)) if (v.trim()) taker[ex] = v
    if (Object.keys(taker).length) payload.taker_fees = taker
    if (form.autoRebalance !== null) payload.auto_rebalance = form.autoRebalance
    if (form.feeCeiling !== null) payload.fee_ceiling_enabled = form.feeCeiling
    if (form.simulateLatencyRecheck !== null) {
      payload.simulate_latency_recheck = form.simulateLatencyRecheck
    }
    if (form.transferDelayEnabled !== null) {
      payload.transfer_delay_enabled = form.transferDelayEnabled
    }
    if (form.alertSound !== null) payload.alert_sound = form.alertSound
    if (form.alertOnHalt !== null) payload.alert_on_halt = form.alertOnHalt
    return payload
  }, [form])

  const pendingCount = Object.keys(pendingPayload).length
  const hasPending = pendingCount > 0

  function clearForm() {
    dispatch({ type: 'clear' })
    setPresetDirty(false)
  }

  function buildPresetPayload(): Record<string, string> {
    const out: Record<string, string> = {}
    const nonPresetKeys = new Set([
      'alert_min_bps',
      'alert_sound',
      'alert_on_halt',
      'alert_webhook_url',
    ])
    for (const [k, v] of Object.entries(pendingPayload)) {
      if (nonPresetKeys.has(k)) continue
      if (typeof v === 'number' && !Number.isFinite(v)) {
        throw new Error(`invalid number: ${k}`)
      }
      out[k] = typeof v === 'string' ? v : JSON.stringify(v)
    }
    return out
  }

  async function saveSettings(body: Record<string, unknown>) {
    if (settingsBusy || paperBusy) return
    for (const [key, value] of Object.entries(body)) {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        setSettingsError(`invalid number: ${key}`)
        return
      }
    }
    setSettingsBusy(true)
    setSettingsError(null)
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await safeJson<{ detail?: string }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      await onRefresh()
      clearForm()
    } catch (e) {
      setSettingsError(e instanceof Error ? e.message : String(e))
    } finally {
      setSettingsBusy(false)
    }
  }

  async function applySettings() {
    if (creatingNew) {
      const name = presetName.trim()
      if (!name) return
      setPresetBusy(true)
      setSettingsError(null)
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
        await onRefresh()
        setSelectedPreset(null)
        setCreatingNew(false)
        setPresetName('')
        clearForm()
      } catch (e) {
        setSettingsError(e instanceof Error ? e.message : String(e))
      } finally {
        setPresetBusy(false)
      }
    } else if (selectedPreset) {
      setPresetBusy(true)
      setSettingsError(null)
      try {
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
        await onRefresh()
        setSelectedPreset(null)
        clearForm()
      } catch (e) {
        setSettingsError(e instanceof Error ? e.message : String(e))
      } finally {
        setPresetBusy(false)
      }
    } else {
      await saveSettings(pendingPayload)
    }
  }

  function handlePresetChange(v: string) {
    setPresetDirty(false)
    setSettingsError(null)
    if (v === PRESET_NEW) {
      setCreatingNew(true)
      setSelectedPreset(null)
      setPresetName(nextPresetName(presets))
      dispatch({ type: 'replace', next: buildLiveForm(state) })
    } else if (v) {
      setCreatingNew(false)
      setSelectedPreset(v)
      const preset = presets.find((p) => p.name === v)
      dispatch({ type: 'replace', next: buildPresetForm(state, preset?.settings) })
    } else {
      setCreatingNew(false)
      setSelectedPreset(null)
      clearForm()
    }
  }

  async function savePreset(name: string) {
    if (presetBusy || !name.trim()) return
    setPresetBusy(true)
    setSettingsError(null)
    try {
      const presetSettings = buildPresetPayload()
      const res = await fetch('/api/settings/presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), settings: presetSettings }),
      })
      const data = await safeJson<{ detail?: string }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      await onRefresh()
      setSelectedPreset(name.trim())
      setPresetDirty(false)
      setCreatingNew(false)
      setPresetName('')
    } catch (e) {
      setSettingsError(e instanceof Error ? e.message : String(e))
    } finally {
      setPresetBusy(false)
    }
  }

  async function deletePreset(name: string) {
    if (presetBusy) return
    setPresetBusy(true)
    setSettingsError(null)
    try {
      const res = await fetch(`/api/settings/presets/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      })
      const data = await safeJson<{ detail?: string }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      await onRefresh()
      if (selectedPreset === name) {
        setSelectedPreset(null)
        clearForm()
      }
    } catch (e) {
      setSettingsError(e instanceof Error ? e.message : String(e))
    } finally {
      setPresetBusy(false)
    }
  }

  const updateField = (field: StringFormField, value: string) => {
    dispatch({ type: 'set', field, value })
    setPresetDirty(true)
  }

  const isBusy = settingsBusy || paperBusy

  return (
    <>
      {isOpen && <div className="drawer-overlay" onClick={onClose} aria-hidden="true" />}
      <div
        className={`drawer${isOpen ? ' drawer--open' : ''}`}
        role={isOpen ? 'dialog' : undefined}
        aria-modal={isOpen ? 'true' : undefined}
        aria-labelledby={isOpen ? 'settings-drawer-title' : undefined}
        aria-hidden={!isOpen}
      >
        {isOpen && (
          <>
            <div className="drawer__header">
              <h3 id="settings-drawer-title" className="drawer__title">
                Settings
              </h3>
              <button
                ref={closeBtnRef}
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
                    No presets saved yet. Edit a setting below, then save it as a preset.
                  </div>
                ) : (
                  <div className="preset-row">
                    <select
                      className="preset-select"
                      aria-label="Settings preset"
                      value={selectValue}
                      onChange={(e) => {
                        setDeleteConfirm(null)
                        handlePresetChange(e.target.value)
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
                      <option value={PRESET_NEW} disabled={presetBusy}>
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
                        await deletePreset(deleteConfirm)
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
                      aria-label="New preset name"
                      value={presetName}
                      onChange={(e) => setPresetName(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      onClick={() => void savePreset(presetName)}
                      disabled={presetBusy || !presetName.trim() || !hasPending}
                      title="Save current settings as a new preset"
                    >
                      Save
                    </button>
                  </div>
                )}
                {creatingNew && (
                  <div className="preset-save__hint">
                    Save stores the current settings as a new preset (not active). Apply
                    creates it and applies it immediately.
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
                    value={form.threshold}
                    onChange={(e) => updateField('threshold', e.target.value)}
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
                        {' '}
                        = {fmt(num(state.paper.notional), 0)} USDT
                      </span>
                    )}
                  </span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.notional_pct ?? '0.37'}
                    value={form.notional}
                    onChange={(e) => {
                      dispatch({ type: 'setNotional', value: e.target.value })
                      setPresetDirty(true)
                    }}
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
                    value={form.notionalAbs}
                    onChange={(e) => updateField('notionalAbs', e.target.value)}
                    inputMode="decimal"
                  />
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Min fill (quote)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.min_trade_quote ?? '50'}
                    value={form.minFill}
                    onChange={(e) => updateField('minFill', e.target.value)}
                    inputMode="decimal"
                  />
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Liquidity depth</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={String(state?.paper.liquidity_depth ?? 20)}
                    value={form.liqDepth}
                    onChange={(e) => updateField('liqDepth', e.target.value)}
                    inputMode="numeric"
                  />
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Cooldown (s)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={String(state?.paper.cooldown ?? 5)}
                    value={form.cooldown}
                    onChange={(e) => updateField('cooldown', e.target.value)}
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
                    value={form.buffer}
                    onChange={(e) => updateField('buffer', e.target.value)}
                    inputMode="decimal"
                  />
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Refill to (trades)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.target_trades ?? '3'}
                    value={form.target}
                    onChange={(e) => updateField('target', e.target.value)}
                    inputMode="decimal"
                  />
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Rebalance min fraction</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.min_fraction ?? '0.1'}
                    value={form.rebalance}
                    onChange={(e) => updateField('rebalance', e.target.value)}
                    inputMode="decimal"
                  />
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">incl. rebalance (bps)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.rebalance_cost_bps ?? '8'}
                    value={form.rebalCost}
                    onChange={(e) => updateField('rebalCost', e.target.value)}
                    inputMode="decimal"
                  />
                  <span className="paper-setting__hint">
                    fallback when a route&apos;s fee can&apos;t be priced
                  </span>
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Seed capital / venue</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.capital ?? '1000'}
                    value={form.capital}
                    onChange={(e) => updateField('capital', e.target.value)}
                    inputMode="decimal"
                  />
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Stop at loss (USDT)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.stop_pnl_loss ?? 'off'}
                    value={form.stopLoss}
                    onChange={(e) => updateField('stopLoss', e.target.value)}
                    inputMode="decimal"
                  />
                  <span className="paper-setting__hint">net PnL · 0 = off</span>
                </label>
                <label className="paper-toggle">
                  <input
                    type="checkbox"
                    checked={form.autoRebalance ?? (state?.paper.auto_rebalance ?? true)}
                    onChange={(e) => {
                      dispatch({
                        type: 'setBool',
                        field: 'autoRebalance',
                        value: e.target.checked,
                      })
                      setPresetDirty(true)
                    }}
                  />
                  <span>Auto-rebalance</span>
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Max fee / margin (×)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.max_fee_to_margin ?? '1.5'}
                    value={form.maxFeeToMargin}
                    onChange={(e) => updateField('maxFeeToMargin', e.target.value)}
                    inputMode="decimal"
                  />
                  <span className="paper-setting__hint">
                    veto a route when its refill fee exceeds this × the band&apos;s margin
                  </span>
                </label>
                <label className="paper-toggle">
                  <input
                    type="checkbox"
                    checked={form.feeCeiling ?? (state?.paper.fee_ceiling_enabled ?? true)}
                    onChange={(e) => {
                      dispatch({
                        type: 'setBool',
                        field: 'feeCeiling',
                        value: e.target.checked,
                      })
                      setPresetDirty(true)
                    }}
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
                    value={form.bookDepth}
                    onChange={(e) => updateField('bookDepth', e.target.value)}
                    inputMode="numeric"
                  />
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Poll interval (s)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={String(state?.paper.poll_interval ?? 1)}
                    value={form.pollInterval}
                    onChange={(e) => updateField('pollInterval', e.target.value)}
                    inputMode="decimal"
                  />
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Stale after (s)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={String(state?.paper.stale_after ?? 15)}
                    value={form.staleAfter}
                    onChange={(e) => updateField('staleAfter', e.target.value)}
                    inputMode="decimal"
                  />
                </label>
              </div>

              <div className="settings-group">
                <div className="settings-group__title">Simulation realism</div>
                <label className="paper-setting">
                  <span className="paper-setting__name">Execution latency (ms)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={String(state?.paper.execution_latency_ms ?? 0)}
                    value={form.executionLatencyMs}
                    onChange={(e) => updateField('executionLatencyMs', e.target.value)}
                    inputMode="numeric"
                  />
                </label>
                <label className="paper-toggle">
                  <input
                    type="checkbox"
                    checked={
                      form.simulateLatencyRecheck ??
                      (state?.paper.simulate_latency_recheck ?? false)
                    }
                    onChange={(e) => {
                      dispatch({
                        type: 'setBool',
                        field: 'simulateLatencyRecheck',
                        value: e.target.checked,
                      })
                      setPresetDirty(true)
                    }}
                  />
                  <span>Re-check orderbook after latency (track missed fills)</span>
                </label>
                <label className="paper-toggle">
                  <input
                    type="checkbox"
                    checked={
                      form.transferDelayEnabled ?? (state?.paper.transfer_delay_enabled ?? false)
                    }
                    onChange={(e) => {
                      dispatch({
                        type: 'setBool',
                        field: 'transferDelayEnabled',
                        value: e.target.checked,
                      })
                      setPresetDirty(true)
                    }}
                  />
                  <span>On-chain transfer confirmation delays</span>
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">Delay speed scale (×)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.paper.transfer_delay_scale ?? '1'}
                    value={form.transferDelayScale}
                    onChange={(e) => updateField('transferDelayScale', e.target.value)}
                    inputMode="decimal"
                  />
                  <span className="paper-setting__hint">
                    1 = real network ETA · 0.1 = 10× faster confirmations
                  </span>
                </label>
              </div>

              <div className="settings-group">
                <div className="settings-group__title">Alerts &amp; webhooks</div>
                <label className="paper-setting">
                  <span className="paper-setting__name">Alert min spread (bps)</span>
                  <input
                    className="paper-setting__field mono"
                    type="text"
                    placeholder={state?.alerts?.min_bps ?? '40'}
                    value={form.alertMinBps}
                    onChange={(e) => updateField('alertMinBps', e.target.value)}
                    inputMode="decimal"
                  />
                </label>
                <label className="paper-toggle">
                  <input
                    type="checkbox"
                    checked={form.alertSound ?? (state?.alerts?.sound_enabled ?? false)}
                    onChange={(e) => {
                      dispatch({
                        type: 'setBool',
                        field: 'alertSound',
                        value: e.target.checked,
                      })
                    }}
                  />
                  <span>Browser sound alerts</span>
                </label>
                <label className="paper-toggle">
                  <input
                    type="checkbox"
                    checked={form.alertOnHalt ?? (state?.alerts?.alert_on_halt ?? true)}
                    onChange={(e) => {
                      dispatch({
                        type: 'setBool',
                        field: 'alertOnHalt',
                        value: e.target.checked,
                      })
                    }}
                  />
                  <span>Alert on stop-loss halt</span>
                </label>
                <label className="paper-setting">
                  <span className="paper-setting__name">
                    Webhook URL (Discord / Slack / Telegram)
                  </span>
                  <div className="preset-row">
                    <input
                      className="paper-setting__field mono"
                      type="url"
                      placeholder={
                        state?.alerts?.webhook_configured
                          ? 'Webhook configured (enter new URL or Clear)'
                          : 'https://discord.com/api/webhooks/…'
                      }
                      value={form.alertWebhookUrl}
                      onChange={(e) =>
                        dispatch({ type: 'setWebhook', value: e.target.value })
                      }
                    />
                    {state?.alerts?.webhook_configured && (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => dispatch({ type: 'setWebhook', value: '' })}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <span className="paper-setting__hint">
                    HTTPS allowlist only: discord.com, hooks.slack.com, api.telegram.org
                  </span>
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
                        value={form.makerFees[ex] ?? ''}
                        onChange={(e) => {
                          dispatch({
                            type: 'setFee',
                            side: 'makerFees',
                            exchange: ex,
                            value: e.target.value,
                          })
                          setPresetDirty(true)
                        }}
                        inputMode="decimal"
                        aria-label={`${exchangeLabel(ex)} maker fee`}
                        title="maker fee (fraction)"
                      />
                      <input
                        className="paper-setting__field mono"
                        type="text"
                        placeholder={state?.paper.taker_fees?.[ex] ?? '0.001'}
                        value={form.takerFees[ex] ?? ''}
                        onChange={(e) => {
                          dispatch({
                            type: 'setFee',
                            side: 'takerFees',
                            exchange: ex,
                            value: e.target.value,
                          })
                          setPresetDirty(true)
                        }}
                        inputMode="decimal"
                        aria-label={`${exchangeLabel(ex)} taker fee`}
                        title="taker fee (fraction)"
                      />
                    </div>
                  ))}
                </div>
              </div>

            </div>

            {settingsError && (
              <div className="drawer__error" role="alert">
                {settingsError}
              </div>
            )}

            <div className="drawer__footer">
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => void onRebalance()}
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
                onClick={() => void applySettings()}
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
}

/**
 * Prevent 1-second state polling from re-rendering a closed drawer, and avoid
 * unnecessary renders while open unless settings-relevant slices change.
 */
export const SettingsDrawer = memo(SettingsDrawerImpl, (prev, next) => {
  if (!prev.isOpen && !next.isOpen) return true
  if (
    prev.isOpen !== next.isOpen ||
    prev.paperBusy !== next.paperBusy ||
    prev.onClose !== next.onClose ||
    prev.onRefresh !== next.onRefresh ||
    prev.onRebalance !== next.onRebalance
  ) {
    return false
  }
  const ps = prev.state
  const ns = next.state
  if (ps === ns) return true
  if (!ps || !ns) return false
  return (
    ps.threshold_bps === ns.threshold_bps &&
    ps.paper.notional === ns.paper.notional &&
    ps.paper.notional_pct === ns.paper.notional_pct &&
    ps.paper.notional_abs === ns.paper.notional_abs &&
    ps.paper.min_trade_quote === ns.paper.min_trade_quote &&
    ps.paper.liquidity_depth === ns.paper.liquidity_depth &&
    ps.paper.cooldown === ns.paper.cooldown &&
    ps.paper.buffer_trades === ns.paper.buffer_trades &&
    ps.paper.target_trades === ns.paper.target_trades &&
    ps.paper.min_fraction === ns.paper.min_fraction &&
    ps.paper.rebalance_cost_bps === ns.paper.rebalance_cost_bps &&
    ps.paper.capital === ns.paper.capital &&
    ps.paper.stop_pnl_loss === ns.paper.stop_pnl_loss &&
    ps.paper.auto_rebalance === ns.paper.auto_rebalance &&
    ps.paper.fee_ceiling_enabled === ns.paper.fee_ceiling_enabled &&
    ps.paper.max_fee_to_margin === ns.paper.max_fee_to_margin &&
    ps.paper.orderbook_depth === ns.paper.orderbook_depth &&
    ps.paper.poll_interval === ns.paper.poll_interval &&
    ps.paper.stale_after === ns.paper.stale_after &&
    ps.paper.execution_latency_ms === ns.paper.execution_latency_ms &&
    ps.paper.simulate_latency_recheck === ns.paper.simulate_latency_recheck &&
    ps.paper.transfer_delay_enabled === ns.paper.transfer_delay_enabled &&
    ps.paper.transfer_delay_scale === ns.paper.transfer_delay_scale &&
    ps.alerts?.min_bps === ns.alerts?.min_bps &&
    ps.alerts?.sound_enabled === ns.alerts?.sound_enabled &&
    ps.alerts?.alert_on_halt === ns.alerts?.alert_on_halt &&
    ps.alerts?.webhook_configured === ns.alerts?.webhook_configured &&
    ps.paper.effective_threshold_min === ns.paper.effective_threshold_min &&
    ps.paper.effective_threshold_max === ns.paper.effective_threshold_max &&
    ps.presets.length === ns.presets.length &&
    ps.exchanges.length === ns.exchanges.length &&
    JSON.stringify(ps.presets) === JSON.stringify(ns.presets) &&
    JSON.stringify(ps.paper.maker_fees) === JSON.stringify(ns.paper.maker_fees) &&
    JSON.stringify(ps.paper.taker_fees) === JSON.stringify(ns.paper.taker_fees)
  )
})

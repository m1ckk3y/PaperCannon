import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnalyticsPanel } from './components/AnalyticsPanel.tsx'
import { Header, type Theme } from './components/Header.tsx'
import { HeroStrip } from './components/HeroStrip.tsx'
import { OpportunitiesPanel } from './components/OpportunitiesPanel.tsx'
import { PaperSidebar } from './components/PaperSidebar.tsx'
import { ReplayPanel } from './components/ReplayPanel.tsx'
import { SettingsDrawer } from './components/SettingsDrawer.tsx'
import { TickersPanel } from './components/TickersPanel.tsx'
import { TradesPanel } from './components/TradesPanel.tsx'
import type { ArbState, MarketDeltaEvent, Spread } from './types.ts'
import { fetchWithTimeout, num, safeJson, setExchangeLabels } from './utils/format.ts'
import { playHaltAlert, playOpportunityAlert } from './utils/sound.ts'

const DEFAULT_SYMBOLS = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT']
const EMPTY_LIST: string[] = []
const EMPTY_OPPS: Spread[] = []
const SSE_RETRY_INTERVAL_MS = 15_000

type WorkbenchTab = 'trades' | 'opportunities' | 'analytics' | 'backtest'

export default function App() {
  const [theme, setThemeState] = useState<Theme>(
    () => (document.documentElement.dataset.theme as Theme) ?? 'dark',
  )
  const [state, setState] = useState<ArbState | null>(null)
  const stateSeq = useRef(0)
  const [connected, setConnected] = useState<boolean>(false)
  const [streamMode, setStreamMode] = useState<'sse' | 'poll'>('sse')
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null)
  const [activeTab, setActiveTab] = useState<WorkbenchTab>('trades')
  const [symbolBusy, setSymbolBusy] = useState(false)
  const [symbolError, setSymbolError] = useState<string | null>(null)
  const [paperBusy, setPaperBusy] = useState(false)
  const [paperError, setPaperError] = useState<string | null>(null)
  const [toggleBusy, setToggleBusy] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null)

  // Synchronous ref locks prevent duplicate mutations within a single render tick
  const symbolBusyRef = useRef(false)
  const paperBusyRef = useRef(false)
  const toggleBusyRef = useRef(false)

  // Track last alerted opportunity & halt state so sounds only fire on new events
  const lastOppKeyRef = useRef<string | null>(null)
  const lastHaltRef = useRef<string | null>(null)

  const toggleTheme = useCallback(() => {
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
  }, [])

  const openSettings = useCallback(() => setSettingsOpen(true), [])
  const closeSettings = useCallback(() => setSettingsOpen(false), [])

  const applyIncomingState = useCallback((data: ArbState) => {
    setExchangeLabels(data.exchange_labels)
    setState(data)
    setConnected(true)
    setLastUpdate(new Date())

    // Browser Web Audio alerts when enabled
    if (data.alerts?.sound_enabled) {
      const topOpp = data.opportunities[0]
      if (topOpp) {
        const oppKey = `${topOpp.ts ?? ''}:${topOpp.symbol}:${topOpp.buy_exchange}:${topOpp.sell_exchange}`
        const minBps = data.alerts.min_bps !== null ? num(data.alerts.min_bps) : 0
        if (lastOppKeyRef.current !== null && oppKey !== lastOppKeyRef.current && num(topOpp.net_bps) >= minBps) {
          playOpportunityAlert()
        }
        lastOppKeyRef.current = oppKey
      }
      const halt = data.paper.halt_reason
      if (data.alerts.alert_on_halt && halt && halt !== lastHaltRef.current) {
        playHaltAlert()
      }
      lastHaltRef.current = halt
    }
  }, [])

  const applyMarketDelta = useCallback((delta: MarketDeltaEvent) => {
    setState((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        now: delta.now,
        ticks: delta.ticks,
        spreads: delta.spreads,
        exchange_health: delta.exchange_health ?? prev.exchange_health,
        recording: delta.recording ?? prev.recording,
      }
    })
    setConnected(true)
    setLastUpdate(new Date())
  }, [])

  /* Subscribe via Server-Sent Events (/api/stream) with polling fallback and periodic SSE reconnect. */
  useEffect(() => {
    let cancelled = false
    let es: EventSource | null = null
    let pollTimer: number | undefined
    let retrySseTimer: number | undefined
    let activeController: AbortController | null = null
    let sseErrors = 0

    function stopPolling() {
      if (pollTimer !== undefined) {
        window.clearTimeout(pollTimer)
        pollTimer = undefined
      }
      activeController?.abort()
      activeController = null
    }

    async function pollTick() {
      const seq = ++stateSeq.current
      activeController = new AbortController()
      try {
        const res = await fetch('/api/state', { signal: activeController.signal })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = await safeJson<ArbState>(res)
        if (cancelled || seq !== stateSeq.current || !data.paper) return
        applyIncomingState(data)
      } catch {
        if (!cancelled && seq === stateSeq.current) setConnected(false)
      } finally {
        activeController = null
        if (!cancelled && es === null) {
          pollTimer = window.setTimeout(pollTick, 1000)
        }
      }
    }

    function startPolling() {
      if (cancelled) return
      setStreamMode('poll')
      if (pollTimer === undefined) {
        void pollTick()
      }
      if (typeof EventSource === 'function' && retrySseTimer === undefined) {
        retrySseTimer = window.setTimeout(() => {
          retrySseTimer = undefined
          if (!cancelled) connectSse()
        }, SSE_RETRY_INTERVAL_MS)
      }
    }

    function connectSse() {
      if (cancelled || typeof EventSource !== 'function') {
        startPolling()
        return
      }
      if (es) {
        es.close()
        es = null
      }
      sseErrors = 0
      try {
        es = new EventSource('/api/stream')
        es.onopen = () => {
          if (cancelled) return
          sseErrors = 0
          stopPolling()
          setStreamMode('sse')
          setConnected(true)
        }
        es.onmessage = (evt) => {
          if (cancelled) return
          try {
            const data = JSON.parse(evt.data) as ArbState
            if (!data.paper) return
            stateSeq.current += 1
            applyIncomingState(data)
          } catch {
            // Ignore malformed SSE frame
          }
        }
        es.addEventListener('market', (evt) => {
          if (cancelled) return
          try {
            const delta = JSON.parse((evt as MessageEvent<string>).data) as MarketDeltaEvent
            if (!delta || !delta.ticks) return
            applyMarketDelta(delta)
          } catch {
            // Ignore malformed market delta frame
          }
        })
        es.onerror = () => {
          if (cancelled) return
          sseErrors += 1
          setConnected(false)
          if (sseErrors >= 3 && es) {
            es.close()
            es = null
            startPolling()
          }
        }
      } catch {
        startPolling()
      }
    }

    connectSse()

    return () => {
      cancelled = true
      es?.close()
      stopPolling()
      if (retrySseTimer !== undefined) window.clearTimeout(retrySseTimer)
    }
  }, [applyIncomingState, applyMarketDelta])

  /** Force one immediate state refresh (used after mutations). */
  const refresh = useCallback(async () => {
    const seq = ++stateSeq.current
    try {
      const res = await fetchWithTimeout('/api/state', {}, 8_000)
      if (!res.ok) return
      const data = await safeJson<ArbState>(res)
      if (seq !== stateSeq.current || !data.paper) return
      applyIncomingState(data)
    } catch {
      if (seq === stateSeq.current) setConnected(false)
    }
  }, [applyIncomingState])

  const addSymbol = useCallback(async (sym: string): Promise<boolean> => {
    if (!sym || symbolBusyRef.current) return false
    symbolBusyRef.current = true
    setSymbolBusy(true)
    setSymbolError(null)
    try {
      const res = await fetchWithTimeout('/api/symbols', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: sym }),
      })
      const data = await safeJson<{ detail?: string; symbols?: string[] }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      if (Array.isArray(data.symbols)) {
        setState((prev) => (prev ? { ...prev, symbols: data.symbols! } : prev))
      }
      return true
    } catch (e) {
      setSymbolError(e instanceof Error ? e.message : String(e))
      return false
    } finally {
      symbolBusyRef.current = false
      setSymbolBusy(false)
    }
  }, [])

  const removeSymbol = useCallback(async (sym: string) => {
    if (symbolBusyRef.current) return
    symbolBusyRef.current = true
    setSymbolBusy(true)
    setSymbolError(null)
    try {
      const res = await fetchWithTimeout(`/api/symbols?symbol=${encodeURIComponent(sym)}`, {
        method: 'DELETE',
      })
      const data = await safeJson<{ detail?: string; symbols?: string[] }>(res)
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
      if (Array.isArray(data.symbols)) {
        setState((prev) => (prev ? { ...prev, symbols: data.symbols! } : prev))
      }
    } catch (e) {
      setSymbolError(e instanceof Error ? e.message : String(e))
    } finally {
      symbolBusyRef.current = false
      setSymbolBusy(false)
    }
  }, [])

  const paperAction = useCallback(
    async (endpoint: string, body?: object): Promise<boolean> => {
      if (paperBusyRef.current) return false
      paperBusyRef.current = true
      setPaperBusy(true)
      setPaperError(null)
      try {
        const res = await fetchWithTimeout(`/api/paper/${endpoint}`, {
          method: 'POST',
          headers: body ? { 'Content-Type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        })
        const data = await safeJson<{ detail?: string }>(res)
        if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`)
        await refresh()
        return true
      } catch (e) {
        setPaperError(e instanceof Error ? e.message : String(e))
        return false
      } finally {
        paperBusyRef.current = false
        setPaperBusy(false)
      }
    },
    [refresh],
  )

  const handleRebalance = useCallback(() => paperAction('rebalance'), [paperAction])

  const toggleTrading = useCallback(
    async (kind: 'symbol' | 'exchange', key: string, enabled: boolean) => {
      if (toggleBusyRef.current) return
      toggleBusyRef.current = true
      setToggleBusy(true)
      setPaperError(null)
      try {
        const res = await fetchWithTimeout('/api/paper/trading-toggle', {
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
        toggleBusyRef.current = false
        setToggleBusy(false)
      }
    },
    [refresh],
  )

  const exchanges = state?.exchanges ?? EMPTY_LIST
  const symbols = state?.symbols ?? DEFAULT_SYMBOLS
  const disabledSymbols = state?.paper.disabled_symbols ?? EMPTY_LIST
  const disabledExchanges = state?.paper.disabled_exchanges ?? EMPTY_LIST
  const visibleOpportunities = state?.opportunities ?? EMPTY_OPPS
  const trades = state?.paper.trades ?? []

  // Derive HeroStrip directly from live cross-exchange spreads so stale historical opportunities never masquerade as live
  const bestLiveSpread = useMemo(() => {
    const disabledSymSet = new Set(disabledSymbols)
    const disabledExSet = new Set(disabledExchanges)
    let best: Spread | null = null
    for (const [sym, spreads] of Object.entries(state?.spreads ?? {})) {
      if (disabledSymSet.has(sym)) continue
      for (const s of spreads) {
        if (disabledExSet.has(s.buy_exchange) || disabledExSet.has(s.sell_exchange)) continue
        if (best === null || num(s.net_bps) > num(best.net_bps)) {
          best = s
        }
      }
    }
    return best
  }, [state?.spreads, disabledSymbols, disabledExchanges])

  const bestBySymbol = useMemo(() => {
    const out: Record<string, { spread: number; leg: string }> = {}
    for (const [sym, spreads] of Object.entries(state?.spreads ?? {})) {
      const best = spreads[0]
      if (best) {
        out[sym] = {
          spread: num(best.net_bps),
          leg: `${best.buy_exchange}→${best.sell_exchange}`,
        }
      }
    }
    return out
  }, [state?.spreads])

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

  return (
    <div className="app">
      <Header
        lastUpdate={lastUpdate}
        theme={theme}
        onToggleTheme={toggleTheme}
        onOpenSettings={openSettings}
        settingsBtnRef={settingsBtnRef}
      />

      <div className="layout">
        <main className="layout__left">
          <HeroStrip
            bestLiveSpread={bestLiveSpread}
            thresholdBps={state?.threshold_bps ?? null}
            paper={state?.paper ?? null}
          />

          <TickersPanel
            exchanges={exchanges}
            symbols={symbols}
            disabledExchanges={disabledExchanges}
            disabledSymbols={disabledSymbols}
            ticks={state?.ticks}
            exchangeHealth={state?.exchange_health}
            bestBySymbol={bestBySymbol}
            toggleBusy={toggleBusy}
            symbolBusy={symbolBusy}
            symbolError={symbolError}
            onToggleTrading={toggleTrading}
            onAddSymbol={addSymbol}
            onRemoveSymbol={removeSymbol}
          />

          <div className="workbench-tabs" role="tablist" aria-label="Workspace views">
            <button
              type="button"
              role="tab"
              id="tab-trades"
              aria-selected={activeTab === 'trades'}
              aria-controls="panel-trades"
              className={`workbench-tab${activeTab === 'trades' ? ' workbench-tab--active' : ''}`}
              onClick={() => setActiveTab('trades')}
            >
              Trades
              <span className="workbench-tab__count num">{trades.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="tab-opportunities"
              aria-selected={activeTab === 'opportunities'}
              aria-controls="panel-opportunities"
              className={`workbench-tab${activeTab === 'opportunities' ? ' workbench-tab--active' : ''}`}
              onClick={() => setActiveTab('opportunities')}
            >
              Opportunities
              <span className="workbench-tab__count num">{visibleOpportunities.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="tab-analytics"
              aria-selected={activeTab === 'analytics'}
              aria-controls="panel-analytics"
              className={`workbench-tab${activeTab === 'analytics' ? ' workbench-tab--active' : ''}`}
              onClick={() => setActiveTab('analytics')}
            >
              Analytics
            </button>
            <button
              type="button"
              role="tab"
              id="tab-backtest"
              aria-selected={activeTab === 'backtest'}
              aria-controls="panel-backtest"
              className={`workbench-tab${activeTab === 'backtest' ? ' workbench-tab--active' : ''}`}
              onClick={() => setActiveTab('backtest')}
            >
              Backtest
              {state?.recording?.active && <span className="rec-dot" aria-label="Recording live" />}
            </button>
          </div>

          {activeTab === 'trades' && (
            <div role="tabpanel" id="panel-trades" aria-labelledby="tab-trades" className="workbench-panel">
              <TradesPanel trades={trades} paperEnabled={state?.paper.enabled ?? false} />
            </div>
          )}

          {activeTab === 'opportunities' && (
            <div
              role="tabpanel"
              id="panel-opportunities"
              aria-labelledby="tab-opportunities"
              className="workbench-panel"
            >
              <OpportunitiesPanel
                opportunities={visibleOpportunities}
                thresholdBps={state?.threshold_bps ?? null}
                hasState={Boolean(state)}
              />
            </div>
          )}

          {activeTab === 'analytics' && (
            <div
              role="tabpanel"
              id="panel-analytics"
              aria-labelledby="tab-analytics"
              className="workbench-panel"
            >
              <AnalyticsPanel analytics={state?.paper.analytics} />
            </div>
          )}

          {/* Keep ReplayPanel mounted across tab switches so run comparison & inputs persist */}
          <div
            role="tabpanel"
            id="panel-backtest"
            aria-labelledby="tab-backtest"
            className="workbench-panel"
            hidden={activeTab !== 'backtest'}
          >
            <ReplayPanel
              presets={state?.presets ?? []}
              recordingStatus={state?.recording}
              onRefreshState={refresh}
            />
          </div>
        </main>

        <PaperSidebar
          exchanges={exchanges}
          balanceAssets={balanceAssets}
          paper={state?.paper ?? null}
          paperBusy={paperBusy}
          paperError={paperError}
          onPaperAction={paperAction}
        />
      </div>

      <SettingsDrawer
        isOpen={settingsOpen}
        onClose={closeSettings}
        state={state}
        paperBusy={paperBusy}
        onRefresh={refresh}
        onRebalance={handleRebalance}
        triggerRef={settingsBtnRef}
      />

      <footer className="footer">
        <span className={`conn ${connected ? 'conn--ok' : 'conn--down'}`}>
          <span className="conn__dot" aria-hidden="true" />
          {connected ? `live · ${streamMode}` : 'offline'}
        </span>
      </footer>
    </div>
  )
}

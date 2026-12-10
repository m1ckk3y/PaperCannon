import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Header, type Theme } from './components/Header.tsx'
import { HeroStrip } from './components/HeroStrip.tsx'
import { OpportunitiesPanel } from './components/OpportunitiesPanel.tsx'
import { PaperSidebar } from './components/PaperSidebar.tsx'
import { SettingsDrawer } from './components/SettingsDrawer.tsx'
import { TickersPanel } from './components/TickersPanel.tsx'
import { TradesPanel } from './components/TradesPanel.tsx'
import type { ArbState, Spread } from './types.ts'
import { num, safeJson } from './utils/format.ts'

const DEFAULT_SYMBOLS = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT']
const EMPTY_LIST: string[] = []
const EMPTY_OPPS: Spread[] = []

export default function App() {
  const [theme, setThemeState] = useState<Theme>(
    () => (document.documentElement.dataset.theme as Theme) ?? 'dark',
  )
  const [state, setState] = useState<ArbState | null>(null)
  // Monotonic request counter: only the newest `/api/state` response wins.
  const stateSeq = useRef(0)
  const [connected, setConnected] = useState<boolean>(false)
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null)
  const [symbolBusy, setSymbolBusy] = useState(false)
  const [symbolError, setSymbolError] = useState<string | null>(null)
  const [paperBusy, setPaperBusy] = useState(false)
  const [paperError, setPaperError] = useState<string | null>(null)
  const [toggleBusy, setToggleBusy] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null)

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
  const refresh = useCallback(async () => {
    const seq = ++stateSeq.current
    try {
      const res = await fetch('/api/state')
      if (!res.ok) return
      const data = await safeJson<ArbState>(res)
      if (seq !== stateSeq.current || !data.paper) return
      setState(data)
      setConnected(true)
      setLastUpdate(new Date())
    } catch {
      if (seq === stateSeq.current) setConnected(false)
    }
  }, [])

  const addSymbol = useCallback(
    async (sym: string): Promise<boolean> => {
      if (!sym || symbolBusy) return false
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
        return true
      } catch (e) {
        setSymbolError(e instanceof Error ? e.message : String(e))
        return false
      } finally {
        setSymbolBusy(false)
      }
    },
    [symbolBusy],
  )

  const removeSymbol = useCallback(
    async (sym: string) => {
      if (symbolBusy) return
      setSymbolBusy(true)
      setSymbolError(null)
      try {
        const res = await fetch(`/api/symbols?symbol=${encodeURIComponent(sym)}`, {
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
        setSymbolBusy(false)
      }
    },
    [symbolBusy],
  )

  const paperAction = useCallback(
    async (endpoint: string, body?: object): Promise<boolean> => {
      if (paperBusy) return false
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
        await refresh()
        return true
      } catch (e) {
        setPaperError(e instanceof Error ? e.message : String(e))
        return false
      } finally {
        setPaperBusy(false)
      }
    },
    [paperBusy, refresh],
  )

  const handleRebalance = useCallback(() => paperAction('rebalance'), [paperAction])

  const toggleTrading = useCallback(
    async (kind: 'symbol' | 'exchange', key: string, enabled: boolean) => {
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
    },
    [toggleBusy, refresh],
  )

  const exchanges = state?.exchanges ?? EMPTY_LIST
  const symbols = state?.symbols ?? DEFAULT_SYMBOLS
  const disabledSymbols = state?.paper.disabled_symbols ?? EMPTY_LIST
  const disabledExchanges = state?.paper.disabled_exchanges ?? EMPTY_LIST
  const visibleOpportunities = state?.opportunities ?? EMPTY_OPPS

  const bestOpp = useMemo(
    () =>
      visibleOpportunities.reduce<Spread | null>(
        (best, o) => (best === null || num(o.net_bps) > num(best.net_bps) ? o : best),
        null,
      ),
    [visibleOpportunities],
  )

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
            bestOpp={bestOpp}
            thresholdBps={state?.threshold_bps ?? null}
            paper={state?.paper ?? null}
          />

          <TickersPanel
            exchanges={exchanges}
            symbols={symbols}
            disabledExchanges={disabledExchanges}
            disabledSymbols={disabledSymbols}
            ticks={state?.ticks}
            bestBySymbol={bestBySymbol}
            toggleBusy={toggleBusy}
            symbolBusy={symbolBusy}
            symbolError={symbolError}
            onToggleTrading={toggleTrading}
            onAddSymbol={addSymbol}
            onRemoveSymbol={removeSymbol}
          />

          <TradesPanel
            trades={state?.paper.trades ?? []}
            paperEnabled={state?.paper.enabled ?? false}
          />

          <OpportunitiesPanel
            opportunities={visibleOpportunities}
            thresholdBps={state?.threshold_bps ?? null}
            hasState={Boolean(state)}
          />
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
          {connected ? 'live' : 'offline'}
        </span>
      </footer>
    </div>
  )
}

import { memo, useState } from 'react'
import type { TickSnapshot, VenueHealth } from '../types.ts'
import { bpsStr, exchangeLabel } from '../utils/format.ts'
import { ExchangeBadge, PriceCell, SectionHeading } from './Common.tsx'

interface TickersPanelProps {
  exchanges: string[]
  symbols: string[]
  disabledExchanges: string[]
  disabledSymbols: string[]
  ticks: Record<string, Record<string, TickSnapshot>> | undefined
  exchangeHealth: Record<string, VenueHealth> | undefined
  bestBySymbol: Record<string, { spread: number; leg: string }>
  toggleBusy: boolean
  symbolBusy: boolean
  symbolError: string | null
  onToggleTrading: (kind: 'symbol' | 'exchange', key: string, enabled: boolean) => void
  onAddSymbol: (symbol: string) => Promise<boolean>
  onRemoveSymbol: (symbol: string) => void
}

function formatHealthTooltip(exchange: string, h: VenueHealth | undefined): string {
  if (!h) return `${exchangeLabel(exchange)}: connecting`
  const parts = [
    `${exchangeLabel(exchange)}: ${h.status.toUpperCase()}`,
    `feed: ${h.transport.toUpperCase()}`,
  ]
  if (h.latency_ms !== null) parts.push(`latency: ${h.latency_ms}ms`)
  if (h.cooldown_until) parts.push(`cooldown until ${h.cooldown_until.slice(11, 19)} UTC`)
  if (h.last_error) parts.push(`note: ${h.last_error}`)
  return parts.join(' · ')
}

export const TickersPanel = memo(function TickersPanel({
  exchanges,
  symbols,
  disabledExchanges,
  disabledSymbols,
  ticks,
  exchangeHealth,
  bestBySymbol,
  toggleBusy,
  symbolBusy,
  symbolError,
  onToggleTrading,
  onAddSymbol,
  onRemoveSymbol,
}: TickersPanelProps) {
  const [newSymbol, setNewSymbol] = useState('')

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const sym = newSymbol.trim()
    if (!sym || symbolBusy) return
    const ok = await onAddSymbol(sym)
    if (ok) setNewSymbol('')
  }

  return (
    <section className="panel panel--tickers">
      <SectionHeading
        title="Tickers"
        right={<span className="panel__hint">bid / ask · {symbols.length} pairs</span>}
      />
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Pair</th>
              {exchanges.map((e) => {
                const on = !disabledExchanges.includes(e)
                const h = exchangeHealth?.[e]
                const status = h?.status ?? 'ok'
                const dotCls =
                  status === 'ok'
                    ? 'health-dot--ok'
                    : status === 'blocked'
                      ? 'health-dot--blocked'
                      : 'health-dot--warn'
                return (
                  <th key={e} className="data-table__ex">
                    <div className="ex-head">
                      <span
                        className={`health-dot ${dotCls}`}
                        title={formatHealthTooltip(e, h)}
                        aria-label={formatHealthTooltip(e, h)}
                      />
                      <ExchangeBadge name={e} />
                      {h?.transport === 'ws' && (
                        <span className="ws-tag" title="Live WebSocket ticker stream">
                          WS
                        </span>
                      )}
                      <button
                        type="button"
                        className={`trade-toggle${on ? ' trade-toggle--on' : ''}`}
                        onClick={() => onToggleTrading('exchange', e, !on)}
                        disabled={toggleBusy}
                        aria-pressed={on}
                        aria-label={`Trading on ${exchangeLabel(e)}: ${on ? 'enabled' : 'disabled'}`}
                        title={
                          on
                            ? `Disable trading on ${exchangeLabel(e)}`
                            : `Enable trading on ${exchangeLabel(e)}`
                        }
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
                        onClick={() => onToggleTrading('symbol', sym, !symOn)}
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
                        onClick={() => onRemoveSymbol(sym)}
                        disabled={symbolBusy}
                        aria-label={`Remove ${sym}`}
                        title={`Remove ${sym}`}
                      >
                        ×
                      </button>
                    </div>
                  </td>
                  {exchanges.map((e) => (
                    <PriceCell key={e} tick={ticks?.[sym]?.[e]} />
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
      <form className="ticker-add" onSubmit={handleSubmit}>
        <input
          className="ticker-add__input mono"
          type="text"
          placeholder="Add pair — e.g. BTC/USDT, DOGE/USDT, XRP-USDT…"
          aria-label="Add trading pair"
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
      {!ticks && <div className="panel__empty">Waiting for first tick snapshot…</div>}
    </section>
  )
})

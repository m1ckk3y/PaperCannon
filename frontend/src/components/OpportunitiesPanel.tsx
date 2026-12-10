import { memo, useMemo, useState } from 'react'
import type { Spread } from '../types.ts'
import { bpsStr, fmt, formatTime, num } from '../utils/format.ts'
import { ExchangeBadge, SectionHeading } from './Common.tsx'

interface OpportunitiesPanelProps {
  opportunities: Spread[]
  thresholdBps: string | null
  hasState: boolean
}

export const OpportunitiesPanel = memo(function OpportunitiesPanel({
  opportunities,
  thresholdBps,
  hasState,
}: OpportunitiesPanelProps) {
  const [query, setQuery] = useState('')
  const [minBps, setMinBps] = useState('')

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const minVal = minBps.trim() ? Number(minBps) : null
    return opportunities.filter((o) => {
      if (minVal !== null && Number.isFinite(minVal) && num(o.net_bps) < minVal) return false
      if (!q) return true
      return (
        o.symbol.toLowerCase().includes(q) ||
        o.buy_exchange.toLowerCase().includes(q) ||
        o.sell_exchange.toLowerCase().includes(q)
      )
    })
  }, [opportunities, query, minBps])

  return (
    <section className="panel panel--grow">
      <SectionHeading
        title="Recent opportunities"
        right={
          <div className="heading-actions">
            {hasState && (
              <span className="panel__count">
                {Math.min(50, filtered.length)} of {opportunities.length} logged
              </span>
            )}
            <a
              className="export-link"
              href="/api/export?dataset=opportunities&format=csv"
              download="papercannon-opportunities.csv"
            >
              CSV
            </a>
            <a
              className="export-link"
              href="/api/export?dataset=opportunities&format=json"
              download="papercannon-opportunities.json"
            >
              JSON
            </a>
          </div>
        }
      />

      <div className="filter-bar">
        <input
          type="text"
          className="filter-bar__input mono"
          placeholder="Filter pair or exchange…"
          aria-label="Filter opportunities"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <input
          type="text"
          className="filter-bar__num mono"
          placeholder="Min bps"
          aria-label="Minimum net bps filter"
          value={minBps}
          onChange={(e) => setMinBps(e.target.value)}
          inputMode="decimal"
        />
      </div>

      {hasState && filtered.length === 0 ? (
        <div className="panel__empty">
          {opportunities.length > 0
            ? 'No opportunities match the current filter.'
            : `No opportunities above ${bpsStr(thresholdBps ?? '0')} have been detected yet. This is normal for liquid pairs.`}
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
              {filtered.slice(0, 50).map((o, idx) => (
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
                  <td className="data-table__num num">{fmt(num(o.total_fees) * 100, 3)}%</td>
                  <td className="data-table__num num">{fmt(num(o.slippage) * 100, 3)}%</td>
                  <td className="data-table__num num pos">{bpsStr(o.net_bps)}</td>
                  <td className="data-table__num num">
                    {o.fillable_quote !== null ? `${fmt(num(o.fillable_quote), 2)} USDT` : '—'}
                  </td>
                  <td className="data-table__num mono muted">{formatTime(o.ts)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
})

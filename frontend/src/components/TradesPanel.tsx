import { memo, useMemo, useState } from 'react'
import type { PaperTrade } from '../types.ts'
import { fmt, formatTime, num } from '../utils/format.ts'
import { ExchangeBadge, SectionHeading } from './Common.tsx'

interface TradesPanelProps {
  trades: PaperTrade[]
  paperEnabled: boolean
}

export const TradesPanel = memo(function TradesPanel({
  trades,
  paperEnabled,
}: TradesPanelProps) {
  const [query, setQuery] = useState('')
  const [onlyProfitable, setOnlyProfitable] = useState(false)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return trades.filter((t) => {
      if (onlyProfitable && num(t.pnl) <= 0) return false
      if (!q) return true
      return (
        t.symbol.toLowerCase().includes(q) ||
        t.buy_exchange.toLowerCase().includes(q) ||
        t.sell_exchange.toLowerCase().includes(q)
      )
    })
  }, [trades, query, onlyProfitable])

  return (
    <section className="panel panel--grow">
      <SectionHeading
        title="Trades log"
        right={
          <div className="heading-actions">
            {trades.length > 0 && (
              <span className="panel__count">
                {Math.min(50, filtered.length)} of {trades.length}
              </span>
            )}
            <a
              className="export-link"
              href="/api/export?dataset=trades&format=csv"
              download="papercannon-trades.csv"
            >
              CSV
            </a>
            <a
              className="export-link"
              href="/api/export?dataset=trades&format=json"
              download="papercannon-trades.json"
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
          aria-label="Filter trades"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <label className="filter-bar__check">
          <input
            type="checkbox"
            checked={onlyProfitable}
            onChange={(e) => setOnlyProfitable(e.target.checked)}
          />
          <span>Profitable only</span>
        </label>
      </div>

      {filtered.length ? (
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
              {filtered.slice(0, 50).map((t, idx) => (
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
                  <td className={`data-table__num num ${num(t.pnl) >= 0 ? 'pos' : 'neg'}`}>
                    {num(t.pnl) >= 0 ? '+' : ''}
                    {fmt(num(t.pnl), 4)}
                  </td>
                  <td className="data-table__num mono muted">{formatTime(t.ts)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="panel__empty">
          {trades.length > 0
            ? 'No trades match the current filter.'
            : paperEnabled
              ? 'No trades executed yet — waiting for a spread above threshold.'
              : 'Paper engine is paused.'}
        </div>
      )}
    </section>
  )
})

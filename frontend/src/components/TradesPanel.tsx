import { memo } from 'react'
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
  return (
    <section className="panel panel--grow">
      <SectionHeading
        title="Trades log"
        right={
          trades.length ? (
            <span className="panel__count">
              {Math.min(25, trades.length)} of {trades.length}
            </span>
          ) : null
        }
      />
      {trades.length ? (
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
              {trades.slice(0, 25).map((t, idx) => (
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
          {paperEnabled
            ? 'No trades executed yet — waiting for a spread above threshold.'
            : 'Paper engine is paused.'}
        </div>
      )}
    </section>
  )
})

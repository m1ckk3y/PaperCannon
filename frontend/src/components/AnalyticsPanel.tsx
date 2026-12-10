import { memo } from 'react'
import type { EquityPoint, PaperAnalytics } from '../types.ts'
import { fmt } from '../utils/format.ts'
import { SectionHeading } from './Common.tsx'

interface EquityChartProps {
  points: EquityPoint[]
  height?: number
}

export const EquityCurveChart = memo(function EquityCurveChart({
  points,
  height = 132,
}: EquityChartProps) {
  const width = 820
  const padL = 56
  const padR = 14
  const padT = 12
  const padB = 18
  const innerW = width - padL - padR
  const innerH = height - padT - padB

  const series =
    points.length >= 2
      ? points
      : points.length === 1
        ? [points[0], points[0]]
        : [
            { ts: '', gross_pnl: 0, net_pnl: 0, drawdown: 0 },
            { ts: '', gross_pnl: 0, net_pnl: 0, drawdown: 0 },
          ]

  const allVals = series.flatMap((p) => [p.net_pnl, p.gross_pnl, 0])
  let minV = Math.min(...allVals)
  let maxV = Math.max(...allVals)
  if (Math.abs(maxV - minV) < 1e-6) {
    minV -= 1
    maxV += 1
  } else {
    const pad = (maxV - minV) * 0.1
    minV -= pad
    maxV += pad
  }

  const xOf = (i: number) =>
    padL + (series.length <= 1 ? 0 : (i / (series.length - 1)) * innerW)
  const yOf = (v: number) => padT + ((maxV - v) / (maxV - minV)) * innerH

  const netLine = series
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.net_pnl).toFixed(1)}`)
    .join(' ')
  const grossLine = series
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.gross_pnl).toFixed(1)}`)
    .join(' ')

  const zeroY = yOf(0)
  const netArea = `${netLine} L${xOf(series.length - 1).toFixed(1)},${zeroY.toFixed(1)} L${xOf(0).toFixed(1)},${zeroY.toFixed(1)} Z`

  const lastNet = series[series.length - 1]?.net_pnl ?? 0
  const strokeColor = lastNet >= 0 ? 'var(--green)' : 'var(--red)'
  const fillColor = lastNet >= 0 ? 'var(--green-faint)' : 'var(--red-faint)'

  return (
    <div className="equity-chart">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="equity-chart__svg"
        role="img"
        aria-label="Equity curve showing gross and net PnL over time"
      >
        {/* Horizontal gridlines */}
        {[maxV, 0, minV].map((val, idx) => {
          const y = yOf(val)
          return (
            <g key={idx}>
              <line
                x1={padL}
                x2={width - padR}
                y1={y}
                y2={y}
                stroke={val === 0 ? 'var(--border-bright)' : 'var(--border)'}
                strokeDasharray={val === 0 ? undefined : '2 3'}
                strokeWidth="1"
              />
              <text
                x={padL - 6}
                y={y + 3}
                textAnchor="end"
                className="equity-chart__axis"
              >
                {val >= 0 ? `+${fmt(val, 2)}` : fmt(val, 2)}
              </text>
            </g>
          )
        })}

        {/* Net PnL area fill */}
        <path d={netArea} fill={fillColor} />

        {/* Gross PnL dashed curve */}
        <path
          d={grossLine}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="1.25"
          strokeDasharray="4 3"
          opacity="0.75"
        />

        {/* Net PnL solid curve */}
        <path d={netLine} fill="none" stroke={strokeColor} strokeWidth="2" />
      </svg>
      <div className="equity-chart__legend">
        <span className="equity-chart__key">
          <span className="equity-chart__swatch" style={{ background: strokeColor }} />
          Net PnL
        </span>
        <span className="equity-chart__key">
          <span className="equity-chart__swatch equity-chart__swatch--dash" />
          Gross PnL
        </span>
        <span className="equity-chart__key muted">{points.length} pts</span>
      </div>
    </div>
  )
})

interface AnalyticsPanelProps {
  analytics: PaperAnalytics | undefined
}

export const AnalyticsPanel = memo(function AnalyticsPanel({
  analytics,
}: AnalyticsPanelProps) {
  const a = analytics ?? {
    trade_count: 0,
    win_count: 0,
    win_rate: 0,
    avg_net_bps: 0,
    total_volume_quote: 0,
    max_drawdown: 0,
    latency_missed_fills: 0,
    in_flight_count: 0,
    equity_curve: [],
    by_symbol: [],
    by_route: [],
  }

  return (
    <section className="panel panel--grow">
      <SectionHeading
        title="Performance analytics"
        right={
          <span className="panel__hint">
            {a.trade_count} trades · {a.in_flight_count > 0 ? `${a.in_flight_count} in flight` : 'live curve'}
          </span>
        }
      />

      <div className="kpi-grid">
        <div className="kpi-cell">
          <span className="kpi-cell__label">Win rate</span>
          <span className={`kpi-cell__val num ${a.win_rate >= 50 ? 'pos' : ''}`}>
            {fmt(a.win_rate, 1)}%
          </span>
          <span className="kpi-cell__sub num">
            {a.win_count}/{a.trade_count}
          </span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-cell__label">Avg net spread</span>
          <span className={`kpi-cell__val num ${a.avg_net_bps > 0 ? 'pos' : ''}`}>
            {a.avg_net_bps >= 0 ? '+' : ''}
            {fmt(a.avg_net_bps, 1)} bps
          </span>
          <span className="kpi-cell__sub">realized</span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-cell__label">Volume</span>
          <span className="kpi-cell__val num">${fmt(a.total_volume_quote, 0)}</span>
          <span className="kpi-cell__sub">USDT notional</span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-cell__label">Max drawdown</span>
          <span className={`kpi-cell__val num ${a.max_drawdown > 0 ? 'neg' : ''}`}>
            -{fmt(a.max_drawdown, 2)}
          </span>
          <span className="kpi-cell__sub">USDT peak→trough</span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-cell__label">Missed fills</span>
          <span className="kpi-cell__val num">{a.latency_missed_fills}</span>
          <span className="kpi-cell__sub">latency re-check</span>
        </div>
      </div>

      <div className="analytics-chart-wrap">
        <EquityCurveChart points={a.equity_curve} />
      </div>

      <div className="analytics-split">
        <div className="analytics-subpanel">
          <div className="analytics-subpanel__title">Profitability by pair</div>
          {a.by_symbol.length > 0 ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Pair</th>
                    <th className="data-table__num">Trades</th>
                    <th className="data-table__num">Avg bps</th>
                    <th className="data-table__num">Volume</th>
                    <th className="data-table__num">Gross PnL</th>
                  </tr>
                </thead>
                <tbody>
                  {a.by_symbol.map((row) => (
                    <tr key={row.symbol}>
                      <td className="data-table__pair mono">{row.symbol}</td>
                      <td className="data-table__num num">{row.trades}</td>
                      <td className="data-table__num num">{fmt(row.avg_net_bps, 1)}</td>
                      <td className="data-table__num num">${fmt(row.volume_quote, 0)}</td>
                      <td className={`data-table__num num ${row.gross_pnl >= 0 ? 'pos' : 'neg'}`}>
                        {row.gross_pnl >= 0 ? '+' : ''}
                        {fmt(row.gross_pnl, 4)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="panel__empty">No pair fills yet.</div>
          )}
        </div>

        <div className="analytics-subpanel">
          <div className="analytics-subpanel__title">Profitability by route</div>
          {a.by_route.length > 0 ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Route</th>
                    <th className="data-table__num">Trades</th>
                    <th className="data-table__num">Win %</th>
                    <th className="data-table__num">Avg bps</th>
                    <th className="data-table__num">Gross PnL</th>
                  </tr>
                </thead>
                <tbody>
                  {a.by_route.map((row) => (
                    <tr key={row.route}>
                      <td className="mono">{row.route}</td>
                      <td className="data-table__num num">{row.trades}</td>
                      <td className="data-table__num num">
                        {row.trades > 0 ? `${fmt((row.wins / row.trades) * 100, 0)}%` : '—'}
                      </td>
                      <td className="data-table__num num">{fmt(row.avg_net_bps, 1)}</td>
                      <td className={`data-table__num num ${row.gross_pnl >= 0 ? 'pos' : 'neg'}`}>
                        {row.gross_pnl >= 0 ? '+' : ''}
                        {fmt(row.gross_pnl, 4)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="panel__empty">No route fills yet.</div>
          )}
        </div>
      </div>
    </section>
  )
})

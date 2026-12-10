import type { ReactNode } from 'react'
import type { TickSnapshot } from '../types.ts'
import { exchangeLabel, fmt, num } from '../utils/format.ts'

export function SectionHeading({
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

export function ExchangeBadge({ name }: { name: string }) {
  return <span className={`ex-badge ex-badge--${name}`}>{exchangeLabel(name)}</span>
}

export function PriceCell({ tick }: { tick?: TickSnapshot }) {
  if (!tick) return <td className="tk-cell tk-cell--empty">—</td>
  return (
    <td className={`tk-cell${tick.stale ? ' tk-cell--stale' : ''}`}>
      <div className="num tk-cell__bid">{fmt(num(tick.bid))}</div>
      <div className="num tk-cell__ask">{fmt(num(tick.ask))}</div>
    </td>
  )
}

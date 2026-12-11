import { memo } from 'react'
import type { PaperState, Spread } from '../types.ts'
import { bpsStr, exchangeLabel, fmt, num } from '../utils/format.ts'

interface HeroStripProps {
  bestLiveSpread: Spread | null
  thresholdBps: string | null
  paper: PaperState | null
}

export const HeroStrip = memo(function HeroStrip({
  bestLiveSpread,
  thresholdBps,
  paper,
}: HeroStripProps) {
  const pnlNet = num(paper?.pnl_net ?? '0')
  const pnlNetAcc = pnlNet >= 0 ? 'green' : 'red'
  const threshold = thresholdBps !== null ? num(thresholdBps) : 0
  const liveBps = bestLiveSpread ? num(bestLiveSpread.net_bps) : null
  const isActionable = liveBps !== null && liveBps >= threshold

  const valueCls =
    liveBps === null
      ? ''
      : isActionable
        ? ' hero__value--green'
        : liveBps >= 0
          ? ' hero__value--muted'
          : ' hero__value--neg'

  return (
    <div className={paper ? 'hero-strip' : 'hero-strip hero-strip--single'}>
      <section className={bestLiveSpread ? 'hero' : 'hero hero--empty'}>
        {bestLiveSpread ? (
          <>
            <div className="hero__main">
              <div className="hero__label">
                {isActionable ? 'Best opportunity · live' : 'Best live spread'}
              </div>
              <div className={`hero__value num${valueCls}`}>
                {bpsStr(bestLiveSpread.net_bps)}
              </div>
              <div className="hero__leg">
                {bestLiveSpread.symbol} · buy on{' '}
                <strong>{exchangeLabel(bestLiveSpread.buy_exchange)}</strong> · sell on{' '}
                <strong>{exchangeLabel(bestLiveSpread.sell_exchange)}</strong>
                {!isActionable && thresholdBps !== null && (
                  <span className="muted"> · below {bpsStr(thresholdBps)} threshold</span>
                )}
              </div>
            </div>
            <div className="hero__side">
              <div className="hero__kv">
                <span className="hero__k">buy @</span>
                <span className="num">{fmt(num(bestLiveSpread.buy_price))}</span>
              </div>
              <div className="hero__kv">
                <span className="hero__k">sell @</span>
                <span className="num">{fmt(num(bestLiveSpread.sell_price))}</span>
              </div>
              <div className="hero__kv">
                <span className="hero__k">fees</span>
                <span className="num">{fmt(num(bestLiveSpread.total_fees) * 100, 3)}%</span>
              </div>
              <div className="hero__kv">
                <span className="hero__k">slippage</span>
                <span className="num">{fmt(num(bestLiveSpread.slippage) * 100, 3)}%</span>
              </div>
            </div>
          </>
        ) : (
          <div className="hero__main">
            <div className="hero__label">Best opportunity · live</div>
            <div className="hero__value num">—</div>
            <div className="hero__leg">
              Waiting for live cross-exchange quotes across enabled venues…
            </div>
          </div>
        )}
      </section>

      {paper && (
        <section
          className={`pnl-tile pnl-tile--${pnlNetAcc}`}
          aria-live="polite"
          aria-atomic="true"
        >
          <div className="pnl-tile__label">Net PnL</div>
          <div className="pnl-tile__value-row">
            <div className="pnl-tile__value num">
              {pnlNet >= 0 ? '+' : ''}
              {fmt(pnlNet, 4)}
            </div>
            <div className="pnl-tile__unit mono">USDT</div>
          </div>
          <div className="pnl-tile__breakdown mono">
            <span>gross {fmt(num(paper.pnl_gross), 2)}</span>
            <span>rebal −{fmt(num(paper.rebalance_cost_quote), 2)}</span>
          </div>
          {paper.halt_reason && (
            <div className="pnl-tile__halt mono" role="status">
              Halted: {paper.halt_reason}
            </div>
          )}
        </section>
      )}
    </div>
  )
})

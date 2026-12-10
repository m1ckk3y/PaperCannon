import { memo } from 'react'
import type { PaperState, Spread } from '../types.ts'
import { bpsStr, exchangeLabel, fmt, num } from '../utils/format.ts'

interface HeroStripProps {
  bestOpp: Spread | null
  thresholdBps: string | null
  paper: PaperState | null
}

export const HeroStrip = memo(function HeroStrip({
  bestOpp,
  thresholdBps,
  paper,
}: HeroStripProps) {
  const pnlNet = num(paper?.pnl_net ?? '0')
  const pnlNetAcc = pnlNet >= 0 ? 'green' : 'red'

  return (
    <div className={paper ? 'hero-strip' : 'hero-strip hero-strip--single'}>
      <section className={bestOpp ? 'hero' : 'hero hero--empty'}>
        {bestOpp ? (
          <>
            <div className="hero__main">
              <div className="hero__label">Best opportunity</div>
              <div className="hero__value num hero__value--green">
                {bpsStr(bestOpp.net_bps)}
              </div>
              <div className="hero__leg">
                {bestOpp.symbol} · buy on{' '}
                <strong>{exchangeLabel(bestOpp.buy_exchange)}</strong> · sell on{' '}
                <strong>{exchangeLabel(bestOpp.sell_exchange)}</strong>
              </div>
            </div>
            <div className="hero__side">
              <div className="hero__kv">
                <span className="hero__k">buy @</span>
                <span className="num">{fmt(num(bestOpp.buy_price))}</span>
              </div>
              <div className="hero__kv">
                <span className="hero__k">sell @</span>
                <span className="num">{fmt(num(bestOpp.sell_price))}</span>
              </div>
              <div className="hero__kv">
                <span className="hero__k">fees</span>
                <span className="num">{fmt(num(bestOpp.total_fees) * 100, 3)}%</span>
              </div>
              <div className="hero__kv">
                <span className="hero__k">slippage</span>
                <span className="num">{fmt(num(bestOpp.slippage) * 100, 3)}%</span>
              </div>
            </div>
          </>
        ) : (
          <div className="hero__main">
            <div className="hero__label">Best opportunity</div>
            <div className="hero__value num">—</div>
            <div className="hero__leg">
              No spread above {thresholdBps ? bpsStr(thresholdBps) : 'threshold'} yet.
              Waiting for a cross-exchange edge…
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

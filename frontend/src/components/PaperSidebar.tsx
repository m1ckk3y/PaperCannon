import { memo, useEffect, useMemo, useState } from 'react'
import type { PaperState, TransferRoutePreview } from '../types.ts'
import { exchangeLabel, fmt, num, safeJson } from '../utils/format.ts'
import { ExchangeBadge, SectionHeading } from './Common.tsx'

interface PaperSidebarProps {
  exchanges: string[]
  balanceAssets: string[]
  paper: PaperState | null
  paperBusy: boolean
  paperError: string | null
  onPaperAction: (endpoint: string, body?: object) => Promise<boolean>
}

export const PaperSidebar = memo(function PaperSidebar({
  exchanges,
  balanceAssets,
  paper,
  paperBusy,
  paperError,
  onPaperAction,
}: PaperSidebarProps) {
  const [tfAsset, setTfAsset] = useState('')
  const [tfFrom, setTfFrom] = useState('')
  const [tfTo, setTfTo] = useState('')
  const [tfAmount, setTfAmount] = useState('')
  const [confirmReset, setConfirmReset] = useState(false)
  const [routePreview, setRoutePreview] = useState<TransferRoutePreview | null>(null)

  const tfSourceBalance = (ex: string, asset: string) =>
    num(paper?.balances?.[ex]?.[asset] ?? '0')

  const affordable = useMemo(
    () =>
      balanceAssets.filter(
        (a) => tfFrom !== '' && num(paper?.balances?.[tfFrom]?.[a] ?? '0') > 0,
      ),
    [balanceAssets, tfFrom, paper?.balances],
  )
  const assetDefault = affordable[0] ?? balanceAssets[0] ?? ''
  const activeAsset = balanceAssets.includes(tfAsset) ? tfAsset : assetDefault

  // Auto-cancel inline reset confirmation after 5 seconds so accidental double-clicks stay safe
  useEffect(() => {
    if (!confirmReset) return
    const timer = window.setTimeout(() => setConfirmReset(false), 5000)
    return () => window.clearTimeout(timer)
  }, [confirmReset])

  const sourceBalanceStr = tfFrom && activeAsset ? (paper?.balances?.[tfFrom]?.[activeAsset] ?? '0') : ''

  // Fetch transfer route preview (cheapest shared network, fee, min, max sendable)
  useEffect(() => {
    if (!activeAsset || !tfFrom || !tfTo || tfFrom === tfTo) {
      return
    }
    let cancelled = false
    const controller = new AbortController()
    const url = `/api/paper/transfer-route?asset=${encodeURIComponent(activeAsset)}&from=${encodeURIComponent(tfFrom)}&to=${encodeURIComponent(tfTo)}`
    fetch(url, { signal: controller.signal })
      .then((res) => (res.ok ? safeJson<TransferRoutePreview>(res) : null))
      .then((data) => {
        if (!cancelled && data && typeof data.supported === 'boolean') {
          setRoutePreview(data)
        }
      })
      .catch(() => {
        // Ignore aborted or transient preview requests
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [activeAsset, tfFrom, tfTo, sourceBalanceStr, paper?.transfer_delay_enabled, paper?.transfer_delay_scale])

  const activePreview =
    activeAsset &&
    tfFrom &&
    tfTo &&
    tfFrom !== tfTo &&
    routePreview &&
    routePreview.asset === activeAsset &&
    routePreview.from_exchange === tfFrom &&
    routePreview.to_exchange === tfTo
      ? routePreview
      : null

  const parsedAmount = Number(tfAmount.trim())
  const amountValid = Number.isFinite(parsedAmount) && parsedAmount > 0
  const belowMin =
    Boolean(activePreview?.supported) &&
    (activePreview?.min ?? 0) > 0 &&
    amountValid &&
    parsedAmount < (activePreview?.min ?? 0)
  const exceedsMax =
    Boolean(activePreview?.supported) &&
    amountValid &&
    parsedAmount > (activePreview?.max_sendable ?? 0) + 1e-12

  const canSubmitTransfer =
    !paperBusy &&
    Boolean(activeAsset) &&
    Boolean(tfFrom) &&
    Boolean(tfTo) &&
    tfFrom !== tfTo &&
    amountValid &&
    !belowMin &&
    !exceedsMax &&
    (activePreview === null || activePreview.supported)

  async function handleTransferSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!canSubmitTransfer) return
    const ok = await onPaperAction('transfer', {
      asset: activeAsset,
      from_exchange: tfFrom,
      to_exchange: tfTo,
      amount: tfAmount.trim(),
    })
    if (ok) setTfAmount('')
  }

  async function handleConfirmReset() {
    setConfirmReset(false)
    await onPaperAction('reset')
  }

  return (
    <aside className="layout__right">
      {/* Paper trading status & controls */}
      <section className="panel">
        <SectionHeading
          title="Paper trading"
          right={
            <span className={`paper-status${paper?.enabled ? '' : ' paper-status--off'}`}>
              <span
                className={`conn__dot ${paper?.enabled ? 'paper-on' : 'paper-off'}`}
                aria-hidden="true"
              />
              {paper?.enabled ? 'executing' : 'paused'}
            </span>
          }
        />

        <div className="paper-controls">
          <div className="paper-controls__btns">
            <button
              type="button"
              className={`btn ${paper?.enabled ? 'btn--warn' : 'btn--primary'}`}
              onClick={() => void onPaperAction(paper?.enabled ? 'pause' : 'resume')}
              disabled={paperBusy}
            >
              {paper?.enabled ? 'Pause' : 'Resume'}
            </button>
            {confirmReset ? (
              <>
                <button
                  type="button"
                  className="btn btn--warn"
                  onClick={() => void handleConfirmReset()}
                  disabled={paperBusy}
                >
                  Confirm reset?
                </button>
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => setConfirmReset(false)}
                  disabled={paperBusy}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => setConfirmReset(true)}
                disabled={paperBusy}
              >
                Reset
              </button>
            )}
          </div>

          {paperError && (
            <div className="paper-controls__error" role="alert">
              {paperError}
            </div>
          )}
        </div>
      </section>

      {/* Balances panel */}
      <section className="panel">
        <SectionHeading
          title="Balances"
          right={<span className="panel__hint">{balanceAssets.length} assets</span>}
        />
        <div className="table-wrap">
          <table className="data-table data-table--balances">
            <thead>
              <tr>
                <th>Asset</th>
                {exchanges.map((ex) => (
                  <th key={ex} className="data-table__num">
                    <ExchangeBadge name={ex} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {balanceAssets.map((asset) => (
                <tr key={asset}>
                  <td className="data-table__pair mono">{asset}</td>
                  {exchanges.map((ex) => {
                    const v = paper?.balances?.[ex]?.[asset]
                    const inflight = num(paper?.in_flight?.[ex]?.[asset] ?? '0')
                    return (
                      <td key={ex} className="data-table__num num">
                        {v === undefined ? (
                          <span className="tk-cell--empty">—</span>
                        ) : (
                          <>
                            <span className={num(v) > 0 ? '' : 'muted'}>{fmt(num(v), 4)}</span>
                            {inflight > 0 && (
                              <div className="inflight-sub" title="Incoming on-chain transfer in flight">
                                +{fmt(inflight, 2)}
                              </div>
                            )}
                          </>
                        )}
                      </td>
                    )
                  })}
                </tr>
              ))}
              {balanceAssets.length === 0 && (
                <tr>
                  <td colSpan={exchanges.length + 1} className="tk-cell--empty">
                    No pairs watched yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {Object.entries(paper?.rebalance ?? {}).length > 0 && (
          <div className="rebalance">
            {Object.entries(paper?.rebalance ?? {}).map(([ex, assets]) => (
              <span key={ex} className="rebalance__flag">
                <ExchangeBadge name={ex} /> rebalance:{' '}
                <span className="mono">{assets.join(', ')}</span>
              </span>
            ))}
          </div>
        )}
      </section>

      {/* Withdrawal fees paid */}
      {paper && (
        <section className="panel">
          <SectionHeading
            title="Withdrawal fees paid"
            right={<span className="panel__hint">asset × venue</span>}
          />
          <div className="table-wrap">
            <table className="data-table data-table--fees">
              <thead>
                <tr>
                  <th>Asset</th>
                  {exchanges.map((ex) => (
                    <th key={ex} className="data-table__num">
                      <ExchangeBadge name={ex} />
                    </th>
                  ))}
                  <th className="data-table__num data-table__total">Total</th>
                </tr>
              </thead>
              <tbody>
                {balanceAssets.map((asset) => {
                  const fq = paper.withdrawal_fees_quote ?? {}
                  const rowTotal = num(
                    paper.withdrawal_fees_quote_totals?.by_asset?.[asset] ?? '0',
                  )
                  return (
                    <tr key={asset}>
                      <td className="data-table__pair mono">{asset}</td>
                      {exchanges.map((ex) => {
                        const v = num(fq[ex]?.[asset] ?? '0')
                        return (
                          <td key={ex} className="data-table__num num">
                            {v > 0 ? fmt(v, 2) : <span className="tk-cell--empty">—</span>}
                          </td>
                        )
                      })}
                      <td className="data-table__num num data-table__total">
                        {rowTotal > 0 ? fmt(rowTotal, 2) : <span className="tk-cell--empty">—</span>}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td className="data-table__total">Total</td>
                  {exchanges.map((ex) => {
                    const colTotal = num(
                      paper.withdrawal_fees_quote_totals?.by_exchange?.[ex] ?? '0',
                    )
                    return (
                      <td key={ex} className="data-table__num num">
                        {colTotal > 0 ? fmt(colTotal, 2) : <span className="tk-cell--empty">—</span>}
                      </td>
                    )
                  })}
                  <td className="data-table__num num data-table__grand data-table__total">
                    {(() => {
                      const usd = num(paper.withdrawal_fees_quote_totals?.grand ?? '0')
                      return usd > 0 ? fmt(usd, 2) : <span className="tk-cell--empty">—</span>
                    })()}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      )}

      {/* Rebalance moves */}
      {paper && (
        <section className="panel panel--grow">
          <SectionHeading
            title="Rebalance moves"
            right={
              <div className="heading-actions">
                <a
                  className="export-link"
                  href="/api/export?dataset=transfers&format=csv"
                  download="papercannon-transfers.csv"
                >
                  CSV
                </a>
                <a
                  className="export-link"
                  href="/api/export?dataset=transfers&format=json"
                  download="papercannon-transfers.json"
                >
                  JSON
                </a>
              </div>
            }
          />

          <form className="paper-transfer paper-transfer--panel" onSubmit={handleTransferSubmit}>
            <select
              className="paper-transfer__field"
              value={activeAsset}
              onChange={(e) => setTfAsset(e.target.value)}
              aria-label="Asset to transfer"
            >
              {balanceAssets.map((a) => {
                const have = tfFrom ? tfSourceBalance(tfFrom, a) : 0
                return (
                  <option key={a} value={a}>
                    {a}
                    {tfFrom ? ` · ${fmt(have, 4)}` : ''}
                  </option>
                )
              })}
            </select>
            <select
              className="paper-transfer__field paper-transfer__field--ex"
              value={tfFrom}
              onChange={(e) => setTfFrom(e.target.value)}
              aria-label="From exchange"
            >
              <option value="">from…</option>
              {exchanges.map((ex) => (
                <option key={ex} value={ex} disabled={ex === tfTo}>
                  {exchangeLabel(ex)}
                </option>
              ))}
            </select>
            <span className="route-arrow">→</span>
            <select
              className="paper-transfer__field paper-transfer__field--ex"
              value={tfTo}
              onChange={(e) => setTfTo(e.target.value)}
              aria-label="To exchange"
            >
              <option value="">to…</option>
              {exchanges.map((ex) => (
                <option key={ex} value={ex} disabled={ex === tfFrom}>
                  {exchangeLabel(ex)}
                </option>
              ))}
            </select>
            <input
              className="paper-transfer__field mono"
              placeholder="amount"
              value={tfAmount}
              onChange={(e) => setTfAmount(e.target.value)}
              inputMode="decimal"
              aria-label="Amount"
            />
            <button type="submit" className="btn btn--ghost" disabled={!canSubmitTransfer}>
              Transfer
            </button>
          </form>

          {activePreview && (
            <div
              className={`transfer-route-info mono${
                !activePreview.supported || belowMin || exceedsMax ? ' transfer-route-info--warn' : ''
              }`}
            >
              {activePreview.supported ? (
                <>
                  <span>
                    via <strong>{activePreview.network ?? 'default'}</strong> · fee{' '}
                    {fmt(activePreview.fee, 4)} {activePreview.asset}
                    {activePreview.min > 0 ? ` · min ${fmt(activePreview.min, 4)}` : ''}
                    {activePreview.confirm_sec > 0 ? ` · ~${activePreview.confirm_sec}s` : ''}
                    {belowMin ? ' · below min' : ''}
                    {exceedsMax ? ' · exceeds max' : ''}
                  </span>
                  <button
                    type="button"
                    className="transfer-max-btn"
                    disabled={activePreview.max_sendable <= 0}
                    onClick={() => setTfAmount(String(activePreview.max_sendable))}
                    title={`Fill max sendable (${fmt(activePreview.max_sendable, 6)} ${activePreview.asset})`}
                  >
                    Max {fmt(activePreview.max_sendable, 4)}
                  </button>
                </>
              ) : (
                <span>{activePreview.reason}</span>
              )}
            </div>
          )}

          {paper.transfers?.length > 0 ? (
            <div className="table-wrap">
              <table className="data-table data-table--transfers">
                <thead>
                  <tr>
                    <th>Asset</th>
                    <th>From</th>
                    <th>To</th>
                    <th className="data-table__net">Network</th>
                    <th className="data-table__num">Amount</th>
                    <th className="data-table__num">Fee</th>
                  </tr>
                </thead>
                <tbody>
                  {paper.transfers.slice(0, 6).map((t, idx) => (
                    <tr
                      key={t.id ?? `${idx}-${t.asset}-${t.from_exchange}-${t.to_exchange}-${t.amount}`}
                    >
                      <td className="mono">
                        {t.asset}
                        {t.status === 'in_flight' && (
                          <span
                            className="status-tag status-tag--flight"
                            title={t.eta_ts ? `ETA ${t.eta_ts.slice(11, 19)} UTC` : 'Confirming on chain'}
                          >
                            {t.confirm_sec ? `${t.confirm_sec}s` : 'pending'}
                          </span>
                        )}
                      </td>
                      <td>
                        <ExchangeBadge name={t.from_exchange} />
                      </td>
                      <td>
                        <ExchangeBadge name={t.to_exchange} />
                      </td>
                      <td className="mono data-table__net">{t.network ?? '—'}</td>
                      <td className="data-table__num num">{fmt(num(t.amount), 2)}</td>
                      <td className="data-table__num num muted">{fmt(num(t.fee), 4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="panel__empty">No moves yet.</div>
          )}
        </section>
      )}
    </aside>
  )
})

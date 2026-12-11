import { Router } from 'express'
import type { PaperFilledTrade, TransferRecord } from '../types.ts'
import { toCsv } from '../validation.ts'
import type { AppRouteContext } from './context.ts'

export function createExportRouter(ctx: AppRouteContext): Router {
  const router = Router()

  router.get('/', (req, res) => {
    const dataset =
      typeof req.query.dataset === 'string' ? req.query.dataset.trim().toLowerCase() : 'trades'
    const format =
      typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'csv'
    const source =
      typeof req.query.source === 'string' ? req.query.source.trim().toLowerCase() : 'memory'

    if (!['trades', 'opportunities', 'transfers'].includes(dataset)) {
      res.status(400).json({ detail: "dataset must be 'trades', 'opportunities', or 'transfers'" })
      return
    }
    if (!['csv', 'json'].includes(format)) {
      res.status(400).json({ detail: "format must be 'csv' or 'json'" })
      return
    }
    if (!['memory', 'log'].includes(source)) {
      res.status(400).json({ detail: "source must be 'memory' or 'log'" })
      return
    }

    const tradesList: PaperFilledTrade[] =
      source === 'log' && ctx.store
        ? ctx.store
            .readEvents('trade')
            .filter((e): e is { kind: 'trade'; ts: string; data: PaperFilledTrade } => e.kind === 'trade')
            .map((e) => e.data)
        : ctx.paper.trades

    const transfersList: TransferRecord[] =
      source === 'log' && ctx.store
        ? ctx.store
            .readEvents('transfer')
            .filter(
              (e): e is { kind: 'transfer'; ts: string; data: TransferRecord } => e.kind === 'transfer',
            )
            .map((e) => e.data)
        : ctx.paper.transfers

    if (format === 'json') {
      res.setHeader('Content-Disposition', `attachment; filename="papercannon-${dataset}.json"`)
      if (dataset === 'trades') {
        res.json(tradesList)
      } else if (dataset === 'opportunities') {
        res.json(ctx.pipeline.opportunities)
      } else {
        res.json(transfersList)
      }
      return
    }

    let csv = ''
    if (dataset === 'trades') {
      csv = toCsv(
        ['ts', 'symbol', 'buy_exchange', 'sell_exchange', 'amount', 'buy_price', 'sell_price', 'net_bps', 'fees_usdt', 'pnl_usdt'],
        tradesList.map((t) => [
          t.ts,
          t.symbol,
          t.buy_exchange,
          t.sell_exchange,
          t.amount,
          t.buy_price,
          t.sell_price,
          t.net_bps,
          t.fees,
          t.pnl,
        ]),
      )
    } else if (dataset === 'opportunities') {
      csv = toCsv(
        ['ts', 'symbol', 'buy_exchange', 'sell_exchange', 'buy_price', 'sell_price', 'net_bps', 'fillable_quote'],
        ctx.pipeline.opportunities.map((o) => [
          o.ts,
          o.symbol,
          o.buy_exchange,
          o.sell_exchange,
          o.buy_price,
          o.sell_price,
          o.net_bps,
          o.fillable_quote ?? '',
        ]),
      )
    } else {
      csv = toCsv(
        ['id', 'ts', 'asset', 'from_exchange', 'to_exchange', 'amount', 'fee', 'network', 'status', 'confirm_sec'],
        transfersList.map((tr) => [
          tr.id,
          tr.ts ?? '',
          tr.asset,
          tr.from_exchange,
          tr.to_exchange,
          tr.amount,
          tr.fee,
          tr.network ?? '',
          tr.status ?? 'settled',
          tr.confirm_sec ?? 0,
        ]),
      )
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="papercannon-${dataset}.csv"`)
    res.send(csv)
  })

  return router
}

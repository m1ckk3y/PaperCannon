import { Router } from 'express'
import { normalizeSymbol } from '../symbols.ts'
import { ASSET_RE, parseFiniteNum } from '../validation.ts'
import type { AppRouteContext } from './context.ts'

export function createPaperRouter(ctx: AppRouteContext): Router {
  const router = Router()

  router.post('/pause', async (_req, res) => {
    await ctx.paper.runExclusive(() => {
      ctx.paper.enabled = false
      ctx.settings.paper_enabled = false
    })
    ctx.notifyMutation()
    res.json({ enabled: false })
  })

  router.post('/resume', async (_req, res) => {
    await ctx.paper.runExclusive(() => {
      ctx.paper.enabled = true
      ctx.settings.paper_enabled = true
    })
    ctx.notifyMutation()
    res.json({ enabled: true })
  })

  router.post('/rebalance', async (_req, res) => {
    try {
      const transfers = await ctx.paper.rebalanceAllLocked()
      ctx.notifyMutation()
      res.json({ ok: true, transfers, balances: ctx.serializeBalances() })
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : 'rebalance failed' })
    }
  })

  router.post('/trading-toggle', async (req, res) => {
    try {
      const body = req.body as { kind?: unknown; key?: unknown; enabled?: unknown }
      if (typeof body?.key !== 'string' || !body.key.trim()) {
        res.status(400).json({ detail: 'key must be a non-empty string' })
        return
      }
      if (typeof body?.enabled !== 'boolean') {
        res.status(400).json({ detail: 'enabled must be a boolean' })
        return
      }
      const enabledFlag = body.enabled
      if (body.kind === 'symbol') {
        const canonical = normalizeSymbol(body.key)
        await ctx.paper.runExclusive(() => {
          ctx.paper.setSymbolEnabled(canonical, enabledFlag)
          if (!enabledFlag) ctx.pipeline.dropSymbol(canonical)
        })
      } else if (body.kind === 'exchange') {
        const ex = body.key.trim().toLowerCase()
        if (!ctx.allowedExchanges.has(ex)) {
          res.status(400).json({ detail: `unknown exchange '${body.key}'` })
          return
        }
        await ctx.paper.runExclusive(() => {
          ctx.paper.setExchangeEnabled(ex, enabledFlag)
        })
      } else {
        res.status(400).json({ detail: "kind must be 'symbol' or 'exchange'" })
        return
      }
      ctx.notifyMutation()
      res.json({
        ok: true,
        disabled_symbols: [...ctx.paper.disabledSymbols].sort(),
        disabled_exchanges: [...ctx.paper.disabledExchanges].sort(),
      })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/transfer-route', (req, res) => {
    const asset = typeof req.query.asset === 'string' ? req.query.asset.trim().toUpperCase() : ''
    const from = typeof req.query.from === 'string' ? req.query.from.trim().toLowerCase() : ''
    const to = typeof req.query.to === 'string' ? req.query.to.trim().toLowerCase() : ''

    if (!asset || !ASSET_RE.test(asset)) {
      res.status(400).json({ detail: 'invalid asset parameter' })
      return
    }
    if (!from || !ctx.allowedExchanges.has(from)) {
      res.status(400).json({ detail: `unknown source exchange '${from}'` })
      return
    }
    if (!to || !ctx.allowedExchanges.has(to)) {
      res.status(400).json({ detail: `unknown destination exchange '${to}'` })
      return
    }

    res.json(ctx.paper.previewTransferRoute(asset, from, to))
  })

  router.post('/transfer', async (req, res) => {
    try {
      const body = req.body as {
        asset?: unknown
        from_exchange?: unknown
        to_exchange?: unknown
        amount?: unknown
      }
      if (
        typeof body?.asset !== 'string' ||
        typeof body?.from_exchange !== 'string' ||
        typeof body?.to_exchange !== 'string'
      ) {
        res.status(400).json({ detail: 'asset, from_exchange, and to_exchange must be strings' })
        return
      }
      const amount = parseFiniteNum(body.amount, 'amount', { gt: 0, max: 1e9 })
      const result = await ctx.paper.transferWithReasonLocked(
        body.asset,
        body.from_exchange,
        body.to_exchange,
        amount,
      )
      if (!result.ok) {
        res.status(400).json({
          detail: result.reason ?? 'transfer failed',
        })
        return
      }
      ctx.notifyMutation()
      res.json({ ok: true, transfer: result.transfer, balances: ctx.serializeBalances() })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  router.post('/reset', async (_req, res) => {
    try {
      ctx.store?.clearEventLog()
      await ctx.pipeline.seedAll()
      ctx.notifyMutation()
      res.json({ ok: true, balances: ctx.serializeBalances() })
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : 'reset failed' })
    }
  })

  return router
}

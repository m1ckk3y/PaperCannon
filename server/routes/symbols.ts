import { Router } from 'express'
import { normalizeSymbol } from '../symbols.ts'
import { MAX_SYMBOLS } from '../validation.ts'
import type { AppRouteContext } from './context.ts'

export function createSymbolsRouter(ctx: AppRouteContext): Router {
  const router = Router()

  router.get('/', (_req, res) => {
    res.json({ symbols: ctx.pipeline.symbols })
  })

  router.post('/', async (req, res) => {
    try {
      const body = req.body as { symbol?: unknown }
      if (typeof body?.symbol !== 'string') {
        res.status(400).json({ detail: 'symbol must be a string' })
        return
      }
      const canonical = normalizeSymbol(body.symbol)
      if (!ctx.pipeline.symbols.includes(canonical) && ctx.pipeline.symbols.length >= MAX_SYMBOLS) {
        res.status(400).json({ detail: `maximum of ${MAX_SYMBOLS} watched symbols reached` })
        return
      }
      const added = await ctx.pipeline.addSymbol(canonical)
      ctx.notifyMutation()
      res.json({ symbol: canonical, added, symbols: ctx.pipeline.symbols })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  router.delete('/', async (req, res) => {
    try {
      if (typeof req.query.symbol !== 'string') {
        res.status(400).json({ detail: 'symbol query parameter must be a string' })
        return
      }
      const canonical = normalizeSymbol(req.query.symbol)
      const removed = await ctx.pipeline.removeSymbol(canonical)
      ctx.notifyMutation()
      res.json({ symbol: canonical, removed, symbols: ctx.pipeline.symbols })
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) })
    }
  })

  return router
}

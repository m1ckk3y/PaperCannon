import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApiApp, csvCell, parseFiniteNum } from '../server.ts'
import { validateWebhookUrl } from './alerts.ts'
import { createDefaultSettings } from './config.ts'
import {
  findKrakenEntry,
  isTransientNetworkError,
  parseBigOneBatchTickers,
  parseBybitBatchTickers,
  parseGateBatchTickers,
  VenueBackoff,
} from './exchanges.ts'
import { filterOutlierPrices, PaperEngine } from './paper.ts'
import { BUILTIN_RECORDING, MarketRecorder, runReplayBacktest } from './replay.ts'
import { MarketPipeline } from './scanner.ts'
import { computeSpread, crossingSpreads, estimateSlippage, THIN_BOOK_SLIPPAGE } from './spread.ts'
import { LocalStorageStore, validateRecordingId } from './storage.ts'
import { normalizeSymbol, parseSymbol, toExchangeSymbol } from './symbols.ts'
import type { ExchangeConnector, OrderBook, ReplayRecording, Tick } from './types.ts'
import { getVenueLabels, VENUE_REGISTRY } from './venues.ts'
import {
  buildWsSubscriptionPayload,
  diffSubscriptions,
  parseBybitWsMessage,
  parseGateWsMessage,
  parseKrakenWsMessage,
} from './ws-feeds.ts'

test('symbol normalization and exchange mapping', () => {
  assert.equal(normalizeSymbol('doge-usdt'), 'DOGE/USDT')
  assert.equal(normalizeSymbol('BTC_USDT'), 'BTC/USDT')
  assert.equal(normalizeSymbol('PEARLUSDT'), 'PEARL/USDT')
  assert.deepEqual(parseSymbol('ETH/USDT'), { base: 'ETH', quote: 'USDT', canonical: 'ETH/USDT' })

  assert.equal(toExchangeSymbol('BTC/USDT', 'kraken'), 'BTC/USDT')
  assert.equal(toExchangeSymbol('BTC/USDT', 'gate'), 'BTC_USDT')
  assert.equal(toExchangeSymbol('BTC/USDT', 'safetrade'), 'btcusdt')
  assert.equal(toExchangeSymbol('BTC/USDT', 'lbank'), 'btc_usdt')
  assert.equal(toExchangeSymbol('BTC/USDT', 'bigone'), 'BTC-USDT')
  assert.equal(toExchangeSymbol('BTC/USDT', 'bybit'), 'BTCUSDT')

  assert.throws(() => normalizeSymbol('BTC/../USDT'))
  assert.throws(() => normalizeSymbol(''))
})

test('spread calculation accounts for round-trip fees and slippage', () => {
  const buyBook: OrderBook = {
    exchange: 'gate',
    symbol: 'BTC/USDT',
    bids: [{ price: 99.9, size: 100 }],
    asks: [{ price: 100.0, size: 100 }],
  }
  const sellBook: OrderBook = {
    exchange: 'kraken',
    symbol: 'BTC/USDT',
    bids: [{ price: 101.5, size: 100 }],
    asks: [{ price: 101.6, size: 100 }],
  }
  const res = computeSpread({
    symbol: 'BTC/USDT',
    buyBook,
    sellBook,
    buyFee: { maker: 0.002, taker: 0.002 },
    sellFee: { maker: 0.0016, taker: 0.0026 },
    notional: 500,
    depth: 5,
    roundTrip: true,
  })
  assert.ok(Math.abs(res.gross_spread - 0.015) < 1e-9)
  assert.ok(Math.abs(res.total_fees - 0.0092) < 1e-9)
  assert.equal(res.slippage, 0)
  assert.ok(Math.abs(res.net_bps - 58) < 1e-6)

  const thinBook: OrderBook = {
    exchange: 'safetrade',
    symbol: 'BTC/USDT',
    bids: [{ price: 100, size: 0.1 }],
    asks: [{ price: 100, size: 0.1 }],
  }
  assert.equal(estimateSlippage(thinBook, 'buy', 1000, 5), THIN_BOOK_SLIPPAGE)

  const all = crossingSpreads(
    'BTC/USDT',
    { gate: buyBook, kraken: sellBook },
    { gate: { maker: 0.002, taker: 0.002 }, kraken: { maker: 0.0016, taker: 0.0026 } },
  )
  assert.equal(all.length, 2)
})

test('outlier price filter rejects 20,000x garbage quotes', () => {
  const price = filterOutlierPrices([2.79e-6, 0.0558, 0.0559, 0.056])
  assert.ok(price > 0.05 && price < 0.06)
})

test('network route intersection picks cheapest shared chain and respects wd/dep flags', () => {
  const settings = createDefaultSettings()
  const paper = new PaperEngine(settings)

  const gateToBybit = paper.findTransferRoute('USDT', 'gate', 'bybit')
  assert.ok(gateToBybit)
  assert.equal(gateToBybit.network, 'aptos')
  assert.equal(gateToBybit.fee, 0.04)

  const gateToKraken = paper.findTransferRoute('USDT', 'gate', 'kraken')
  assert.ok(gateToKraken)
  assert.equal(gateToKraken.fee, 0.05)

  const bigoneToSafe = paper.findTransferRoute('USDT', 'bigone', 'safetrade')
  assert.ok(bigoneToSafe)
  assert.equal(bigoneToSafe.network, 'trc20')
  assert.equal(bigoneToSafe.fee, 3)

  assert.equal(paper.findTransferRoute('PEARL', 'gate', 'bybit'), null)
})

test('paper execution, transfer fees, stop-loss halt, and unique transfer ids', async () => {
  const settings = createDefaultSettings()
  settings.net_bps_threshold = 10
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.registerSymbol('BTC/USDT', 50000, ['gate', 'kraken'])
  paper.seedSymbolBase('BTC/USDT')

  assert.equal(paper.transfer('USDT', 'gate', 'kraken', 100), true)
  assert.equal(paper.transfer('USDT', 'gate', 'kraken', 100), true)
  assert.equal(paper.transfers.length, 2)
  assert.notEqual(paper.transfers[0].id, paper.transfers[1].id)
  assert.ok(Math.abs(paper.getBalance('gate', 'USDT') - (1000 - 200.1)) < 1e-6)
  assert.ok(Math.abs(paper.getBalance('kraken', 'USDT') - 1200) < 1e-6)
  assert.ok(Math.abs(paper.rebalanceCostTotal() - 0.1) < 1e-6)

  const buyTick: Tick = {
    exchange: 'gate',
    symbol: 'BTC/USDT',
    bid: 49990,
    ask: 50000,
    last: 50000,
    tsMs: Date.now(),
  }
  const sellTick: Tick = {
    exchange: 'kraken',
    symbol: 'BTC/USDT',
    bid: 51000,
    ask: 51010,
    last: 51000,
    tsMs: Date.now(),
  }
  const spread = computeSpread({
    symbol: 'BTC/USDT',
    buyBook: { exchange: 'gate', symbol: 'BTC/USDT', bids: [{ price: 49990, size: 10 }], asks: [{ price: 50000, size: 10 }] },
    sellBook: { exchange: 'kraken', symbol: 'BTC/USDT', bids: [{ price: 51000, size: 10 }], asks: [{ price: 51010, size: 10 }] },
    buyFee: { maker: 0.002, taker: 0.002 },
    sellFee: { maker: 0.0016, taker: 0.0026 },
    notional: 370,
    depth: 5,
    roundTrip: true,
  })
  const trade = await paper.execute(spread, buyTick, sellTick)
  assert.ok(trade)
  assert.ok(trade.pnl > 0)
  assert.equal(paper.trades.length, 1)

  paper.reset()
  paper.seed(['gate', 'kraken'])
  paper.stopPnlLoss = 0.01
  assert.equal(paper.transfer('USDT', 'gate', 'kraken', 100), true)
  assert.ok(paper.stopReason()?.includes('stop-loss'))
  assert.equal(paper.rebalanceAll(), 0)
})

test('PaperEngine mutex serializes concurrent executions (no double-spend or cooldown bypass)', async () => {
  const settings = createDefaultSettings()
  settings.net_bps_threshold = 10
  settings.opportunity_cooldown = 10
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.registerSymbol('BTC/USDT', 50000, ['gate', 'kraken'])
  paper.seedSymbolBase('BTC/USDT')

  // Simulate async orderbook delay so concurrent execute() calls would race without mutex
  const slowConnector = (name: string, ask: number, bid: number): ExchangeConnector => ({
    name,
    getTicker: async () => ({ exchange: name, symbol: 'BTC/USDT', bid, ask, last: ask, tsMs: Date.now() }),
    getOrderbook: async () => {
      await new Promise((r) => setTimeout(r, 30))
      return {
        exchange: name,
        symbol: 'BTC/USDT',
        bids: [{ price: bid, size: 10 }],
        asks: [{ price: ask, size: 10 }],
      }
    },
  })
  paper.attachConnectors({
    gate: slowConnector('gate', 50000, 49990),
    kraken: slowConnector('kraken', 51010, 51000),
  })

  const buyTick: Tick = { exchange: 'gate', symbol: 'BTC/USDT', bid: 49990, ask: 50000, last: 50000, tsMs: Date.now() }
  const sellTick: Tick = { exchange: 'kraken', symbol: 'BTC/USDT', bid: 51000, ask: 51010, last: 51000, tsMs: Date.now() }
  const spread = computeSpread({
    symbol: 'BTC/USDT',
    buyBook: { exchange: 'gate', symbol: 'BTC/USDT', bids: [{ price: 49990, size: 10 }], asks: [{ price: 50000, size: 10 }] },
    sellBook: { exchange: 'kraken', symbol: 'BTC/USDT', bids: [{ price: 51000, size: 10 }], asks: [{ price: 51010, size: 10 }] },
    buyFee: { maker: 0.002, taker: 0.002 },
    sellFee: { maker: 0.0016, taker: 0.0026 },
    notional: 370,
    depth: 5,
    roundTrip: true,
  })

  const [t1, t2] = await Promise.all([
    paper.execute({ ...spread }, buyTick, sellTick),
    paper.execute({ ...spread }, buyTick, sellTick),
  ])

  const filled = [t1, t2].filter(Boolean)
  assert.equal(filled.length, 1, 'only one concurrent execution should pass cooldown and spend balance')
  assert.equal(paper.trades.length, 1)
})

test('depth sizing respects round_trip_spread and rejects slippage below threshold', async () => {
  const settings = createDefaultSettings()
  settings.net_bps_threshold = 40
  settings.round_trip_spread = true
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.registerSymbol('BTC/USDT', 100, ['gate', 'kraken'])
  paper.seedSymbolBase('BTC/USDT')

  // Top-of-book looks profitable (+150 bps gross), but depth level 2 has heavy slippage
  const buyBook: OrderBook = {
    exchange: 'gate',
    symbol: 'BTC/USDT',
    bids: [{ price: 99.9, size: 10 }],
    asks: [
      { price: 100.0, size: 0.1 }, // only $10 at 100
      { price: 101.2, size: 10 },  // rest at 101.2 -> realized gross < round-trip fees!
    ],
  }
  const sellBook: OrderBook = {
    exchange: 'kraken',
    symbol: 'BTC/USDT',
    bids: [{ price: 101.5, size: 10 }],
    asks: [{ price: 101.6, size: 10 }],
  }
  const spread = computeSpread({
    symbol: 'BTC/USDT',
    buyBook: { exchange: 'gate', symbol: 'BTC/USDT', bids: [{ price: 99.9, size: 10 }], asks: [{ price: 100, size: 10 }] },
    sellBook,
    buyFee: { maker: 0.002, taker: 0.002 },
    sellFee: { maker: 0.0016, taker: 0.0026 },
    notional: 370,
    depth: 5,
    roundTrip: true,
  })
  const trade = await paper.execute(
    spread,
    { exchange: 'gate', symbol: 'BTC/USDT', bid: 99.9, ask: 100, last: 100, tsMs: Date.now() },
    { exchange: 'kraken', symbol: 'BTC/USDT', bid: 101.5, ask: 101.6, last: 101.5, tsMs: Date.now() },
    { buyBook, sellBook },
  )
  assert.equal(trade, null, 'must reject fill when realized depth-weighted spread falls below threshold')
})

test('rebalanceAsset falls back to second donor when cheapest donor cannot meet route.min', () => {
  const settings = createDefaultSettings()
  settings.paper_rebalance_buffer_trades = 1
  settings.paper_rebalance_target_trades = 3
  settings.paper_trade_notional = 100
  settings.paper_notional_pct = null
  const paper = new PaperEngine(settings)
  paper.seed(['kraken', 'lbank', 'bybit'])

  // bybit is depleted (0 USDT, needs 300 to reach target 3*100)
  paper.setBalance('bybit', 'USDT', 0)
  // kraken->bybit cheapest route is ton (fee 0.1, min 2.5); surplus 1.0 > 0.1 but sendable 0.9 < min 2.5!
  paper.setBalance('kraken', 'USDT', 101)
  // lbank->bybit cheapest route is fee 0.2 (more expensive than kraken, so it is donors[1]) with plenty of surplus
  paper.setBalance('lbank', 'USDT', 500)

  const moved = paper.rebalanceAll()
  assert.equal(moved, 1)
  assert.equal(paper.transfers[0].from_exchange, 'lbank')
  assert.equal(paper.transfers[0].to_exchange, 'bybit')
})

test('rebalanceFlags skips assets with unknown USDT price and routeFeeCeilingBlock uses per-symbol net avg PnL', () => {
  const settings = createDefaultSettings()
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  // Set an unpriced asset with balance 0.5 (without refPrice, raw coin count must NOT trigger USDT floor)
  paper.setBalance('gate', 'MYSTERY', 0.5)
  const flags = paper.rebalanceFlags()
  assert.equal(flags.gate?.includes('MYSTERY') ?? false, false)

  // Fee ceiling: losing average PnL on BTC/USDT blocks BTC/USDT, not ETH/USDT
  paper.trades.push({
    symbol: 'BTC/USDT',
    base: 'BTC',
    quote: 'USDT',
    buy_exchange: 'gate',
    sell_exchange: 'kraken',
    amount: 0.01,
    buy_price: 50000,
    sell_price: 49900,
    pnl: -2,
    fees: 1,
    net_bps: -20,
    round_trip_cost: 0.009,
    ts: new Date().toISOString(),
  })
  assert.ok(paper.routeFeeCeilingBlock('BTC/USDT', 'gate', 'kraken')?.includes('<= 0'))
  assert.equal(paper.routeFeeCeilingBlock('ETH/USDT', 'gate', 'kraken'), null)
})

test('MarketPipeline.recordTick does not resurrect removed symbols and prunes caches', async () => {
  const settings = createDefaultSettings()
  const paper = new PaperEngine(settings)
  const pipeline = new MarketPipeline(settings, {}, paper)

  assert.equal(await pipeline.removeSymbol('SOL/USDT'), true)
  pipeline.recordTick({
    exchange: 'gate',
    symbol: 'SOL/USDT',
    bid: 100,
    ask: 101,
    last: 100.5,
    tsMs: Date.now(),
  })
  assert.equal(pipeline.pool.has('SOL/USDT'), false)
})

test('parseFiniteNum rejects empty strings, booleans, arrays, NaN, and out-of-range values', () => {
  assert.equal(parseFiniteNum('42.5', 'x', { min: 0, max: 100 }), 42.5)
  assert.equal(parseFiniteNum(10, 'x', { gt: 0 }), 10)
  for (const bad of ['', '   ', false, true, [], {}, null, undefined, NaN, Infinity, -Infinity]) {
    assert.throws(() => parseFiniteNum(bad, 'x'))
  }
  assert.throws(() => parseFiniteNum(0, 'x', { gt: 0 }))
  assert.throws(() => parseFiniteNum(5000, 'poll_interval', { min: 0.5, max: 3600 }))
})

test('API security, strict input validation, prototype-pollution guard, and JSON errors', async () => {
  const { app, paper } = createApiApp({ apiToken: 'secret-test-token' })
  paper.seed(['gate', 'kraken'])

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const { port } = server.address() as AddressInfo
  const base = `http://127.0.0.1:${port}`
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer secret-test-token',
  }

  try {
    // GET /api/state works without token
    const stateRes = await fetch(`${base}/api/state`)
    assert.equal(stateRes.status, 200)

    // Missing Bearer token blocked when apiToken configured
    const unauthRes = await fetch(`${base}/api/paper/pause`, { method: 'POST' })
    assert.equal(unauthRes.status, 401)

    // Cross-origin mutating request blocked
    const corsRes = await fetch(`${base}/api/paper/pause`, {
      method: 'POST',
      headers: { ...authHeaders, Origin: 'https://evil.example' },
    })
    assert.equal(corsRes.status, 403)

    // Malformed JSON returns JSON 400 (never HTML stack trace)
    const badJsonRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: authHeaders,
      body: '{"threshold_bps":',
    })
    assert.equal(badJsonRes.status, 400)
    const badJsonBody = (await badJsonRes.json()) as { detail: string }
    assert.match(badJsonBody.detail, /malformed JSON/i)

    // trading-toggle with non-string key returns 400 (never 500)
    const badToggleRes = await fetch(`${base}/api/paper/trading-toggle`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ kind: 'symbol', key: 12345, enabled: false }),
    })
    assert.equal(badToggleRes.status, 400)

    // Prototype pollution / unknown exchange in maker_fees rejected
    const badFeeRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ maker_fees: { unknown_ex: 0.001 } }),
    })
    assert.equal(badFeeRes.status, 400)

    // Empty string for numeric field rejected cleanly
    const emptyNumRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ threshold_bps: '' }),
    })
    assert.equal(emptyNumRes.status, 400)

    // Preset name with slash rejected, unsupported preset key rejected
    const badPresetNameRes = await fetch(`${base}/api/settings/presets`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'bad/name', settings: { threshold_bps: '25' } }),
    })
    assert.equal(badPresetNameRes.status, 400)

    const badPresetKeyRes = await fetch(`${base}/api/settings/presets`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'ok-name', settings: { injected_key: '1' } }),
    })
    assert.equal(badPresetKeyRes.status, 400)

    // Valid PATCH /api/settings returns extended fields
    const okPatchRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ threshold_bps: 25, stop_pnl_loss: 50 }),
    })
    assert.equal(okPatchRes.status, 200)
    const okPatch = (await okPatchRes.json()) as Record<string, unknown>
    assert.equal(okPatch.threshold_bps, '25')
    assert.equal(okPatch.stop_pnl_loss, '50')
    assert.ok(okPatch.maker_fees)
    assert.ok(okPatch.taker_fees)
    assert.ok(okPatch.effective_threshold_bps)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('transient timeout errors trigger VenueBackoff and are handled silently by MarketPipeline', async () => {
  const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  assert.equal(isTransientNetworkError(timeoutErr), true)
  assert.equal(isTransientNetworkError(new TypeError('fetch failed')), true)
  assert.equal(isTransientNetworkError(new Error('invalid JSON schema')), false)

  const backoff = new VenueBackoff()
  const t0 = 1_000_000
  assert.equal(backoff.isBlocked(t0), false)
  // First isolated failure does not block
  backoff.recordTransientFailure(t0)
  assert.equal(backoff.isBlocked(t0 + 1), false)
  // Second failure triggers 10s cooldown
  backoff.recordTransientFailure(t0)
  assert.equal(backoff.isBlocked(t0 + 5_000), true)
  assert.equal(backoff.isBlocked(t0 + 10_001), false)
  // Success clears backoff state
  backoff.recordSuccess()
  assert.equal(backoff.isBlocked(t0 + 1), false)

  // MarketPipeline must not emit console.warn on upstream timeout errors
  const settings = createDefaultSettings()
  settings.symbols = ['BTC/USDT']
  const paper = new PaperEngine(settings)
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  }
  try {
    const flakyConnector: ExchangeConnector = {
      name: 'lbank',
      getTicker: async () => {
        throw timeoutErr
      },
      getOrderbook: async () => {
        throw timeoutErr
      },
    }
    const pipeline = new MarketPipeline(settings, { lbank: flakyConnector }, paper)
    await pipeline.pollOnce()
    assert.equal(warnings.length, 0)
  } finally {
    console.warn = origWarn
  }
})

test('cumulative gross PnL remains accurate past MAX_TRADES=200 and avoids false stop-loss', async () => {
  const settings = createDefaultSettings()
  settings.net_bps_threshold = 10
  settings.opportunity_cooldown = 0
  settings.paper_auto_rebalance = false
  settings.paper_notional_pct = null
  settings.paper_trade_notional = 100
  settings.paper_starting_quote = 100_000
  settings.paper_base_seed_quote = 100_000
  settings.paper_stop_pnl_loss = 5
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.registerSymbol('BTC/USDT', 100, ['gate', 'kraken'])
  paper.seedSymbolBase('BTC/USDT')

  const buyTick: Tick = { exchange: 'gate', symbol: 'BTC/USDT', bid: 99.9, ask: 100, last: 100, tsMs: Date.now() }
  const sellTick: Tick = { exchange: 'kraken', symbol: 'BTC/USDT', bid: 102, ask: 102.1, last: 102, tsMs: Date.now() }
  const buyBook: OrderBook = { exchange: 'gate', symbol: 'BTC/USDT', bids: [{ price: 99.9, size: 100 }], asks: [{ price: 100, size: 100 }] }
  const sellBook: OrderBook = { exchange: 'kraken', symbol: 'BTC/USDT', bids: [{ price: 102, size: 100 }], asks: [{ price: 102.1, size: 100 }] }
  const spread = computeSpread({
    symbol: 'BTC/USDT',
    buyBook,
    sellBook,
    buyFee: { maker: 0.002, taker: 0.002 },
    sellFee: { maker: 0.0016, taker: 0.0026 },
    notional: 100,
    depth: 5,
    roundTrip: true,
  })

  let expectedSum = 0
  for (let i = 0; i < 215; i++) {
    const t = await paper.execute({ ...spread }, buyTick, sellTick, { buyBook, sellBook })
    assert.ok(t, `trade ${i} should execute`)
    expectedSum += t.pnl
  }
  assert.equal(paper.trades.length, 200, 'UI trade history stays capped at 200')
  assert.ok(
    Math.abs(paper.totalPnl() - expectedSum) < 1e-4,
    `cumulative totalPnl (${paper.totalPnl()}) must equal full 215-trade sum (${expectedSum})`,
  )
  assert.equal(paper.stopReason(), null)
})

test('PaperEngine aborts execution when attached connector fails to fetch orderbook (no blind top-of-book fill)', async () => {
  const settings = createDefaultSettings()
  settings.net_bps_threshold = 10
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.registerSymbol('BTC/USDT', 100, ['gate', 'kraken'])
  paper.seedSymbolBase('BTC/USDT')

  const okConn = (name: string, ask: number, bid: number): ExchangeConnector => ({
    name,
    getTicker: async () => ({ exchange: name, symbol: 'BTC/USDT', bid, ask, last: ask, tsMs: Date.now() }),
    getOrderbook: async () => ({ exchange: name, symbol: 'BTC/USDT', bids: [{ price: bid, size: 100 }], asks: [{ price: ask, size: 100 }] }),
  })
  const failingConn: ExchangeConnector = {
    name: 'kraken',
    getTicker: async () => ({ exchange: 'kraken', symbol: 'BTC/USDT', bid: 102, ask: 102.1, last: 102, tsMs: Date.now() }),
    getOrderbook: async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    },
  }
  paper.attachConnectors({ gate: okConn('gate', 100, 99.9), kraken: failingConn })

  const buyTick: Tick = { exchange: 'gate', symbol: 'BTC/USDT', bid: 99.9, ask: 100, last: 100, tsMs: Date.now() }
  const sellTick: Tick = { exchange: 'kraken', symbol: 'BTC/USDT', bid: 102, ask: 102.1, last: 102, tsMs: Date.now() }
  const spread = computeSpread({
    symbol: 'BTC/USDT',
    buyBook: { exchange: 'gate', symbol: 'BTC/USDT', bids: [{ price: 99.9, size: 10 }], asks: [{ price: 100, size: 10 }] },
    sellBook: { exchange: 'kraken', symbol: 'BTC/USDT', bids: [{ price: 102, size: 10 }], asks: [{ price: 102.1, size: 10 }] },
    buyFee: { maker: 0.002, taker: 0.002 },
    sellFee: { maker: 0.0016, taker: 0.0026 },
    notional: 370,
    depth: 5,
    roundTrip: true,
  })

  const filled = await paper.execute(spread, buyTick, sellTick)
  assert.equal(filled, null, 'must abort fill when live orderbook fetch fails')
  assert.equal(paper.trades.length, 0)
})

test('PaperEngine fetches orderbooks outside AsyncMutex so concurrent transfers are never stalled by slow I/O', async () => {
  const settings = createDefaultSettings()
  settings.net_bps_threshold = 10
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.registerSymbol('BTC/USDT', 100, ['gate', 'kraken'])
  paper.seedSymbolBase('BTC/USDT')

  let releaseBook!: () => void
  const bookGate = new Promise<void>((resolve) => {
    releaseBook = resolve
  })

  const slowConn = (name: string, ask: number, bid: number): ExchangeConnector => ({
    name,
    getTicker: async () => ({ exchange: name, symbol: 'BTC/USDT', bid, ask, last: ask, tsMs: Date.now() }),
    getOrderbook: async () => {
      await bookGate
      return { exchange: name, symbol: 'BTC/USDT', bids: [{ price: bid, size: 100 }], asks: [{ price: ask, size: 100 }] }
    },
  })
  paper.attachConnectors({
    gate: slowConn('gate', 100, 99.9),
    kraken: slowConn('kraken', 102.1, 102),
  })

  const buyTick: Tick = { exchange: 'gate', symbol: 'BTC/USDT', bid: 99.9, ask: 100, last: 100, tsMs: Date.now() }
  const sellTick: Tick = { exchange: 'kraken', symbol: 'BTC/USDT', bid: 102, ask: 102.1, last: 102, tsMs: Date.now() }
  const spread = computeSpread({
    symbol: 'BTC/USDT',
    buyBook: { exchange: 'gate', symbol: 'BTC/USDT', bids: [{ price: 99.9, size: 100 }], asks: [{ price: 100, size: 100 }] },
    sellBook: { exchange: 'kraken', symbol: 'BTC/USDT', bids: [{ price: 102, size: 100 }], asks: [{ price: 102.1, size: 100 }] },
    buyFee: { maker: 0.002, taker: 0.002 },
    sellFee: { maker: 0.0016, taker: 0.0026 },
    notional: 370,
    depth: 5,
    roundTrip: true,
  })

  const execPromise = paper.execute(spread, buyTick, sellTick)
  // Transfer must complete immediately while getOrderbook() is still awaiting bookGate
  const transferOk = await paper.transferLocked('USDT', 'gate', 'kraken', 10)
  assert.equal(transferOk, true)

  releaseBook()
  const trade = await execPromise
  assert.ok(trade)
})

test('batch ticker parsers and Kraken legacy key fallback handle exchange payload formats', () => {
  const krakenResult = {
    XXBTZUSD: { a: ['60010'], b: ['60000'] },
    XDGUSDT: { a: ['0.151'], b: ['0.150'] },
  }
  assert.deepEqual(findKrakenEntry(krakenResult, 'BTC/USD'), { a: ['60010'], b: ['60000'] })
  assert.deepEqual(findKrakenEntry(krakenResult, 'DOGE/USDT'), { a: ['0.151'], b: ['0.150'] })

  const gate = parseGateBatchTickers(
    [
      { currency_pair: 'BTC_USDT', highest_bid: '60000', lowest_ask: '60005', last: '60002' },
      { currency_pair: 'OTHER_USDT', highest_bid: '1', lowest_ask: '2', last: '1.5' },
    ],
    ['BTC/USDT', 'SOL/USDT'],
    1234,
  )
  assert.equal(gate.ticks.length, 1)
  assert.equal(gate.ticks[0].symbol, 'BTC/USDT')
  assert.equal(gate.foundPairs.has('BTC_USDT'), true)

  const bigone = parseBigOneBatchTickers(
    {
      code: 0,
      data: [{ asset_pair_name: 'ETH-USDT', bid: { price: '3000' }, ask: { price: '3001' }, close: '3000.5' }],
    },
    ['ETH/USDT'],
    1234,
  )
  assert.equal(bigone.ticks.length, 1)
  assert.equal(bigone.ticks[0].exchange, 'bigone')

  const bybit = parseBybitBatchTickers(
    {
      retCode: 0,
      result: { list: [{ symbol: 'SOLUSDT', bid1Price: '150', ask1Price: '150.2', lastPrice: '150.1' }] },
    },
    ['SOL/USDT'],
    1234,
  )
  assert.equal(bybit.ticks.length, 1)
  assert.equal(bybit.ticks[0].symbol, 'SOL/USDT')
})

test('seedAll clears stale opportunities, deduplicates repeated routes, and API validates DELETE preset + emits security headers', async () => {
  const settings = createDefaultSettings()
  settings.symbols = ['BTC/USDT']
  settings.net_bps_threshold = 10
  settings.opportunity_cooldown = 10
  const paper = new PaperEngine(settings)
  paper.enabled = false

  const makeConn = (name: string, bid: number, ask: number): ExchangeConnector => ({
    name,
    getTicker: async () => ({ exchange: name, symbol: 'BTC/USDT', bid, ask, last: bid, tsMs: Date.now() }),
    getOrderbook: async () => ({
      exchange: name,
      symbol: 'BTC/USDT',
      bids: [{ price: bid, size: 100 }],
      asks: [{ price: ask, size: 100 }],
    }),
  })
  const pipeline = new MarketPipeline(
    settings,
    { gate: makeConn('gate', 99.9, 100), kraken: makeConn('kraken', 102, 102.1) },
    paper,
  )

  await pipeline.seedAll()
  assert.equal(pipeline.opportunities.length, 1, 'initial scan logs the opportunity once')
  await pipeline.scanPool()
  assert.equal(pipeline.opportunities.length, 1, 'duplicate persistent spread within cooldown is deduplicated')

  // Resetting clears stale opportunities before re-scanning (disable symbol so new scan stays empty)
  paper.setSymbolEnabled('BTC/USDT', false)
  await pipeline.seedAll()
  assert.equal(pipeline.opportunities.length, 0)

  // Verify security headers & DELETE preset name validation
  const { app } = createApiApp()
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const { port } = server.address() as AddressInfo
  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(healthRes.headers.get('referrer-policy'), 'no-referrer')

    const badDel = await fetch(`http://127.0.0.1:${port}/api/settings/presets/${encodeURIComponent('bad..name')}`, {
      method: 'DELETE',
    })
    assert.equal(badDel.status, 400)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('PaperEngine analytics computes win rate, avg bps, volume, max drawdown, and per-pair/route stats', async () => {
  const settings = createDefaultSettings()
  settings.net_bps_threshold = 10
  settings.opportunity_cooldown = 0
  settings.paper_auto_rebalance = false
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.registerSymbol('BTC/USDT', 100, ['gate', 'kraken'])
  paper.seedSymbolBase('BTC/USDT')

  const buyTick: Tick = { exchange: 'gate', symbol: 'BTC/USDT', bid: 99.9, ask: 100, last: 100, tsMs: Date.now() }
  const sellTick: Tick = { exchange: 'kraken', symbol: 'BTC/USDT', bid: 102, ask: 102.1, last: 102, tsMs: Date.now() }
  const spread = computeSpread({
    symbol: 'BTC/USDT',
    buyBook: { exchange: 'gate', symbol: 'BTC/USDT', bids: [{ price: 99.9, size: 100 }], asks: [{ price: 100, size: 100 }] },
    sellBook: { exchange: 'kraken', symbol: 'BTC/USDT', bids: [{ price: 102, size: 100 }], asks: [{ price: 102.1, size: 100 }] },
    buyFee: { maker: 0.002, taker: 0.002 },
    sellFee: { maker: 0.0016, taker: 0.0026 },
    notional: 370,
    depth: 5,
    roundTrip: true,
  })

  const trade = await paper.execute(spread, buyTick, sellTick)
  assert.ok(trade)
  // Trigger a withdrawal fee to create measurable drawdown from peak net PnL
  assert.equal(paper.transfer('USDT', 'kraken', 'gate', 100), true)

  const a = paper.analytics()
  assert.equal(a.trade_count, 1)
  assert.equal(a.win_count, 1)
  assert.equal(a.win_rate, 100)
  assert.ok(a.avg_net_bps > 50)
  assert.ok(a.total_volume_quote >= 360)
  assert.ok(a.max_drawdown > 0, 'transfer fee after peak creates positive drawdown')
  assert.ok(a.equity_curve.length >= 3)
  assert.equal(a.by_symbol[0]?.symbol, 'BTC/USDT')
  assert.equal(a.by_route[0]?.route, 'gate->kraken')
})

test('on-chain transfer delays lock funds in_flight, prevent double-refill, and settle after ETA', () => {
  const settings = createDefaultSettings()
  settings.transfer_delay_enabled = true
  settings.transfer_delay_scale = 1
  settings.paper_rebalance_buffer_trades = 1
  settings.paper_rebalance_target_trades = 3
  settings.paper_trade_notional = 100
  settings.paper_notional_pct = null
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.setBalance('kraken', 'USDT', 50) // depleted (< floor 100)
  paper.setBalance('gate', 'USDT', 800)  // surplus

  const t0 = 1_700_000_000_000
  const moved1 = paper.rebalanceAll(t0)
  assert.equal(moved1, 1)
  assert.equal(paper.transfers[0].status, 'in_flight')
  assert.equal(paper.getBalance('kraken', 'USDT'), 50, 'destination not credited before ETA')
  assert.ok((paper.inFlightBalances(t0).kraken?.USDT ?? 0) > 200)

  // Calling rebalanceAll again before ETA must NOT double-refill kraken
  const moved2 = paper.rebalanceAll(t0 + 5_000)
  assert.equal(moved2, 0)
  assert.equal(paper.pendingTransfers.length, 1)

  // After confirmation ETA passes, funds settle into kraken balance
  const confirmSec = paper.transfers[0].confirm_sec ?? 30
  const settled = paper.settleDueTransfers(t0 + (confirmSec + 1) * 1000)
  assert.equal(settled, 1)
  assert.equal(paper.transfers[0].status, 'settled')
  assert.ok(paper.getBalance('kraken', 'USDT') >= 299)
  assert.equal(paper.pendingTransfers.length, 0)
})

test('withdrawal fees paid before asset price is known are automatically revalued in USDT once price arrives', () => {
  const settings = createDefaultSettings()
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.setBalance('gate', 'SOL', 10)
  paper.setBalance('kraken', 'SOL', 10)

  // Transfer SOL before SOL/USDT refPrice is registered (fee = 0.01 SOL)
  assert.equal(paper.transfer('SOL', 'gate', 'kraken', 2), true)
  assert.equal(paper.rebalanceCostTotal(), 0, 'initially unpriced while SOL price is unknown')

  // Once SOL/USDT is registered at 200 USDT, 0.01 SOL fee must revalue to 2.00 USDT
  paper.registerSymbol('SOL/USDT', 200, ['gate', 'kraken'])
  assert.ok(Math.abs(paper.rebalanceCostTotal() - 2.0) < 1e-6)
})

test('execution latency re-check tracks missed fills when orderbook shifts during delay', async () => {
  const settings = createDefaultSettings()
  settings.net_bps_threshold = 30
  settings.execution_latency_ms = 15
  settings.simulate_latency_recheck = true
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken'])
  paper.registerSymbol('BTC/USDT', 100, ['gate', 'kraken'])
  paper.seedSymbolBase('BTC/USDT')

  // Orderbooks returned after latency sleep have collapsed spread (ask=100, bid=100.05)
  const collapsedConn = (name: string, ask: number, bid: number): ExchangeConnector => ({
    name,
    getTicker: async () => ({ exchange: name, symbol: 'BTC/USDT', bid, ask, last: ask, tsMs: Date.now() }),
    getOrderbook: async () => ({
      exchange: name,
      symbol: 'BTC/USDT',
      bids: [{ price: bid, size: 100 }],
      asks: [{ price: ask, size: 100 }],
    }),
  })
  paper.attachConnectors({
    gate: collapsedConn('gate', 100, 99.95),
    kraken: collapsedConn('kraken', 100.1, 100.05),
  })

  const spread = computeSpread({
    symbol: 'BTC/USDT',
    buyBook: { exchange: 'gate', symbol: 'BTC/USDT', bids: [{ price: 99.9, size: 100 }], asks: [{ price: 100, size: 100 }] },
    sellBook: { exchange: 'kraken', symbol: 'BTC/USDT', bids: [{ price: 102, size: 100 }], asks: [{ price: 102.1, size: 100 }] },
    buyFee: { maker: 0.002, taker: 0.002 },
    sellFee: { maker: 0.0016, taker: 0.0026 },
    notional: 370,
    depth: 5,
    roundTrip: true,
  })
  const trade = await paper.execute(
    spread,
    { exchange: 'gate', symbol: 'BTC/USDT', bid: 99.9, ask: 100, last: 100, tsMs: Date.now() },
    { exchange: 'kraken', symbol: 'BTC/USDT', bid: 102, ask: 102.1, last: 102, tsMs: Date.now() },
  )
  assert.equal(trade, null)
  assert.equal(paper.analytics().latency_missed_fills, 1)
})

test('WebSocket ticker message parsers decode Kraken v2, Gate v4, and Bybit v5 payloads', () => {
  const krakenTicks = parseKrakenWsMessage(
    {
      channel: 'ticker',
      type: 'update',
      data: [{ symbol: 'BTC/USDT', bid: 84000, ask: 84005, last: 84002 }],
    },
    new Set(['BTC/USDT']),
    12345,
  )
  assert.equal(krakenTicks.length, 1)
  assert.equal(krakenTicks[0].exchange, 'kraken')
  assert.equal(krakenTicks[0].bid, 84000)

  const gateTicks = parseGateWsMessage(
    {
      channel: 'spot.tickers',
      event: 'update',
      result: { currency_pair: 'ETH_USDT', highest_bid: '3100.5', lowest_ask: '3101.0', last: '3100.8' },
    },
    new Map([['ETH_USDT', 'ETH/USDT']]),
    12345,
  )
  assert.equal(gateTicks.length, 1)
  assert.equal(gateTicks[0].symbol, 'ETH/USDT')

  const bybitTicks = parseBybitWsMessage(
    {
      topic: 'tickers.SOLUSDT',
      data: { symbol: 'SOLUSDT', bid1Price: '185.1', ask1Price: '185.2', lastPrice: '185.15' },
    },
    new Map([['SOLUSDT', 'SOL/USDT']]),
    12345,
  )
  assert.equal(bybitTicks.length, 1)
  assert.equal(bybitTicks[0].exchange, 'bybit')
})

test('LocalStorageStore persists and restores state atomically and blocks recording path traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercannon-test-'))
  try {
    assert.throws(() => validateRecordingId('../etc/passwd'))
    assert.throws(() => validateRecordingId('bad/id'))
    assert.equal(validateRecordingId('valid_rec-01'), 'valid_rec-01')

    const app1 = createApiApp({ persistDir: tmpDir })
    app1.paper.seed(['gate', 'kraken'])
    assert.equal(app1.paper.transfer('USDT', 'gate', 'kraken', 120), true)
    app1.flushPersist()

    // Recreate app pointing at same persistDir -> must restore balances & transfer history
    const app2 = createApiApp({ persistDir: tmpDir })
    assert.equal(app2.restoredState, true)
    assert.equal(app2.paper.transfers.length, 1)
    assert.ok(Math.abs(app2.paper.getBalance('kraken', 'USDT') - 1120) < 1e-6)

    const store = new LocalStorageStore(tmpDir)
    assert.throws(() => store.loadRecording('../state'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('runReplayBacktest deterministically simulates BUILTIN_RECORDING and reflects parameter changes', async () => {
  const settings = createDefaultSettings()
  const runA = await runReplayBacktest(BUILTIN_RECORDING, settings, {
    threshold_bps: 15,
    auto_rebalance: true,
    transfer_delay_enabled: false,
  })
  const runB = await runReplayBacktest(BUILTIN_RECORDING, settings, {
    threshold_bps: 15,
    auto_rebalance: true,
    transfer_delay_enabled: false,
  })
  assert.equal(runA.frames_processed, BUILTIN_RECORDING.frame_count)
  assert.ok(runA.trades_count > 0, 'built-in volatile session must produce deterministic trades')
  assert.equal(runA.net_pnl, runB.net_pnl, 'replay backtest must be deterministic')
  assert.ok(runA.equity_curve.length >= 2)
  assert.ok(runA.by_symbol.length > 0)
})

test('validateWebhookUrl enforces strict HTTPS allowlist and blocks SSRF targets', () => {
  assert.equal(validateWebhookUrl(''), '')
  assert.equal(
    validateWebhookUrl('https://discord.com/api/webhooks/12345/token'),
    'https://discord.com/api/webhooks/12345/token',
  )
  assert.equal(
    validateWebhookUrl('https://hooks.slack.com/services/T00/B00/XXXX'),
    'https://hooks.slack.com/services/T00/B00/XXXX',
  )
  assert.equal(
    validateWebhookUrl('https://api.telegram.org/bot123/sendMessage'),
    'https://api.telegram.org/bot123/sendMessage',
  )

  for (const bad of [
    'http://discord.com/api/webhooks/1/2',
    'http://127.0.0.1:8080/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/api/webhooks/1/2',
    'https://evil.example/webhook',
    'https://user:pass@discord.com/api/webhooks/1/2',
    'https://discord.com/not-a-webhook',
  ]) {
    assert.throws(() => validateWebhookUrl(bad), `must reject ${bad}`)
  }
})

test('CSV export neutralizes formula injection and SSE /api/stream delivers state frames', async () => {
  assert.equal(csvCell('=CMD()'), "'=CMD()")
  assert.equal(csvCell('@SUM(A1:A2)'), "'@SUM(A1:A2)")
  assert.equal(csvCell(-12.34), '-12.34')
  assert.equal(csvCell('hello, "world"'), '"hello, ""world"""')

  const { app, paper, closeStreams } = createApiApp()
  paper.seed(['gate', 'kraken'])
  paper.transfer('USDT', 'gate', 'kraken', 50)

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const { port } = server.address() as AddressInfo
  const base = `http://127.0.0.1:${port}`

  try {
    // CSV export
    const csvRes = await fetch(`${base}/api/export?dataset=transfers&format=csv`)
    assert.equal(csvRes.status, 200)
    assert.match(csvRes.headers.get('content-type') ?? '', /text\/csv/i)
    const csvText = await csvRes.text()
    assert.match(csvText, /id,ts,asset,from_exchange,to_exchange/)
    assert.match(csvText, /USDT,gate,kraken,50/)

    // Replay API run
    const replayRes = await fetch(`${base}/api/replay/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recording_id: 'sample-volatile-session', overrides: { threshold_bps: 15 } }),
    })
    assert.equal(replayRes.status, 200)
    const replayBody = (await replayRes.json()) as { trades_count: number; net_pnl: number }
    assert.ok(replayBody.trades_count > 0)

    // SSE stream returns initial valid JSON frame
    const sseController = new AbortController()
    const sseRes = await fetch(`${base}/api/stream`, { signal: sseController.signal })
    assert.equal(sseRes.status, 200)
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/i)
    const reader = sseRes.body!.getReader()
    const chunk = await reader.read()
    const text = new TextDecoder().decode(chunk.value)
    assert.match(text, /^data: \{/)
    sseController.abort()
  } finally {
    closeStreams()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('rebalanceAsset prevents floating-point floor ping-pong when transfer delays are disabled', async () => {
  const settings = createDefaultSettings()
  const off = await runReplayBacktest(BUILTIN_RECORDING, settings, {
    threshold_bps: 20,
    auto_rebalance: true,
    transfer_delay_enabled: false,
  })
  const on = await runReplayBacktest(BUILTIN_RECORDING, settings, {
    threshold_bps: 20,
    auto_rebalance: true,
    transfer_delay_enabled: true,
  })

  assert.ok(
    off.trades_count >= on.trades_count,
    `expected instant rebalance trades (${off.trades_count}) >= delayed (${on.trades_count})`,
  )
  assert.ok(off.transfers_count < 120, `expected no ping-pong loop, got ${off.transfers_count} transfers`)
  assert.ok(off.net_pnl > 0, `expected positive net PnL without delays, got ${off.net_pnl}`)
  assert.ok(on.net_pnl > 0, `expected positive net PnL with delays, got ${on.net_pnl}`)
})

test('VENUE_REGISTRY drives exchange labels, defaults, and symbol formatting consistently', () => {
  const labels = getVenueLabels()
  assert.equal(VENUE_REGISTRY.length, 6)
  for (const venue of VENUE_REGISTRY) {
    assert.equal(labels[venue.id], venue.label)
    const formatted = toExchangeSymbol('BTC/USDT', venue.id)
    const expectedRaw = `BTC${venue.symbolSeparator}USDT`
    assert.equal(formatted, venue.lowercaseSymbol ? expectedRaw.toLowerCase() : expectedRaw)
  }
})

test('WebSocket incremental subscription diffing emits subscribe and unsubscribe payloads', () => {
  const current = new Set(['BTC/USDT', 'ETH/USDT'])
  const diff = diffSubscriptions(current, ['ETH/USDT', 'SOL/USDT'])
  assert.deepEqual(diff.added, ['SOL/USDT'])
  assert.deepEqual(diff.removed, ['BTC/USDT'])

  const krakenUnsub = JSON.parse(buildWsSubscriptionPayload('kraken', 'unsubscribe', diff.removed)!)
  assert.equal(krakenUnsub.method, 'unsubscribe')
  assert.deepEqual(krakenUnsub.params.symbol, ['BTC/USDT'])

  const gateSub = JSON.parse(buildWsSubscriptionPayload('gate', 'subscribe', diff.added, 1700)!)
  assert.equal(gateSub.event, 'subscribe')
  assert.deepEqual(gateSub.payload, ['SOL_USDT'])

  const bybitUnsub = JSON.parse(buildWsSubscriptionPayload('bybit', 'unsubscribe', diff.removed)!)
  assert.equal(bybitUnsub.op, 'unsubscribe')
  assert.deepEqual(bybitUnsub.args, ['tickers.BTCUSDT'])

  assert.equal(buildWsSubscriptionPayload('kraken', 'subscribe', []), null)
})

test('MarketPipeline.ingestWsTick triggers throttled reactive scan without waiting for REST pollOnce', async () => {
  const settings = createDefaultSettings()
  settings.symbols = ['BTC/USDT']
  settings.net_bps_threshold = 10
  settings.opportunity_cooldown = 0
  const paper = new PaperEngine(settings)
  paper.enabled = false

  let marketDeltaCallbacks = 0
  const pipeline = new MarketPipeline(settings, {}, paper, { reactiveThrottleMs: 15 })
  pipeline.setCallbacks({
    onMarketTick: () => {
      marketDeltaCallbacks += 1
    },
  })

  const now = Date.now()
  pipeline.ingestWsTick({ exchange: 'gate', symbol: 'BTC/USDT', bid: 99.9, ask: 100, last: 100, tsMs: now })
  pipeline.ingestWsTick({ exchange: 'kraken', symbol: 'BTC/USDT', bid: 102.5, ask: 102.6, last: 102.5, tsMs: now })

  // Wait for throttled reactive scan to fire
  await new Promise((r) => setTimeout(r, 60))
  pipeline.stop()

  assert.ok(marketDeltaCallbacks >= 1, 'reactive scan must emit onMarketTick callback')
  const spreads = pipeline.pairSpreads.get('BTC/USDT') ?? []
  assert.ok(spreads.length > 0, 'reactive WS scan must compute spreads without calling pollOnce')
  assert.ok(pipeline.opportunities.length >= 1, 'reactive WS scan must record crossing opportunity')
})

test('MarketPipeline serializes concurrent addSymbol and removeSymbol under opMutex', async () => {
  const settings = createDefaultSettings()
  settings.symbols = ['BTC/USDT']
  const paper = new PaperEngine(settings)
  paper.enabled = false

  const slowConn: ExchangeConnector = {
    name: 'gate',
    getTicker: async (sym) => {
      await new Promise((r) => setTimeout(r, 25))
      return { exchange: 'gate', symbol: sym, bid: 10, ask: 10.1, last: 10.05, tsMs: Date.now() }
    },
    getOrderbook: async (sym) => ({
      exchange: 'gate',
      symbol: sym,
      bids: [{ price: 10, size: 100 }],
      asks: [{ price: 10.1, size: 100 }],
    }),
  }
  const pipeline = new MarketPipeline(settings, { gate: slowConn }, paper)

  const addPromise = pipeline.addSymbol('LINK/USDT')
  const removePromise = pipeline.removeSymbol('LINK/USDT')
  const [added, removed] = await Promise.all([addPromise, removePromise])

  assert.equal(added, true)
  assert.equal(removed, true)
  assert.equal(pipeline.symbols.includes('LINK/USDT'), false)
  assert.equal(pipeline.pool.has('LINK/USDT'), false)
})

test('POST /api/paper/pause and /resume persist paper_enabled across restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercannon-pause-'))
  try {
    const app1 = createApiApp({ persistDir: tmpDir })
    const server = await new Promise<ReturnType<typeof app1.app.listen>>((resolve) => {
      const s = app1.app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const { port } = server.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`

    try {
      const pauseRes = await fetch(`${base}/api/paper/pause`, { method: 'POST' })
      assert.equal(pauseRes.status, 200)
      assert.equal(app1.paper.enabled, false)
      assert.equal(app1.settings.paper_enabled, false)
      app1.flushPersist()

      const app2 = createApiApp({ persistDir: tmpDir })
      assert.equal(app2.paper.enabled, false, 'paused state must survive restart')
      assert.equal(app2.settings.paper_enabled, false)

      const resumeRes = await fetch(`${base}/api/paper/resume`, { method: 'POST' })
      assert.equal(resumeRes.status, 200)
      assert.equal(app1.paper.enabled, true)
      assert.equal(app1.settings.paper_enabled, true)
      app1.flushPersist()

      const app3 = createApiApp({ persistDir: tmpDir })
      assert.equal(app3.paper.enabled, true, 'resumed state must survive restart')
    } finally {
      app1.closeStreams()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('health-aware rebalanceAll skips blocked and cooldown venues', () => {
  const settings = createDefaultSettings()
  settings.paper_rebalance_buffer_trades = 1
  settings.paper_rebalance_target_trades = 3
  settings.paper_trade_notional = 100
  settings.paper_notional_pct = null
  const paper = new PaperEngine(settings)
  paper.seed(['gate', 'kraken', 'bybit'])

  const makeConn = (name: string, status: 'ok' | 'cooldown' | 'blocked'): ExchangeConnector => ({
    name,
    getTicker: async () => ({ exchange: name, symbol: 'BTC/USDT', bid: 100, ask: 101, last: 100, tsMs: Date.now() }),
    getOrderbook: async () => ({ exchange: name, symbol: 'BTC/USDT', bids: [], asks: [] }),
    getHealth: () => ({
      exchange: name,
      status,
      transport: 'rest',
      latency_ms: 40,
      last_ok_ts: new Date().toISOString(),
      cooldown_until: status === 'cooldown' ? new Date(Date.now() + 8000).toISOString() : null,
      last_error: status === 'ok' ? null : 'simulated outage',
    }),
  })
  paper.attachConnectors({
    gate: makeConn('gate', 'blocked'),
    kraken: makeConn('kraken', 'ok'),
    bybit: makeConn('bybit', 'ok'),
  })

  // bybit is depleted; gate has huge surplus (cheaper route to bybit via aptos $0.04) but is blocked
  paper.setBalance('bybit', 'USDT', 0)
  paper.setBalance('gate', 'USDT', 5000)
  paper.setBalance('kraken', 'USDT', 600)

  const moved = paper.rebalanceAll()
  assert.equal(moved, 1)
  assert.equal(paper.transfers[0].from_exchange, 'kraken', 'must skip blocked gate donor and pull from healthy kraken')
  assert.equal(paper.transfers[0].to_exchange, 'bybit')

  // If the depleted venue itself is in cooldown, do not send funds to it
  paper.attachConnectors({
    gate: makeConn('gate', 'blocked'),
    kraken: makeConn('kraken', 'ok'),
    bybit: makeConn('bybit', 'cooldown'),
  })
  paper.setBalance('bybit', 'USDT', 0)
  paper.setBalance('kraken', 'USDT', 800)
  assert.equal(paper.rebalanceAll(), 0, 'must not refill a venue currently in cooldown')
})

test('transferWithReason and GET /api/paper/transfer-route return specific route metadata and rejection reasons', async () => {
  const { app, paper, closeStreams } = createApiApp()
  paper.seed(['gate', 'kraken', 'bybit'])

  const sameEx = paper.transferWithReason('USDT', 'gate', 'gate', 50)
  assert.equal(sameEx.ok, false)
  assert.match(sameEx.reason ?? '', /differ/i)

  const noRoute = paper.transferWithReason('PEARL', 'gate', 'bybit', 10)
  assert.equal(noRoute.ok, false)
  assert.match(noRoute.reason ?? '', /no shared/i)

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const { port } = server.address() as AddressInfo
  const base = `http://127.0.0.1:${port}`

  try {
    const routeRes = await fetch(`${base}/api/paper/transfer-route?asset=USDT&from=gate&to=bybit`)
    assert.equal(routeRes.status, 200)
    const routeBody = (await routeRes.json()) as {
      supported: boolean
      network: string | null
      fee: number
      max_sendable: number
    }
    assert.equal(routeBody.supported, true)
    assert.equal(routeBody.network, 'aptos')
    assert.equal(routeBody.fee, 0.04)
    assert.ok(routeBody.max_sendable > 999)

    const badTransfer = await fetch(`${base}/api/paper/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset: 'USDT', from_exchange: 'gate', to_exchange: 'kraken', amount: 50000 }),
    })
    assert.equal(badTransfer.status, 400)
    const badBody = (await badTransfer.json()) as { detail: string }
    assert.match(badBody.detail, /insufficient/i)
  } finally {
    closeStreams()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('MarketRecorder auto-saves and stops cleanly upon hitting maxFrames cap', () => {
  let saved: ReplayRecording | null = null
  const recorder = new MarketRecorder({
    maxFrames: 3,
    onAutoStop: (rec) => {
      saved = rec
    },
  })
  recorder.start('cap-test')
  const dummyFrame = {
    tsMs: Date.now(),
    ticks: { 'BTC/USDT': { gate: { bid: 100, ask: 100.1, last: 100.05 } } },
  }
  recorder.captureFrame(dummyFrame)
  recorder.captureFrame(dummyFrame)
  assert.equal(recorder.status().active, true)
  recorder.captureFrame(dummyFrame)
  assert.equal(recorder.status().active, false, 'recorder must auto-stop at maxFrames cap')
  assert.ok(saved !== null, 'onAutoStop callback must receive completed recording')
  assert.equal((saved as ReplayRecording).frame_count, 3)
})

test('L2 order-book replay backtester models depth slippage, latency re-check, and slippage stress', async () => {
  const settings = createDefaultSettings()
  const baseRun = await runReplayBacktest(BUILTIN_RECORDING, settings, {
    threshold_bps: 15,
    auto_rebalance: true,
    transfer_delay_enabled: false,
    use_orderbook_depth: true,
    simulate_latency_recheck: false,
    slippage_stress_bps: 0,
  })
  const stressedRun = await runReplayBacktest(BUILTIN_RECORDING, settings, {
    threshold_bps: 15,
    auto_rebalance: true,
    transfer_delay_enabled: false,
    use_orderbook_depth: true,
    simulate_latency_recheck: true,
    execution_latency_ms: 300,
    slippage_stress_bps: 35,
  })
  assert.equal(baseRun.used_orderbook_depth, true)
  assert.equal(stressedRun.used_orderbook_depth, true)
  assert.ok(
    stressedRun.net_pnl < baseRun.net_pnl,
    `slippage stress + latency re-check (${stressedRun.net_pnl}) must yield lower PnL than clean run (${baseRun.net_pnl})`,
  )
  assert.ok(
    stressedRun.latency_missed_fills >= 0 && stressedRun.partial_fills >= 0 && stressedRun.one_leg_risk_events >= 0,
  )
})

test('append-only NDJSON event log persists transfers and exposes source=log via /api/export', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercannon-log-'))
  try {
    const { app, paper, closeStreams } = createApiApp({ persistDir: tmpDir })
    paper.seed(['gate', 'kraken'])
    assert.equal(paper.transfer('USDT', 'gate', 'kraken', 75), true)

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const { port } = server.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`

    try {
      const res = await fetch(`${base}/api/export?dataset=transfers&format=json&source=log`)
      assert.equal(res.status, 200)
      const items = (await res.json()) as Array<{ amount: number; from_exchange: string; to_exchange: string }>
      assert.equal(items.length, 1)
      assert.equal(items[0].amount, 75)
      assert.equal(items[0].from_exchange, 'gate')
      assert.equal(items[0].to_exchange, 'kraken')
    } finally {
      closeStreams()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('SSE stream emits initial full snapshot followed by compact named event: market delta frames', async () => {
  const { app, closeStreams } = createApiApp()
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const { port } = server.address() as AddressInfo
  const base = `http://127.0.0.1:${port}`

  const sseController = new AbortController()
  try {
    const sseRes = await fetch(`${base}/api/stream`, { signal: sseController.signal })
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()

    // First chunk: full state unnamed frame
    const first = await reader.read()
    const firstText = decoder.decode(first.value)
    assert.match(firstText, /^data: \{/)
    assert.match(firstText, /"exchange_labels"/)

    // Second chunk (1s periodic delta): named `event: market` frame without paper history
    const second = await reader.read()
    const secondText = decoder.decode(second.value)
    assert.match(secondText, /event: market\ndata: \{/)
    assert.equal(secondText.includes('"transfers"'), false, 'market delta must omit heavy paper history')
    sseController.abort()
  } finally {
    closeStreams()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})





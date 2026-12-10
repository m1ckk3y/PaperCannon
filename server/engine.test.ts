import test from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { createApiApp, parseFiniteNum } from '../server.ts'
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
import { MarketPipeline } from './scanner.ts'
import { computeSpread, crossingSpreads, estimateSlippage, THIN_BOOK_SLIPPAGE } from './spread.ts'
import { normalizeSymbol, parseSymbol, toExchangeSymbol } from './symbols.ts'
import type { ExchangeConnector, OrderBook, Tick } from './types.ts'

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

test('MarketPipeline.recordTick does not resurrect removed symbols and prunes caches', () => {
  const settings = createDefaultSettings()
  const paper = new PaperEngine(settings)
  const pipeline = new MarketPipeline(settings, {}, paper)

  assert.equal(pipeline.removeSymbol('SOL/USDT'), true)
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



import type { NetworkInfo, PresetRecord, RuntimeSettings } from './types.ts'

export const DEFAULT_EXCHANGES = [
  'kraken',
  'gate',
  'safetrade',
  'lbank',
  'bigone',
  'bybit',
]

export const DEFAULT_SYMBOLS = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT']

export const DEFAULT_EXCHANGE_FEES: Record<string, { maker: number; taker: number }> = {
  kraken: { maker: 0.0016, taker: 0.0026 },
  gate: { maker: 0.002, taker: 0.002 },
  safetrade: { maker: 0.001, taker: 0.001 },
  lbank: { maker: 0.002, taker: 0.002 },
  bigone: { maker: 0.001, taker: 0.001 },
  bybit: { maker: 0.001, taker: 0.001 },
}

export const DEFAULT_WITHDRAWAL_FEES: Record<string, Record<string, number>> = {
  kraken: {
    USDT: 1.0,
    PEARL: 3.0,
    BTC: 0.000015,
    ETH: 0.0018,
    SOL: 0.01,
    DOGE: 5,
    XRP: 0.02,
  },
  gate: {
    USDT: 0.5,
    PEARL: 0.0272,
    BTC: 0.00003,
    ETH: 0.000445,
    SOL: 0.01,
    DOGE: 2,
    XRP: 0.02,
  },
  safetrade: {
    USDT: 1.0,
    PEARL: 0.01,
    BTC: 0.00005,
    ETH: 0.001,
    SOL: 0.01,
    DOGE: 2,
    XRP: 0.02,
  },
  lbank: {
    USDT: 0.2,
    PEARL: 1.0,
    BTC: 0.00005,
    ETH: 0.0001,
    SOL: 0.01,
    DOGE: 2,
    XRP: 0.02,
  },
  bigone: {
    USDT: 1.0,
    PEARL: 0.02,
    BTC: 0.0005,
    ETH: 0.003,
    SOL: 0.01,
    DOGE: 2,
    XRP: 0.02,
  },
  bybit: {
    USDT: 0.1,
    BTC: 0.000057,
    ETH: 0.0018,
    SOL: 0.01,
    DOGE: 4,
    XRP: 0.2,
  },
}

export const DEFAULT_PAPER_NETWORKS: Record<
  string,
  Record<string, Record<string, NetworkInfo>>
> = {
  kraken: {
    USDT: {
      arbitrum: { fee: 1, min: 4, wd: true, dep: true },
      avaxc: { fee: 1, min: 5, wd: true, dep: true },
      erc20: { fee: 0.6132, min: 0.73584, wd: true, dep: true },
      optimism: { fee: 1, min: 2.5, wd: true, dep: true },
      polygon: { fee: 1, min: 2, wd: true, dep: true },
      sol: { fee: 1.032, min: 1.2384, wd: true, dep: true },
      ton: { fee: 0.1, min: 2.5, wd: true, dep: true },
      trc20: { fee: 1, min: 6, wd: true, dep: true },
    },
    PEARL: { pearl: { fee: 3, min: 1, wd: true, dep: true } },
    BTC: { btc: { fee: 0.000015, min: 0.0005, wd: true, dep: true } },
    ETH: { erc20: { fee: 0.0018, min: 0.005, wd: true, dep: true } },
    SOL: { sol: { fee: 0.01, min: 0.05, wd: true, dep: true } },
    DOGE: { doge: { fee: 5, min: 50, wd: true, dep: true } },
    XRP: { xrp: { fee: 0.02, min: 5, wd: true, dep: true } },
  },
  gate: {
    USDT: {
      algo: { fee: null, min: null, wd: true, dep: false },
      aptos: { fee: 0.04, min: null, wd: true, dep: true },
      arbitrum: { fee: 0.05, min: null, wd: true, dep: true },
      avaxc: { fee: null, min: null, wd: true, dep: true },
      bep20: { fee: 0.5, min: null, wd: true, dep: true },
      celo: { fee: null, min: null, wd: true, dep: true },
      erc20: { fee: 1, min: null, wd: true, dep: true },
      near: { fee: null, min: null, wd: true, dep: true },
      optimism: { fee: null, min: null, wd: true, dep: true },
      polygon: { fee: 0.05, min: null, wd: true, dep: true },
      sol: { fee: 0.5, min: null, wd: true, dep: true },
      ton: { fee: null, min: null, wd: false, dep: true },
      trc20: { fee: 1.5, min: null, wd: true, dep: true },
    },
    PEARL: { pearl: { fee: 0.0272, min: null, wd: true, dep: true } },
    BTC: {
      bep20: { fee: null, min: null, wd: true, dep: true },
      btc: { fee: 0.00003, min: null, wd: true, dep: true },
    },
    ETH: {
      arbitrum: { fee: null, min: null, wd: true, dep: true },
      base: { fee: null, min: null, wd: true, dep: true },
      bep20: { fee: null, min: null, wd: true, dep: true },
      erc20: { fee: 0.000445, min: null, wd: true, dep: true },
      optimism: { fee: null, min: null, wd: true, dep: true },
    },
    SOL: { sol: { fee: 0.01, min: null, wd: true, dep: true } },
    DOGE: { doge: { fee: 2, min: null, wd: true, dep: true } },
    XRP: { xrp: { fee: 0.02, min: null, wd: true, dep: true } },
  },
  safetrade: {
    USDT: { trc20: { fee: 1, min: 5, wd: true, dep: true } },
    PEARL: { pearl: { fee: 0.01, min: 1, wd: true, dep: true } },
    BTC: { btc: { fee: 0.00005, min: 0.0005, wd: true, dep: true } },
    ETH: { erc20: { fee: 0.001, min: 0.005, wd: true, dep: true } },
    SOL: { sol: { fee: 0.01, min: 0.05, wd: true, dep: true } },
    DOGE: { doge: { fee: 2, min: 20, wd: true, dep: true } },
    XRP: { xrp: { fee: 0.02, min: 5, wd: true, dep: true } },
  },
  lbank: {
    USDT: {
      arbitrum: { fee: 0.5, min: 5, wd: true, dep: true },
      avaxc: { fee: 1, min: 5, wd: false, dep: true },
      bep20: { fee: 0.2, min: 2, wd: true, dep: true },
      erc20: { fee: 1, min: 5, wd: true, dep: true },
      klay: { fee: 1, min: 5, wd: true, dep: true },
      near: { fee: 1, min: 5, wd: true, dep: true },
      plasma: { fee: 0.2, min: 1, wd: true, dep: true },
      polygon: { fee: 1, min: 5, wd: true, dep: true },
      sol: { fee: 0.5, min: 10, wd: true, dep: true },
      ton: { fee: 1, min: 1, wd: true, dep: true },
      trc20: { fee: 1.5, min: 5, wd: true, dep: true },
    },
    PEARL: { pearl: { fee: 1, min: 1, wd: true, dep: true } },
    BTC: { btc: { fee: 0.00005, min: 0.00005, wd: true, dep: true } },
    ETH: {
      arbitrum: { fee: 0.0001, min: 0.001, wd: true, dep: true },
      base: { fee: 0.0001, min: 0.0005, wd: true, dep: true },
      bep20: { fee: 0.0001, min: 0.001, wd: true, dep: true },
      erc20: { fee: 0.0001, min: 0.001, wd: true, dep: true },
      optimism: { fee: 0.0001, min: 0.003, wd: true, dep: true },
    },
    SOL: { sol: { fee: 0.0141, min: 0.01, wd: true, dep: true } },
    DOGE: {
      bep20: { fee: 18.0668, min: 10, wd: true, dep: true },
      doge: { fee: 18.0668, min: 10, wd: true, dep: true },
    },
    XRP: { xrp: { fee: 1.0767, min: 10, wd: true, dep: true } },
  },
  bigone: {
    USDT: {
      bep20: { fee: 1, min: 10, wd: true, dep: true },
      erc20: { fee: 0.65, min: 0.000001, wd: true, dep: true },
      sol: { fee: 3, min: 10, wd: false, dep: true },
      trc20: { fee: 3, min: 0.000001, wd: true, dep: true },
    },
    PEARL: { pearl: { fee: 0.02, min: 0.00000001, wd: true, dep: true } },
    BTC: { btc: { fee: 0.000066, min: 0.001, wd: true, dep: true } },
    ETH: {
      bep20: { fee: 0.0023, min: 0.001, wd: false, dep: true },
      erc20: { fee: 0.0013, min: 0.00000001, wd: true, dep: true },
    },
    SOL: { sol: { fee: 0.03, min: 0.03, wd: true, dep: true } },
    DOGE: {
      bep20: { fee: 122, min: 14.8, wd: false, dep: true },
      doge: { fee: 20, min: 30, wd: true, dep: true },
    },
    XRP: { xrp: { fee: 0.2, min: 5, wd: true, dep: true } },
  },
  bybit: {
    USDT: {
      mantle: { fee: 0, min: 0.3, wd: true, dep: true },
      hyperevm: { fee: 0, min: 2, wd: true, dep: true },
      polygon: { fee: 0.07, min: 1, wd: true, dep: true },
      arbitrum: { fee: 0.1, min: 1, wd: true, dep: true },
      avaxc: { fee: 0.1, min: 10, wd: true, dep: true },
      bep20: { fee: 0.15, min: 10, wd: true, dep: true },
      ton: { fee: 0.15, min: 1, wd: true, dep: true },
      sol: { fee: 0.5, min: 10, wd: true, dep: true },
      celo: { fee: 0.5, min: 1, wd: true, dep: true },
      erc20: { fee: 0.8, min: 6, wd: true, dep: true },
      optimism: { fee: 1, min: 1, wd: true, dep: true },
      monad: { fee: 1, min: 2, wd: true, dep: true },
      trc20: { fee: 1.3, min: 2.6, wd: true, dep: true },
      aptos: { fee: 0.002, min: 0, wd: false, dep: true },
      plasma: { fee: 0, min: 2, wd: false, dep: true },
    },
    BTC: { btc: { fee: 0.000057, min: 0.00027, wd: true, dep: true } },
    ETH: { erc20: { fee: 0.0018, min: 0.002, wd: true, dep: true } },
    SOL: { sol: { fee: 0.01, min: 0.02, wd: true, dep: true } },
    DOGE: { doge: { fee: 4, min: 8, wd: true, dep: true } },
    XRP: { xrp: { fee: 0.2, min: 1.2, wd: true, dep: true } },
  },
}

const NETWORK_ALIASES: Record<string, string[]> = {
  bep20: ['bep20', 'bsc', 'binance_smart_chain', 'bep20(bsc)'],
  trc20: ['trc20', 'tron', 'trx'],
  erc20: ['erc20', 'eth', 'ethereum'],
  sol: ['sol', 'solana', 'spl'],
  arbitrum: ['arbitrum', 'arbitrum one', 'arb', 'arbevm', 'arbitrum one(usdt0)'],
  polygon: ['polygon', 'matic', 'pol'],
  optimism: ['optimism', 'op', 'opeth'],
  avaxc: ['avaxc', 'avalanche c-chain', 'c-chain', 'avaxchain', 'avax_c'],
  ton: ['ton', 'toncoin', 'the open network'],
  aptos: ['aptos', 'apt'],
  plasma: ['plasma'],
  near: ['near'],
  klay: ['klay', 'kaia'],
  btc: ['btc', 'bitcoin', 'xbt'],
  doge: ['doge', 'dogecoin', 'xdgge'],
  xrp: ['xrp', 'ripple'],
  pearl: ['pearl'],
  base: ['base', 'baseevm', 'base mainnet'],
  mantle: ['mantle', 'mantle network', 'mantle network(usdt0)'],
  hyperevm: ['hyperevm', 'hyperevm (usdt0)'],
  monad: ['monad', 'monad(usdt0)'],
  celo: ['celo'],
}

const ALIAS_LOOKUP = new Map<string, string>()
for (const [canon, spellings] of Object.entries(NETWORK_ALIASES)) {
  ALIAS_LOOKUP.set(canon, canon)
  for (const s of spellings) {
    ALIAS_LOOKUP.set(s.toLowerCase(), canon)
  }
}

export function normalizeNetwork(raw: string): string {
  const cleaned = raw.trim().toLowerCase()
  return ALIAS_LOOKUP.get(cleaned) ?? cleaned
}

/** Typical confirmation times (seconds) for on-chain deposit/withdrawal simulation. */
export const NETWORK_CONFIRM_SECONDS: Record<string, number> = {
  xrp: 10,
  sol: 15,
  aptos: 15,
  near: 15,
  ton: 20,
  avaxc: 20,
  arbitrum: 30,
  optimism: 30,
  base: 30,
  mantle: 30,
  hyperevm: 20,
  monad: 20,
  celo: 25,
  klay: 20,
  plasma: 25,
  polygon: 45,
  bep20: 45,
  trc20: 90,
  erc20: 180,
  doge: 180,
  pearl: 120,
  btc: 600,
}

export function estimateNetworkConfirmSeconds(network: string | null): number {
  if (!network) return 60
  return NETWORK_CONFIRM_SECONDS[normalizeNetwork(network)] ?? 60
}

function envNum(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

export function createDefaultSettings(): RuntimeSettings {
  const maker_fees: Record<string, number> = {}
  const taker_fees: Record<string, number> = {}
  for (const ex of DEFAULT_EXCHANGES) {
    const f = DEFAULT_EXCHANGE_FEES[ex] ?? { maker: 0.001, taker: 0.001 }
    maker_fees[ex] = f.maker
    taker_fees[ex] = f.taker
  }

  return {
    exchanges: [...DEFAULT_EXCHANGES],
    symbols: [...DEFAULT_SYMBOLS],
    net_bps_threshold: envNum('ARBITRAGE_NET_BPS_THRESHOLD', 30),
    orderbook_depth: 5,
    round_trip_spread: true,
    spread_decay_per_second: 0,
    execution_latency_ms: 0,
    simulate_latency_recheck: false,
    poll_interval: envNum('ARBITRAGE_POLL_INTERVAL', 2),
    stale_after: 15,
    stale_max_penalty: 0.0015,
    paper_enabled: true,
    paper_starting_quote: envNum('ARBITRAGE_PAPER_STARTING_QUOTE', 1000),
    paper_base_seed_quote: envNum('ARBITRAGE_PAPER_BASE_SEED_QUOTE', 1000),
    paper_trade_notional: 500,
    paper_notional_pct: envNum('ARBITRAGE_PAPER_NOTIONAL_PCT', 0.37),
    opportunity_cooldown: 5,
    paper_rebalance_min_fraction: 0.1,
    paper_rebalance_buffer_trades: 1,
    paper_rebalance_target_trades: envNum('ARBITRAGE_PAPER_REBALANCE_TARGET', 3),
    paper_rebalance_cost_bps: 8,
    paper_fee_ceiling_enabled: true,
    paper_max_fee_to_margin_ratio: 1.5,
    paper_stop_pnl_loss: null,
    paper_min_trade_quote: 50,
    paper_liquidity_depth: 20,
    paper_auto_rebalance: true,
    transfer_delay_enabled: false,
    transfer_delay_scale: 1,
    maker_fees,
    taker_fees,
  }
}

export function createDefaultPresets(): PresetRecord[] {
  return [
    {
      name: 'seed-1000',
      is_active: false,
      settings: {
        capital: '1000',
        notional_pct: '0.45',
        buffer_trades: '1',
        target_trades: '4',
        max_fee_to_margin: '1.0',
        min_trade_quote: '50',
      },
    },
  ]
}

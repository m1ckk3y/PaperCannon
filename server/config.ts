import type { NetworkInfo, PresetRecord, RuntimeSettings } from './types.ts'
import { VENUE_REGISTRY } from './venues.ts'

export const DEFAULT_EXCHANGES: string[] = VENUE_REGISTRY.map((v) => v.id)

export const DEFAULT_SYMBOLS = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT']

export const DEFAULT_EXCHANGE_FEES: Record<string, { maker: number; taker: number }> =
  Object.fromEntries(
    VENUE_REGISTRY.map((v) => [v.id, { maker: v.defaultFees.maker, taker: v.defaultFees.taker }]),
  )

export const DEFAULT_WITHDRAWAL_FEES: Record<string, Record<string, number>> = Object.fromEntries(
  VENUE_REGISTRY.map((v) => [v.id, { ...v.defaultWithdrawalFees }]),
)

export const DEFAULT_PAPER_NETWORKS: Record<
  string,
  Record<string, Record<string, NetworkInfo>>
> = Object.fromEntries(
  VENUE_REGISTRY.map((v) => [v.id, v.defaultNetworks]),
)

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

// Types mirroring the backend `/api/state` response.

export interface TickSnapshot {
  bid: string
  ask: string
  last: string | null
  ts: string
  stale: boolean
}

export interface Spread {
  symbol: string
  buy_exchange: string
  sell_exchange: string
  buy_price: string
  sell_price: string
  gross_spread: string
  total_fees: string
  slippage: string
  /** Latency-decay loss as a fraction of gross spread (0 when disabled). */
  decay: string
  /** Quote-age penalty as a fraction of notional (0 when disabled). */
  stale_penalty: string
  net_spread: string
  net_bps: string
  /** Total round-trip cost as a fraction of notional (fees + slippage, entry + exit). */
  round_trip_cost: string
  /** True when net_bps was scored over the full cycle (four takers). */
  round_trip: boolean
  /** Profitable fillable depth in quote terms (null until a sizing pass). */
  fillable_quote: string | null
  ts: string | null
}

export interface PaperTrade {
  symbol: string
  base: string
  quote: string
  buy_exchange: string
  sell_exchange: string
  amount: string
  buy_price: string
  sell_price: string
  pnl: string
  fees: string
  net_bps: string
  ts: string
}

export interface PaperState {
  enabled: boolean
  trades: PaperTrade[]
  balances: Record<string, Record<string, string>>
  rebalance: Record<string, string[]>
  min_fraction: string
  notional: string
  notional_pct: string | null
  capital: string
  auto_rebalance: boolean
  pnl_gross: string
  pnl_net: string
  rebalance_cost_quote: string
  withdrawal_fees: Record<string, Record<string, string>>
  withdrawal_fees_paid: Record<string, string>
  /** Fees paid per source venue -> asset (asset units). */
  withdrawal_fees_breakdown: Record<string, Record<string, string>>
  /** Same fees converted to USDT, per source venue -> asset. */
  withdrawal_fees_quote: Record<string, Record<string, string>>
  /** USDT totals of the fees paid, per asset, per venue and overall. */
  withdrawal_fees_quote_totals: {
    by_asset: Record<string, string>
    by_exchange: Record<string, string>
    grand: string
  }
  /** Stop trading when net PnL reaches this profit (null = no limit). */
  /** Stop trading when net PnL falls this far below zero (null = no limit). */
  stop_pnl_loss: string | null
  /** Why trading is currently halted on PnL grounds, if it is. */
  halt_reason: string | null
  /** Pairs switched off for trading. */
  disabled_symbols: string[]
  /** Venues switched off for trading. */
  disabled_exchanges: string[]
  transfers: {
    id?: number
    asset: string
    from_exchange: string
    to_exchange: string
    amount: string
    fee: string
    /** Network the transfer rode ("polygon", "trc20", …); null if unknown. */
    network: string | null
  }[]
  rebalance_cost_bps: string
  buffer_trades: string
  target_trades: string
  /** Whether the per-route fee ceiling vetoes unprofitable routes. */
  fee_ceiling_enabled: boolean
  /** Slack multiplier on the fee ceiling (route fee vs band margin). */
  max_fee_to_margin: string
  min_trade_quote: string
  liquidity_depth: number
  cooldown: number
  notional_abs: string
  orderbook_depth: number
  poll_interval: number
  stale_after: number
  maker_fees: Record<string, string>
  taker_fees: Record<string, string>
  effective_threshold_bps: string | null
  effective_threshold_min: string | null
  effective_threshold_max: string | null
}

export interface Preset {
  name: string
  settings: Record<string, string>
  is_active: boolean
}

export interface ArbState {
  now: string
  exchanges: string[]
  symbols: string[]
  threshold_bps: string
  ticks: Record<string, Record<string, TickSnapshot>>
  spreads: Record<string, Spread[]>
  opportunities: Spread[]
  presets: Preset[]
  paper: PaperState
}
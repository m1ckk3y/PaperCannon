export interface Tick {
  exchange: string
  symbol: string
  bid: number
  ask: number
  last: number | null
  tsMs: number
}

export interface OrderBookLevel {
  price: number
  size: number
}

export interface OrderBook {
  exchange: string
  symbol: string
  bids: OrderBookLevel[]
  asks: OrderBookLevel[]
}

export interface FeeEstimate {
  maker: number
  taker: number
}

export interface SpreadResult {
  symbol: string
  buy_exchange: string
  sell_exchange: string
  buy_price: number
  sell_price: number
  gross_spread: number
  total_fees: number
  slippage: number
  decay: number
  stale_penalty: number
  net_spread: number
  net_bps: number
  round_trip_cost: number
  round_trip: boolean
  fillable_quote: number | null
  ts: string
}

export interface PaperFilledTrade {
  symbol: string
  base: string
  quote: string
  buy_exchange: string
  sell_exchange: string
  amount: number
  buy_price: number
  sell_price: number
  pnl: number
  fees: number
  net_bps: number
  round_trip_cost: number
  ts: string
}

export interface TransferRecord {
  id: number
  asset: string
  from_exchange: string
  to_exchange: string
  amount: number
  fee: number
  network: string | null
}

export interface NetworkInfo {
  fee: number | null
  min: number | null
  wd: boolean
  dep: boolean
}

export interface PresetRecord {
  name: string
  settings: Record<string, string>
  is_active: boolean
}

export interface ExchangeConnector {
  readonly name: string
  getTicker(symbol: string): Promise<Tick>
  getTickers?(symbols: string[]): Promise<Tick[]>
  getOrderbook(symbol: string, depth?: number): Promise<OrderBook>
}

export interface RuntimeSettings {
  exchanges: string[]
  symbols: string[]
  net_bps_threshold: number
  orderbook_depth: number
  round_trip_spread: boolean
  spread_decay_per_second: number
  execution_latency_ms: number
  poll_interval: number
  stale_after: number
  stale_max_penalty: number
  paper_enabled: boolean
  paper_starting_quote: number
  paper_base_seed_quote: number
  paper_trade_notional: number
  paper_notional_pct: number | null
  opportunity_cooldown: number
  paper_rebalance_min_fraction: number
  paper_rebalance_buffer_trades: number
  paper_rebalance_target_trades: number
  paper_rebalance_cost_bps: number
  paper_fee_ceiling_enabled: boolean
  paper_max_fee_to_margin_ratio: number
  paper_stop_pnl_loss: number | null
  paper_min_trade_quote: number
  paper_liquidity_depth: number
  paper_auto_rebalance: boolean
  maker_fees: Record<string, number>
  taker_fees: Record<string, number>
}

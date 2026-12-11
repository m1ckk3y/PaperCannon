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
  status?: 'settled' | 'in_flight'
  ts?: string
  eta_ts?: string | null
  confirm_sec?: number
}

export interface PendingTransfer {
  id: number
  asset: string
  from_exchange: string
  to_exchange: string
  amount: number
  fee: number
  network: string | null
  startedMs: number
  arriveAtMs: number
  confirmSec: number
}

export interface EquityPoint {
  ts: string
  gross_pnl: number
  net_pnl: number
  drawdown: number
}

export interface SymbolAnalytics {
  symbol: string
  trades: number
  wins: number
  gross_pnl: number
  volume_quote: number
  avg_net_bps: number
}

export interface RouteAnalytics {
  route: string
  trades: number
  wins: number
  gross_pnl: number
  avg_net_bps: number
}

export interface PaperAnalytics {
  trade_count: number
  win_count: number
  win_rate: number
  avg_net_bps: number
  total_volume_quote: number
  max_drawdown: number
  latency_missed_fills: number
  in_flight_count: number
  equity_curve: EquityPoint[]
  by_symbol: SymbolAnalytics[]
  by_route: RouteAnalytics[]
}

export interface VenueHealth {
  exchange: string
  status: 'ok' | 'degraded' | 'cooldown' | 'blocked'
  transport: 'ws' | 'rest'
  latency_ms: number | null
  last_ok_ts: string | null
  cooldown_until: string | null
  last_error: string | null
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

export interface AlertConfig {
  min_bps: number | null
  sound_enabled: boolean
  alert_on_halt: boolean
  webhook_url: string
}

export interface ExchangeConnector {
  readonly name: string
  getTicker(symbol: string): Promise<Tick>
  getTickers?(symbols: string[]): Promise<Tick[]>
  getOrderbook(symbol: string, depth?: number): Promise<OrderBook>
  getHealth?(): VenueHealth
}

export interface RuntimeSettings {
  exchanges: string[]
  symbols: string[]
  net_bps_threshold: number
  orderbook_depth: number
  round_trip_spread: boolean
  spread_decay_per_second: number
  execution_latency_ms: number
  simulate_latency_recheck: boolean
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
  transfer_delay_enabled: boolean
  transfer_delay_scale: number
  maker_fees: Record<string, number>
  taker_fees: Record<string, number>
}

export interface RecordedBookSnapshot {
  bids: OrderBookLevel[]
  asks: OrderBookLevel[]
}

export interface RecordedFrame {
  tsMs: number
  ticks: Record<string, Record<string, { bid: number; ask: number; last: number | null }>>
  books?: Record<string, Record<string, RecordedBookSnapshot>>
}

export interface ReplayRecordingMeta {
  id: string
  name: string
  created_at: string
  symbols: string[]
  frame_count: number
  builtin: boolean
  has_books?: boolean
}

export interface ReplayRecording extends ReplayRecordingMeta {
  frames: RecordedFrame[]
}

export interface ReplayRunResult {
  recording_id: string
  recording_name: string
  preset_name: string | null
  frames_processed: number
  trades_count: number
  win_rate: number
  gross_pnl: number
  rebalance_cost: number
  net_pnl: number
  max_drawdown: number
  avg_net_bps: number
  total_volume_quote: number
  transfers_count: number
  latency_missed_fills: number
  partial_fills: number
  one_leg_risk_events: number
  used_orderbook_depth: boolean
  equity_curve: EquityPoint[]
  by_symbol: SymbolAnalytics[]
  by_route: RouteAnalytics[]
}

export interface TransferResult {
  ok: boolean
  reason?: string
  transfer?: TransferRecord
}

export interface TransferRoutePreview {
  supported: boolean
  asset: string
  from_exchange: string
  to_exchange: string
  network: string | null
  fee: number
  min: number
  confirm_sec: number
  available: number
  max_sendable: number
  reason?: string
}

export type EventLogEntry =
  | { kind: 'trade'; ts: string; data: PaperFilledTrade }
  | { kind: 'transfer'; ts: string; data: TransferRecord }

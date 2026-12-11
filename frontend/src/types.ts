// Types mirroring the backend `/api/state` and `/api/replay/*` responses.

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
  round_trip_cost?: string
  ts: string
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

export interface AlertState {
  min_bps: string | null
  sound_enabled: boolean
  alert_on_halt: boolean
  webhook_configured: boolean
}

export interface RecordingStatus {
  active: boolean
  name: string
  frame_count: number
  started_at: string | null
  max_frames?: number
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
  latency_missed_fills?: number
  partial_fills?: number
  one_leg_risk_events?: number
  used_orderbook_depth?: boolean
  equity_curve: EquityPoint[]
  by_symbol: SymbolAnalytics[]
  by_route: RouteAnalytics[]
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

export interface MarketDeltaEvent {
  now: string
  ticks: Record<string, Record<string, TickSnapshot>>
  spreads: Record<string, Spread[]>
  exchange_health?: Record<string, VenueHealth>
  recording?: RecordingStatus
}

export interface PaperTransfer {
  id?: number
  asset: string
  from_exchange: string
  to_exchange: string
  amount: string
  fee: string
  /** Network the transfer rode ("polygon", "trc20", …); null if unknown. */
  network: string | null
  status?: 'settled' | 'in_flight'
  ts?: string | null
  eta_ts?: string | null
  confirm_sec?: number
}

export interface PaperState {
  enabled: boolean
  trades: PaperTrade[]
  balances: Record<string, Record<string, string>>
  in_flight?: Record<string, Record<string, string>>
  analytics?: PaperAnalytics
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
  /** Stop trading when net PnL falls this far below zero (null = no limit). */
  stop_pnl_loss: string | null
  /** Why trading is currently halted on PnL grounds, if it is. */
  halt_reason: string | null
  /** Pairs switched off for trading. */
  disabled_symbols: string[]
  /** Venues switched off for trading. */
  disabled_exchanges: string[]
  transfers: PaperTransfer[]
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
  execution_latency_ms?: number
  simulate_latency_recheck?: boolean
  transfer_delay_enabled?: boolean
  transfer_delay_scale?: string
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
  exchange_labels?: Record<string, string>
  symbols: string[]
  threshold_bps: string
  ticks: Record<string, Record<string, TickSnapshot>>
  spreads: Record<string, Spread[]>
  opportunities: Spread[]
  exchange_health?: Record<string, VenueHealth>
  recording?: RecordingStatus
  alerts?: AlertState
  presets: Preset[]
  paper: PaperState
}
import { toExchangeSymbol } from './symbols.ts'
import type { Tick } from './types.ts'

const WS_LIVE_WINDOW_MS = 30_000
const RECONNECT_BASE_MS = 2_000
const RECONNECT_MAX_MS = 60_000

function parseNum(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * Pure parser for Kraken WebSocket v2 ticker frames.
 * Format: { channel: "ticker", type: "snapshot"|"update", data: [{ symbol: "BTC/USDT", bid: 65000, ask: 65001, last: 65000.5 }] }
 */
export function parseKrakenWsMessage(
  raw: unknown,
  allowedSymbols: Set<string>,
  nowMs = Date.now(),
): Tick[] {
  if (!raw || typeof raw !== 'object') return []
  const msg = raw as {
    channel?: string
    data?: Array<{ symbol?: string; bid?: number | string; ask?: number | string; last?: number | string }>
  }
  if (msg.channel !== 'ticker' || !Array.isArray(msg.data)) return []

  const ticks: Tick[] = []
  for (const item of msg.data) {
    if (!item?.symbol) continue
    const canon = item.symbol.toUpperCase()
    if (!allowedSymbols.has(canon)) continue
    const bid = parseNum(item.bid)
    const ask = parseNum(item.ask)
    const last = item.last !== undefined ? parseNum(item.last) || null : null
    if (bid > 0 && ask > 0) {
      ticks.push({ exchange: 'kraken', symbol: canon, bid, ask, last, tsMs: nowMs })
    }
  }
  return ticks
}

/**
 * Pure parser for Gate.io WebSocket v4 spot.tickers frames.
 * Format: { channel: "spot.tickers", event: "update", result: { currency_pair: "BTC_USDT", highest_bid: "65000", lowest_ask: "65001", last: "65000.5" } }
 */
export function parseGateWsMessage(
  raw: unknown,
  pairToCanonical: Map<string, string>,
  nowMs = Date.now(),
): Tick[] {
  if (!raw || typeof raw !== 'object') return []
  const msg = raw as {
    channel?: string
    event?: string
    result?: {
      currency_pair?: string
      highest_bid?: string | number
      lowest_ask?: string | number
      last?: string | number
    }
  }
  if (msg.channel !== 'spot.tickers' || msg.event !== 'update' || !msg.result) return []
  const pair = msg.result.currency_pair
  if (!pair) return []
  const canon = pairToCanonical.get(pair)
  if (!canon) return []
  const bid = parseNum(msg.result.highest_bid)
  const ask = parseNum(msg.result.lowest_ask)
  const last = msg.result.last !== undefined ? parseNum(msg.result.last) || null : null
  if (bid <= 0 || ask <= 0) return []
  return [{ exchange: 'gate', symbol: canon, bid, ask, last, tsMs: nowMs }]
}

/**
 * Pure parser for Bybit WebSocket v5 spot ticker frames.
 * Format: { topic: "tickers.BTCUSDT", data: { symbol: "BTCUSDT", bid1Price: "65000", ask1Price: "65001", lastPrice: "65000.5" } }
 * Note: Bybit spot public tickers sometimes omit bid1Price/ask1Price on partial deltas; we emit only when bid & ask are both present and positive.
 */
export function parseBybitWsMessage(
  raw: unknown,
  pairToCanonical: Map<string, string>,
  nowMs = Date.now(),
): Tick[] {
  if (!raw || typeof raw !== 'object') return []
  const msg = raw as {
    topic?: string
    data?: {
      symbol?: string
      bid1Price?: string | number
      ask1Price?: string | number
      lastPrice?: string | number
    }
  }
  if (typeof msg.topic !== 'string' || !msg.topic.startsWith('tickers.') || !msg.data) return []
  const pair = msg.data.symbol ?? msg.topic.slice('tickers.'.length)
  const canon = pairToCanonical.get(pair)
  if (!canon) return []
  const bid = parseNum(msg.data.bid1Price)
  const ask = parseNum(msg.data.ask1Price)
  const last = msg.data.lastPrice !== undefined ? parseNum(msg.data.lastPrice) || null : null
  if (bid <= 0 || ask <= 0) return []
  return [{ exchange: 'bybit', symbol: canon, bid, ask, last, tsMs: nowMs }]
}

type WsVenueName = 'kraken' | 'gate' | 'bybit'

interface VenueWsState {
  socket: WebSocket | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  pingTimer: ReturnType<typeof setInterval> | null
  attempts: number
  lastTickMs: number
  connected: boolean
}

export class ExchangeWsManager {
  private running = false
  private symbols: string[] = []
  private venues = new Map<WsVenueName, VenueWsState>()

  constructor(
    enabledExchanges: Set<string>,
    private onTick: (tick: Tick) => void,
  ) {
    for (const name of ['kraken', 'gate', 'bybit'] as WsVenueName[]) {
      if (enabledExchanges.has(name)) {
        this.venues.set(name, {
          socket: null,
          reconnectTimer: null,
          pingTimer: null,
          attempts: 0,
          lastTickMs: 0,
          connected: false,
        })
      }
    }
  }

  start(symbols: string[]): void {
    if (typeof globalThis.WebSocket !== 'function') return
    this.symbols = [...symbols]
    if (this.running) {
      this.syncSymbols(symbols)
      return
    }
    this.running = true
    for (const venue of this.venues.keys()) {
      this.connect(venue)
    }
  }

  syncSymbols(symbols: string[]): void {
    this.symbols = [...symbols]
    if (!this.running) return
    for (const [venue, st] of this.venues.entries()) {
      if (st.socket && st.connected && st.socket.readyState === globalThis.WebSocket.OPEN) {
        this.subscribe(venue, st.socket)
      }
    }
  }

  isWsLive(exchange: string, nowMs = Date.now()): boolean {
    const st = this.venues.get(exchange as WsVenueName)
    if (!st) return false
    return st.connected && st.lastTickMs > 0 && nowMs - st.lastTickMs <= WS_LIVE_WINDOW_MS
  }

  stop(): void {
    this.running = false
    for (const st of this.venues.values()) {
      if (st.reconnectTimer) {
        clearTimeout(st.reconnectTimer)
        st.reconnectTimer = null
      }
      if (st.pingTimer) {
        clearInterval(st.pingTimer)
        st.pingTimer = null
      }
      if (st.socket) {
        try {
          st.socket.close()
        } catch {
          // Ignore close errors during shutdown
        }
        st.socket = null
      }
      st.connected = false
    }
  }

  private endpoint(venue: WsVenueName): string {
    if (venue === 'kraken') return 'wss://ws.kraken.com/v2'
    if (venue === 'gate') return 'wss://api.gateio.ws/ws/v4/'
    return 'wss://stream.bybit.com/v5/public/spot'
  }

  private subscribe(venue: WsVenueName, ws: WebSocket): void {
    if (this.symbols.length === 0) return
    try {
      if (venue === 'kraken') {
        ws.send(
          JSON.stringify({
            method: 'subscribe',
            params: {
              channel: 'ticker',
              symbol: this.symbols,
            },
          }),
        )
      } else if (venue === 'gate') {
        const pairs = this.symbols.map((s) => toExchangeSymbol(s, 'gate'))
        ws.send(
          JSON.stringify({
            time: Math.floor(Date.now() / 1000),
            channel: 'spot.tickers',
            event: 'subscribe',
            payload: pairs,
          }),
        )
      } else if (venue === 'bybit') {
        const args = this.symbols.map((s) => `tickers.${toExchangeSymbol(s, 'bybit')}`)
        ws.send(JSON.stringify({ op: 'subscribe', args }))
      }
    } catch {
      // Socket might have closed concurrently
    }
  }

  private connect(venue: WsVenueName): void {
    const st = this.venues.get(venue)
    if (!st || !this.running) return

    let ws: WebSocket
    try {
      ws = new globalThis.WebSocket(this.endpoint(venue))
    } catch {
      this.scheduleReconnect(venue)
      return
    }
    st.socket = ws

    ws.addEventListener('open', () => {
      if (!this.running || st.socket !== ws) {
        try {
          ws.close()
        } catch {
          // Ignore
        }
        return
      }
      st.connected = true
      st.attempts = 0
      this.subscribe(venue, ws)

      if (st.pingTimer) clearInterval(st.pingTimer)
      st.pingTimer = setInterval(() => {
        if (ws.readyState !== globalThis.WebSocket.OPEN) return
        try {
          if (venue === 'kraken') {
            ws.send(JSON.stringify({ method: 'ping' }))
          } else if (venue === 'gate') {
            ws.send(JSON.stringify({ time: Math.floor(Date.now() / 1000), channel: 'spot.ping' }))
          } else if (venue === 'bybit') {
            ws.send(JSON.stringify({ op: 'ping' }))
          }
        } catch {
          // Ignore ping failure; close event handles reconnect
        }
      }, 20_000)
    })

    ws.addEventListener('message', (event) => {
      if (!this.running) return
      const text = typeof event.data === 'string' ? event.data : String(event.data ?? '')
      if (!text) return
      let parsed: unknown
      try {
        parsed = JSON.parse(text) as unknown
      } catch {
        return
      }

      let ticks: Tick[] = []
      if (venue === 'kraken') {
        ticks = parseKrakenWsMessage(parsed, new Set(this.symbols))
      } else if (venue === 'gate') {
        const map = new Map<string, string>()
        for (const s of this.symbols) map.set(toExchangeSymbol(s, 'gate'), s)
        ticks = parseGateWsMessage(parsed, map)
      } else if (venue === 'bybit') {
        const map = new Map<string, string>()
        for (const s of this.symbols) map.set(toExchangeSymbol(s, 'bybit'), s)
        ticks = parseBybitWsMessage(parsed, map)
      }

      if (ticks.length > 0) {
        st.lastTickMs = Date.now()
        for (const tick of ticks) {
          this.onTick(tick)
        }
      }
    })

    const handleDisconnect = () => {
      if (st.socket !== ws) return
      st.connected = false
      st.socket = null
      if (st.pingTimer) {
        clearInterval(st.pingTimer)
        st.pingTimer = null
      }
      if (this.running) {
        this.scheduleReconnect(venue)
      }
    }

    ws.addEventListener('close', handleDisconnect)
    ws.addEventListener('error', handleDisconnect)
  }

  private scheduleReconnect(venue: WsVenueName): void {
    const st = this.venues.get(venue)
    if (!st || !this.running || st.reconnectTimer) return
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(5, st.attempts))
    st.attempts += 1
    st.reconnectTimer = setTimeout(() => {
      st.reconnectTimer = null
      this.connect(venue)
    }, delay)
  }
}

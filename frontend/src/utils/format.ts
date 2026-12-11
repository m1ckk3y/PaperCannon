const FMT4 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 })
const FMT2 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const FMT3 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })
const FMT0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
// Pairs quoted in a sub-cent asset (DOGE/BTC ~ 9.3e-7, XRP/BTC ~ 1.58e-5)
// fall below what 4 decimal places can express — they'd render as "0.0000".
// Switch to significant digits below 1e-4 so they stay readable.
const FMT_SMALL = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 })

export function num(s: string): number {
  const n = Number(s)
  return Number.isFinite(n) ? n : 0
}

export function fmt(n: number, digits = 4): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return '0'
  if (Math.abs(n) < 1e-4 && digits > 0) {
    return FMT_SMALL.format(n)
  }
  const f = digits <= 0 ? FMT0 : digits <= 2 ? FMT2 : digits <= 3 ? FMT3 : FMT4
  return f.format(n)
}

export function bpsStr(s: string): string {
  const v = num(s)
  return `${v >= 0 ? '+' : ''}${fmt(v, 2)} bps`
}

export function formatTime(ts: string | null | undefined): string {
  if (!ts) return '—'
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString()
}

export async function safeJson<T = Record<string, unknown>>(res: Response): Promise<T> {
  const text = await res.text()
  if (!text) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    return {} as T
  }
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 10_000,
): Promise<Response> {
  if (init.signal) {
    return fetch(input, init)
  }
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Request timed out')
    }
    throw err
  } finally {
    window.clearTimeout(timer)
  }
}

const DEFAULT_EXCHANGE_LABELS: Record<string, string> = {
  kraken: 'Kraken',
  gate: 'Gate.io',
  safetrade: 'SafeTrade',
  lbank: 'LBank',
  bigone: 'BigONE',
  bybit: 'Bybit',
}

let dynamicExchangeLabels: Record<string, string> = { ...DEFAULT_EXCHANGE_LABELS }

export function setExchangeLabels(labels: Record<string, string> | undefined): void {
  if (!labels) return
  dynamicExchangeLabels = { ...DEFAULT_EXCHANGE_LABELS, ...labels }
}

/** Human label for an exchange ticker. */
export function exchangeLabel(key: string): string {
  return dynamicExchangeLabels[key] ?? key
}

/** Decode a preset fee map (stored as a JSON string) into an object. */
export function parseFeeMap(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {}
  try {
    const data = JSON.parse(raw)
    return typeof data === 'object' && data !== null ? (data as Record<string, string>) : {}
  } catch {
    return {}
  }
}

/** Parse a stored boolean ("true"/"false"/"1"/"0"/...) into a bool or null. */
export function parseBool(raw: string | null | undefined): boolean | null {
  if (raw == null || raw === '') return null
  const v = raw.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true
  if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false
  return null
}

/** Merge server fee values into form state, keeping already-typed entries. */
export function mergeFees(
  current: Record<string, string>,
  server: Record<string, string> | null | undefined,
): Record<string, string> {
  if (!server) return current
  const merged = { ...current }
  for (const [ex, v] of Object.entries(server)) {
    if (v && !merged[ex]) merged[ex] = v
  }
  return merged
}

/** Overlay preset fee values onto the form, letting the preset win for listed exchanges. */
export function overrideFees(
  current: Record<string, string>,
  raw: string | null | undefined,
): Record<string, string> {
  const server = parseFeeMap(raw)
  const out = { ...current }
  for (const [ex, v] of Object.entries(server)) {
    if (v) out[ex] = v
  }
  return out
}

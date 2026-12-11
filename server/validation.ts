import crypto from 'node:crypto'

export const MAX_SYMBOLS = 30
export const MAX_PRESETS = 30
export const PRESET_NAME_RE = /^[A-Za-z0-9._ -]{1,64}$/
export const ASSET_RE = /^[A-Za-z0-9]{1,16}$/
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const ALLOWED_PRESET_KEYS = new Set([
  'threshold_bps',
  'rebalance_min_fraction',
  'trade_notional',
  'notional_abs',
  'notional_pct',
  'auto_rebalance',
  'rebalance_cost_bps',
  'buffer_trades',
  'target_trades',
  'fee_ceiling_enabled',
  'max_fee_to_margin',
  'min_trade_quote',
  'stop_pnl_loss',
  'liquidity_depth',
  'cooldown',
  'enabled',
  'capital',
  'base_seed_quote',
  'orderbook_depth',
  'poll_interval',
  'stale_after',
  'stale_max_penalty',
  'spread_decay_per_second',
  'execution_latency_ms',
  'simulate_latency_recheck',
  'transfer_delay_enabled',
  'transfer_delay_scale',
  'round_trip_spread',
  'maker_fees',
  'taker_fees',
])

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

export interface NumBounds {
  min?: number
  max?: number
  gt?: number
}

export function parseFiniteNum(
  raw: unknown,
  fieldName: string,
  bounds?: NumBounds,
): number {
  let n: number
  if (typeof raw === 'number') {
    n = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') {
      throw new Error(`invalid ${fieldName}`)
    }
    n = Number(trimmed)
  } else {
    throw new Error(`invalid ${fieldName}`)
  }

  if (!Number.isFinite(n)) {
    throw new Error(`invalid ${fieldName}`)
  }
  if (bounds?.gt !== undefined && !(n > bounds.gt)) {
    throw new Error(`${fieldName} must be > ${bounds.gt}`)
  }
  if (bounds?.min !== undefined && n < bounds.min) {
    throw new Error(`${fieldName} must be >= ${bounds.min}`)
  }
  if (bounds?.max !== undefined && n > bounds.max) {
    throw new Error(`${fieldName} must be <= ${bounds.max}`)
  }
  return n
}

export function parseBoolStrict(raw: unknown, fieldName: string): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(s)) return true
    if (['false', '0', 'no', 'off'].includes(s)) return false
  }
  throw new Error(`invalid boolean for ${fieldName}`)
}

export function parseFeeMapStrict(
  raw: unknown,
  fieldName: string,
  allowedExchanges: Set<string>,
): Record<string, number> | undefined {
  if (raw === undefined || raw === null) return undefined
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    try {
      obj = JSON.parse(trimmed) as unknown
    } catch {
      throw new Error(`invalid JSON for ${fieldName}`)
    }
  }
  if (!isPlainObject(obj)) {
    throw new Error(`invalid object for ${fieldName}`)
  }
  const out: Record<string, number> = {}
  for (const [ex, val] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(ex) || !allowedExchanges.has(ex)) {
      throw new Error(`unknown exchange '${ex}' in ${fieldName}`)
    }
    out[ex] = parseFiniteNum(val, `${fieldName}.${ex}`, { min: 0, max: 0.5 })
  }
  return out
}

export function validatePresetName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('preset name must be a string')
  }
  const name = raw.trim()
  if (!name || !PRESET_NAME_RE.test(name) || name.includes('..')) {
    throw new Error('preset name must be 1-64 chars (letters, digits, spaces, ., _, -)')
  }
  return name
}

export function sanitizePresetSettings(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new Error('preset settings must be a JSON object')
  }
  const entries = Object.entries(raw)
  if (entries.length === 0) {
    throw new Error('preset settings are empty')
  }
  const clean: Record<string, string> = {}
  for (const [k, v] of entries) {
    if (FORBIDDEN_KEYS.has(k) || !ALLOWED_PRESET_KEYS.has(k)) {
      throw new Error(`unsupported preset setting '${k}'`)
    }
    if (v === undefined || v === null) continue
    const str = typeof v === 'string' ? v : JSON.stringify(v)
    if (str.length > 1024) {
      throw new Error(`preset setting '${k}' exceeds max length`)
    }
    clean[k] = str
  }
  if (Object.keys(clean).length === 0) {
    throw new Error('preset settings are empty')
  }
  return clean
}

export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

/** Neutralize spreadsheet formula injection and apply RFC-4180 CSV escaping. */
export function csvCell(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  let s = String(raw)
  const isPureNumber = typeof raw === 'number' || /^[+-]?\d+(\.\d+)?$/.test(s)
  if (!isPureNumber && /^[=@\t\r+-]/.test(s)) {
    s = `'${s}`
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

export function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(csvCell).join(',')]
  for (const row of rows) {
    lines.push(row.map(csvCell).join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}

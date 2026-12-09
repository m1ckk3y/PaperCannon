export interface CanonicalSymbol {
  base: string
  quote: string
  canonical: string
}

const KNOWN_QUOTES = ['USDT', 'USDC', 'USD', 'BTC', 'ETH'] as const

const EXCHANGE_SEPARATOR: Record<string, string> = {
  kraken: '/',
  gate: '_',
  safetrade: '',
  lbank: '_',
  bigone: '-',
  bybit: '',
}

const EXCHANGE_LOWERCASE = new Set(['safetrade', 'lbank'])

const ALNUM_RE = /^[A-Z0-9]+$/

export function parseSymbol(symbol: string): CanonicalSymbol {
  if (!symbol.includes('/')) {
    throw new Error(`canonical symbol must contain '/': ${symbol}`)
  }
  const idx = symbol.indexOf('/')
  const base = symbol.slice(0, idx).trim().toUpperCase()
  const quote = symbol.slice(idx + 1).trim().toUpperCase()
  if (!base || !quote) {
    throw new Error(`invalid canonical symbol: ${symbol}`)
  }
  if (!ALNUM_RE.test(base) || !ALNUM_RE.test(quote)) {
    throw new Error(`invalid symbol tokens: ${symbol}`)
  }
  return { base, quote, canonical: `${base}/${quote}` }
}

export function normalizeSymbol(symbol: string): string {
  const raw = symbol.trim().toUpperCase()
  if (!raw) {
    throw new Error('empty symbol')
  }

  let base = ''
  let quote = ''
  let split = false
  for (const sep of ['/', '-', '_']) {
    const idx = raw.indexOf(sep)
    if (idx !== -1) {
      base = raw.slice(0, idx).trim()
      quote = raw.slice(idx + 1).trim()
      split = true
      break
    }
  }

  if (!split) {
    const sortedQuotes = [...KNOWN_QUOTES].sort((a, b) => b.length - a.length)
    for (const q of sortedQuotes) {
      if (raw.endsWith(q) && raw.length > q.length) {
        base = raw.slice(0, raw.length - q.length)
        quote = q
        break
      }
    }
  }

  if (!base || !quote) {
    throw new Error(`cannot parse symbol '${symbol}'`)
  }
  if (!ALNUM_RE.test(base) || !ALNUM_RE.test(quote)) {
    throw new Error(`invalid symbol '${symbol}': only letters and digits are allowed`)
  }
  return parseSymbol(`${base}/${quote}`).canonical
}

export function toExchangeSymbol(symbol: string, exchange: string): string {
  const canon = parseSymbol(symbol)
  const sep = EXCHANGE_SEPARATOR[exchange] ?? '_'
  const pair = `${canon.base}${sep}${canon.quote}`
  return EXCHANGE_LOWERCASE.has(exchange) ? pair.toLowerCase() : pair
}

import net from 'node:net'
import type { AlertConfig, SpreadResult } from './types.ts'

const ALLOWED_WEBHOOK_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'hooks.slack.com',
  'api.telegram.org',
])

const WEBHOOK_COOLDOWN_MS = 30_000
const WEBHOOK_TIMEOUT_MS = 5_000

/**
 * Strict SSRF-safe validation for outbound webhook URLs.
 * Allows empty string (disabled) or HTTPS URLs targeting explicitly allowlisted
 * Discord, Slack, or Telegram webhook hosts — blocking IP literals, localhost,
 * private networks, credentials in URL, and non-HTTPS schemes.
 */
export function validateWebhookUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('alert_webhook_url must be a string')
  }
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.length > 512) {
    throw new Error('alert_webhook_url exceeds maximum length')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('alert_webhook_url is not a valid URL')
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('alert_webhook_url must use https://')
  }
  if (parsed.username || parsed.password) {
    throw new Error('alert_webhook_url must not contain embedded credentials')
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('alert_webhook_url must use default HTTPS port 443')
  }

  const host = parsed.hostname.toLowerCase()
  if (net.isIP(host) !== 0 || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('alert_webhook_url cannot target IP addresses or internal hosts')
  }

  if (!ALLOWED_WEBHOOK_HOSTS.has(host)) {
    throw new Error(
      'alert_webhook_url host must be one of: discord.com, discordapp.com, hooks.slack.com, api.telegram.org',
    )
  }

  if ((host === 'discord.com' || host === 'discordapp.com') && !parsed.pathname.startsWith('/api/webhooks/')) {
    throw new Error('Discord webhook URL must start with /api/webhooks/')
  }
  if (host === 'hooks.slack.com' && !parsed.pathname.startsWith('/services/')) {
    throw new Error('Slack webhook URL must start with /services/')
  }

  return trimmed
}

export function createDefaultAlertConfig(): AlertConfig {
  return {
    min_bps: 40,
    sound_enabled: false,
    alert_on_halt: true,
    webhook_url: '',
  }
}

export class AlertManager {
  config: AlertConfig
  private lastSentMs = new Map<string, number>()

  constructor(initial?: Partial<AlertConfig>) {
    this.config = {
      ...createDefaultAlertConfig(),
      ...initial,
    }
  }

  private canSend(key: string, nowMs = Date.now()): boolean {
    const prev = this.lastSentMs.get(key) ?? 0
    if (nowMs - prev < WEBHOOK_COOLDOWN_MS) return false
    this.lastSentMs.set(key, nowMs)
    if (this.lastSentMs.size > 128) {
      const oldest = this.lastSentMs.keys().next().value
      if (oldest !== undefined) this.lastSentMs.delete(oldest)
    }
    return true
  }

  notifyOpportunity(spread: SpreadResult): void {
    if (!this.config.webhook_url) return
    if (this.config.min_bps !== null && spread.net_bps < this.config.min_bps) return
    const key = `opp:${spread.buy_exchange}:${spread.sell_exchange}:${spread.symbol}`
    if (!this.canSend(key)) return

    const text =
      `[PaperCannon] Opportunity ${spread.symbol}: +${spread.net_bps.toFixed(1)} bps ` +
      `(buy ${spread.buy_exchange} @ ${spread.buy_price} → sell ${spread.sell_exchange} @ ${spread.sell_price})`
    void this.dispatchWebhook(text)
  }

  notifyHalt(reason: string): void {
    if (!this.config.webhook_url || !this.config.alert_on_halt) return
    if (!this.canSend('halt')) return
    void this.dispatchWebhook(`[PaperCannon] Trading halted: ${reason}`)
  }

  private async dispatchWebhook(message: string): Promise<void> {
    const urlStr = this.config.webhook_url
    if (!urlStr) return
    try {
      const validated = validateWebhookUrl(urlStr)
      if (!validated) return
      const host = new URL(validated).hostname.toLowerCase()
      const payload =
        host === 'hooks.slack.com'
          ? { text: message }
          : host === 'api.telegram.org'
            ? { text: message }
            : { content: message }

      await fetch(validated, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      })
    } catch {
      // Silently swallow outbound webhook network errors without logging sensitive webhook URLs
    }
  }
}

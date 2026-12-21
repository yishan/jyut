/**
 * Best-effort per-instance rate limiter and proxy-aware client IP resolver.
 *
 * Serverless instances don't share memory, so this bounds a single hot instance
 * rather than the deployment as a whole — it is a floor, not the real defence.
 * Put a proper rate limit in front of the route (Vercel Firewall, or a
 * Redis-backed limiter) before advertising this widely.
 */

export const DEFAULT_WINDOW_MS = 5 * 60_000
export const DEFAULT_MAX_PER_WINDOW = 20
export const DEFAULT_MAX_KEYS = 5000
export const DEFAULT_PRUNE_INTERVAL_MS = 60_000
export const DEFAULT_TRUSTED_PROXY_HOPS = 1

export interface RateLimiterOptions {
  windowMs?: number
  maxPerWindow?: number
  maxKeys?: number
  pruneIntervalMs?: number
}

export interface RateLimiter {
  overLimit: (key: string, now?: number) => boolean
  size: () => number
}

/**
 * Parses `TRUSTED_PROXY_HOPS` as a non-negative integer.
 * Defaults to 1 (single trusted edge proxy appending to `x-forwarded-for`).
 * Set to `0` when no trusted proxy sits in front of the app.
 */
export function parseTrustedProxyHops(raw: string | undefined): number {
  if (!raw) return DEFAULT_TRUSTED_PROXY_HOPS
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return DEFAULT_TRUSTED_PROXY_HOPS
  return Number.parseInt(trimmed, 10)
}

function nonEmpty(value: string | null): string | null {
  if (!value) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Resolves the client IP from proxy-verified headers without trusting
 * client-spoofable leftmost `x-forwarded-for` entries.
 *
 * When `trustedProxyHops <= 0`, all proxy headers are ignored and `'unknown'`
 * is returned immediately.
 *
 * Precedence (when `trustedProxyHops > 0`):
 * 1. `x-vercel-forwarded-for` (only when running on Vercel / `trustVercelHeader` is true)
 * 2. `x-real-ip` (overwritten by trusted reverse proxy)
 * 3. `x-forwarded-for` parsed right-to-left using `trustedProxyHops`
 * 4. `'unknown'` when no trusted header is present (e.g. local development)
 */
export function clientIp(
  headers: Pick<Headers, 'get'>,
  trustedProxyHops: number = DEFAULT_TRUSTED_PROXY_HOPS,
  trustVercelHeader: boolean = Boolean(process.env.VERCEL),
): string {
  if (!(trustedProxyHops > 0)) return 'unknown'

  if (trustVercelHeader) {
    const vercelIp = nonEmpty(headers.get('x-vercel-forwarded-for'))
    if (vercelIp) return vercelIp
  }

  const realIp = nonEmpty(headers.get('x-real-ip'))
  if (realIp) return realIp

  const forwarded = headers.get('x-forwarded-for')
  if (forwarded) {
    const ips = forwarded
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    if (ips.length > 0) {
      const index = Math.max(0, ips.length - trustedProxyHops)
      return ips[index]
    }
  }

  return 'unknown'
}

export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
  const maxPerWindow = options.maxPerWindow ?? DEFAULT_MAX_PER_WINDOW
  const maxKeys = Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS)
  const pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS

  const hits = new Map<string, number[]>()
  let lastPruneAt = -Infinity

  function pruneExpired(now: number) {
    for (const [key, times] of hits) {
      if (times.every((t) => now - t >= windowMs)) {
        hits.delete(key)
      }
    }
    lastPruneAt = now
  }

  function evictOldest() {
    while (hits.size >= maxKeys) {
      const oldestKey = hits.keys().next().value
      if (oldestKey === undefined) break
      hits.delete(oldestKey)
    }
  }

  function overLimit(key: string, now: number = Date.now()): boolean {
    const existing = hits.get(key)
    if (existing !== undefined) {
      const recent = existing.filter((t) => now - t < windowMs)
      const limited = recent.length >= maxPerWindow
      if (!limited) recent.push(now)

      // Refresh insertion order so active keys are not evicted ahead of idle ones.
      hits.delete(key)
      hits.set(key, recent)
      return limited
    }

    if (hits.size >= maxKeys) {
      if (now - lastPruneAt >= pruneIntervalMs) {
        pruneExpired(now)
      }
      if (hits.size >= maxKeys) {
        evictOldest()
      }
    }

    if (maxPerWindow <= 0) {
      hits.set(key, [])
      return true
    }

    hits.set(key, [now])
    return false
  }

  return {
    overLimit,
    size: () => hits.size,
  }
}

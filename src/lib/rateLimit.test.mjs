import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  clientIp,
  createRateLimiter,
  parseTrustedProxyHops,
} from './rateLimit.ts'

describe('parseTrustedProxyHops', () => {
  it('defaults to 1 when unset or invalid', () => {
    assert.equal(parseTrustedProxyHops(undefined), 1)
    assert.equal(parseTrustedProxyHops(''), 1)
    assert.equal(parseTrustedProxyHops('   '), 1)
    assert.equal(parseTrustedProxyHops('-1'), 1)
    assert.equal(parseTrustedProxyHops('abc'), 1)
    assert.equal(parseTrustedProxyHops('1.5'), 1)
  })

  it('parses valid non-negative integers', () => {
    assert.equal(parseTrustedProxyHops('0'), 0)
    assert.equal(parseTrustedProxyHops('1'), 1)
    assert.equal(parseTrustedProxyHops(' 2 '), 2)
  })
})

describe('clientIp', () => {
  it('prefers x-vercel-forwarded-for over x-real-ip and x-forwarded-for on Vercel', () => {
    const headers = new Headers({
      'x-vercel-forwarded-for': ' 198.51.100.42 ',
      'x-real-ip': '203.0.113.1',
      'x-forwarded-for': '192.0.2.1, 203.0.113.1',
    })
    assert.equal(clientIp(headers, 1, true), '198.51.100.42')
  })

  it('ignores x-vercel-forwarded-for when not running on Vercel and honors it when VERCEL is set', () => {
    const headers = new Headers({
      'x-vercel-forwarded-for': '198.51.100.42',
      'x-real-ip': '203.0.113.1',
      'x-forwarded-for': '192.0.2.1, 203.0.113.2',
    })
    const vercelOnlyHeaders = new Headers({
      'x-vercel-forwarded-for': '198.51.100.42',
    })

    const previousVercel = process.env.VERCEL
    try {
      delete process.env.VERCEL
      assert.equal(clientIp(headers), '203.0.113.1')
      assert.equal(clientIp(vercelOnlyHeaders), 'unknown')
      assert.equal(clientIp(headers, 1, false), '203.0.113.1')

      process.env.VERCEL = '1'
      assert.equal(clientIp(headers), '198.51.100.42')
      assert.equal(clientIp(vercelOnlyHeaders), '198.51.100.42')
      // Even on Vercel, trustedProxyHops=0 ignores all proxy headers.
      assert.equal(clientIp(headers, 0), 'unknown')
    } finally {
      if (previousVercel === undefined) {
        delete process.env.VERCEL
      } else {
        process.env.VERCEL = previousVercel
      }
    }
  })

  it('prefers x-real-ip over spoofed leftmost x-forwarded-for', () => {
    for (let n = 1; n <= 5; n++) {
      const headers = new Headers({
        'x-real-ip': '203.0.113.1',
        'x-forwarded-for': `198.51.100.${n}, 203.0.113.1`,
      })
      assert.equal(clientIp(headers), '203.0.113.1')
    }
  })

  it('parses x-forwarded-for from the right using trustedProxyHops', () => {
    const singleProxy = new Headers({
      'x-forwarded-for': '198.51.100.1, 203.0.113.1',
    })
    assert.equal(clientIp(singleProxy, 1), '203.0.113.1')

    const twoProxies = new Headers({
      'x-forwarded-for': '198.51.100.1, 203.0.113.1, 10.0.0.5',
    })
    assert.equal(clientIp(twoProxies, 2), '203.0.113.1')

    // Fewer entries than configured hops clamps to index 0.
    const shortChain = new Headers({
      'x-forwarded-for': '203.0.113.1',
    })
    assert.equal(clientIp(shortChain, 2), '203.0.113.1')
  })

  it('ignores all proxy headers when trustedProxyHops is 0 or negative', () => {
    const headers = new Headers({
      'x-vercel-forwarded-for': '198.51.100.42',
      'x-real-ip': '203.0.113.11',
      'x-forwarded-for': '198.51.100.1, 203.0.113.1',
    })
    assert.equal(clientIp(headers, 0), 'unknown')
    assert.equal(clientIp(headers, 0, true), 'unknown')
    assert.equal(clientIp(headers, -1, true), 'unknown')
    assert.equal(clientIp(headers, Number.NaN, true), 'unknown')
  })

  it('treats empty or whitespace-only headers as missing and falls back to unknown', () => {
    assert.equal(clientIp(new Headers()), 'unknown')
    assert.equal(
      clientIp(
        new Headers({
          'x-vercel-forwarded-for': '   ',
          'x-real-ip': '',
          'x-forwarded-for': ' ,  , ',
        }),
        1,
        true,
      ),
      'unknown',
    )
    // Empty x-vercel-forwarded-for falls through to x-real-ip in Vercel mode.
    assert.equal(
      clientIp(
        new Headers({
          'x-vercel-forwarded-for': '  ',
          'x-real-ip': ' 203.0.113.9 ',
        }),
        1,
        true,
      ),
      '203.0.113.9',
    )
  })
})

describe('createRateLimiter', () => {
  it('allows up to maxPerWindow requests and blocks subsequent ones until window expires', () => {
    const limiter = createRateLimiter({
      windowMs: 1000,
      maxPerWindow: 20,
      maxKeys: 100,
    })
    const start = 10_000

    for (let i = 0; i < 20; i++) {
      assert.equal(limiter.overLimit('203.0.113.1', start + i), false)
    }
    // 21st request within the window is rate-limited.
    assert.equal(limiter.overLimit('203.0.113.1', start + 20), true)
    assert.equal(limiter.overLimit('203.0.113.1', start + 500), true)

    // After the earliest timestamp expires, a request is allowed again.
    assert.equal(limiter.overLimit('203.0.113.1', start + 1000), false)
    assert.equal(limiter.overLimit('203.0.113.1', start + 1000), true)
  })

  it('prevents rate-limit bypass when leftmost X-Forwarded-For is spoofed', () => {
    const limiter = createRateLimiter({
      windowMs: 5 * 60_000,
      maxPerWindow: 20,
    })
    const now = 1_000_000

    for (let i = 0; i < 20; i++) {
      const ip = clientIp(new Headers({ 'x-real-ip': '203.0.113.1' }))
      assert.equal(limiter.overLimit(ip, now), false)
    }
    assert.equal(
      limiter.overLimit(
        clientIp(new Headers({ 'x-real-ip': '203.0.113.1' })),
        now,
      ),
      true,
    )

    for (let n = 1; n <= 5; n++) {
      const spoofedWithRealIp = clientIp(
        new Headers({
          'x-real-ip': '203.0.113.1',
          'x-forwarded-for': `198.51.100.${n}, 203.0.113.1`,
        }),
      )
      assert.equal(limiter.overLimit(spoofedWithRealIp, now), true)

      const spoofedXffOnly = clientIp(
        new Headers({
          'x-forwarded-for': `198.51.100.${n}, 203.0.113.1`,
        }),
      )
      assert.equal(limiter.overLimit(spoofedXffOnly, now), true)
    }
  })

  it('prevents rate-limit bypass via spoofed proxy headers when trustedProxyHops is 0', () => {
    const limiter = createRateLimiter({
      windowMs: 5 * 60_000,
      maxPerWindow: 20,
    })
    const now = 1_000_000

    for (let i = 0; i < 20; i++) {
      assert.equal(limiter.overLimit(clientIp(new Headers(), 0), now), false)
    }
    assert.equal(limiter.overLimit(clientIp(new Headers(), 0), now), true)

    assert.equal(
      limiter.overLimit(
        clientIp(new Headers({ 'x-vercel-forwarded-for': '203.0.113.10' }), 0),
        now,
      ),
      true,
    )
    assert.equal(
      limiter.overLimit(
        clientIp(new Headers({ 'x-real-ip': '203.0.113.11' }), 0),
        now,
      ),
      true,
    )
    assert.equal(
      limiter.overLimit(
        clientIp(new Headers({ 'x-forwarded-for': '203.0.113.12' }), 0),
        now,
      ),
      true,
    )
  })

  it('enforces a strict maxKeys cap and preserves active keys via LRU order', () => {
    const limiter = createRateLimiter({
      windowMs: 60_000,
      maxPerWindow: 2,
      maxKeys: 3,
      pruneIntervalMs: 10_000,
    })
    const t0 = 100_000

    // Fill map with 3 keys: k1, k2, k3.
    assert.equal(limiter.overLimit('k1', t0), false)
    assert.equal(limiter.overLimit('k2', t0 + 1), false)
    assert.equal(limiter.overLimit('k3', t0 + 2), false)
    assert.equal(limiter.size(), 3)

    // Touch k1 again so k1 becomes most-recently-used and exhausts its limit.
    assert.equal(limiter.overLimit('k1', t0 + 3), false)
    assert.equal(limiter.overLimit('k1', t0 + 4), true)
    assert.equal(limiter.size(), 3)

    // Adding k4 should evict k2 (oldest), NOT k1.
    assert.equal(limiter.overLimit('k4', t0 + 5), false)
    assert.equal(limiter.size(), 3)

    // k1 must still be rate-limited.
    assert.equal(limiter.overLimit('k1', t0 + 6), true)

    // Flooding 50 distinct keys never exceeds maxKeys.
    for (let i = 0; i < 50; i++) {
      limiter.overLimit(`flood-${i}`, t0 + 10 + i)
      assert.ok(limiter.size() <= 3, `expected size <= 3, got ${limiter.size()}`)
    }
  })

  it('prunes expired entries after pruneIntervalMs before evicting live entries', () => {
    const limiter = createRateLimiter({
      windowMs: 1_000,
      maxPerWindow: 2,
      maxKeys: 2,
      pruneIntervalMs: 500,
    })

    // Insert k1 at t=0, k2 at t=800.
    assert.equal(limiter.overLimit('k1', 0), false)
    assert.equal(limiter.overLimit('k2', 800), false)
    assert.equal(limiter.overLimit('k2', 801), false)
    assert.equal(limiter.size(), 2)

    // At t=1100, k1 is expired (1100 - 0 >= 1000) while k2 is still active.
    // Adding k3 prunes k1 and keeps k2 (which remains at its limit).
    assert.equal(limiter.overLimit('k3', 1100), false)
    assert.equal(limiter.size(), 2)
    assert.equal(limiter.overLimit('k2', 1101), true)
  })
})

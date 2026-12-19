import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// Resolve extensionless relative TypeScript imports (e.g. `./pingyam`) in Node tests.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL))
      const tsPath = path.resolve(parentDir, `${specifier}.ts`)
      if (existsSync(tsPath)) {
        return nextResolve(`${specifier}.ts`, context)
      }
    }
    return nextResolve(specifier, context)
  },
})

const { applyTokenOverrides, loadToJyutping, overrideKey, tokenize } =
  await import('./convert.ts')
const { createJyutpingClient } = await import('./jyutpingWorker.ts')

const SAMPLE = '咁啱老世要求佢等陣要開會，剩低嘅嘢我會搞掂㗎喇。'

/**
 * Minimal in-memory Worker double for deterministic unit testing of message
 * ordering, failures, termination, and retries.
 */
class MockWorker {
  constructor(handler) {
    this.handler = handler
    this.listeners = new Map()
    this.terminated = false
    this.posted = []
  }

  addEventListener(type, listener) {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type, event) {
    if (this.terminated) return
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event)
    }
  }

  postMessage(message) {
    this.posted.push(message)
    this.handler(message, this)
  }

  terminate() {
    this.terminated = true
  }
}

describe('functional equivalence with synchronous tokenize()', () => {
  it('matches original tokenize() byte-for-byte across sample, simplified, traditional, punctuation, wordDict=false, and overrides', async () => {
    const engine = await loadToJyutping()

    const workerClient = createJyutpingClient({
      isWorkerSupported: () => true,
      createWorker: () =>
        new MockWorker((msg, worker) => {
          if (msg.type === 'warmup') {
            queueMicrotask(() => worker.emit('message', { data: { type: 'ready' } }))
            return
          }
          if (msg.type === 'tokenize') {
            const tokens = tokenize(msg.text, engine, msg.options)
            queueMicrotask(() =>
              worker.emit('message', {
                data: { type: 'result', id: msg.id, tokens },
              }),
            )
          }
        }),
    })

    const cases = [
      { name: 'SAMPLE', text: SAMPLE, useWordDictionary: true },
      { name: 'SAMPLE (wordDict=false)', text: SAMPLE, useWordDictionary: false },
      {
        name: 'Simplified Chinese',
        text: '简体中文广东话测试，银行行业音乐快乐。',
        useWordDictionary: true,
      },
      {
        name: 'Traditional Chinese',
        text: '繁體中文廣東話測試，銀行行業音樂快樂。',
        useWordDictionary: true,
      },
      {
        name: 'Non-Han punctuation & multiline',
        text: 'Hello, 世界!\n123 — 測試？',
        useWordDictionary: true,
      },
    ]

    for (const testCase of cases) {
      const expected = tokenize(testCase.text, engine, {
        useWordDictionary: testCase.useWordDictionary,
        userDict: [],
        overrides: {},
      })
      const actual = await workerClient.tokenize(testCase.text, {
        useWordDictionary: testCase.useWordDictionary,
        userDict: [],
        overrides: {},
      })
      assert.equal(actual.stale, false, testCase.name)
      assert.deepEqual(actual.tokens, expected, testCase.name)
    }

    // Manual overrides applied on the main thread match tokenize(..., { overrides }).
    const baseResult = await workerClient.tokenize(SAMPLE, {
      useWordDictionary: true,
      userDict: [],
      overrides: {},
    })
    const targetToken = baseResult.tokens.find(
      (token) => token.candidates.length > 1,
    )
    assert.ok(targetToken, 'SAMPLE should contain a multi-reading character')

    const altReading =
      targetToken.candidates.find((c) => c !== targetToken.jyutping) ??
      targetToken.candidates[0]
    const overrides = { [overrideKey(targetToken)]: altReading }

    const expectedWithOverride = tokenize(SAMPLE, engine, {
      useWordDictionary: true,
      userDict: [],
      overrides,
    })
    const snapshotBefore = structuredClone(baseResult.tokens)
    const actualWithOverride = applyTokenOverrides(baseResult.tokens, overrides)

    assert.deepEqual(actualWithOverride, expectedWithOverride)
    // Base tokens must remain unmutated so clearing overrides restores originals.
    assert.deepEqual(baseResult.tokens, snapshotBefore)
    assert.deepEqual(applyTokenOverrides(baseResult.tokens, {}), snapshotBefore)
  })
})

describe('race-condition handling', () => {
  it('marks an earlier slower response as stale when a newer request finishes first', async () => {
    const deferredResponses = new Map()
    const client = createJyutpingClient({
      isWorkerSupported: () => true,
      createWorker: () =>
        new MockWorker((msg, worker) => {
          if (msg.type === 'tokenize') {
            deferredResponses.set(msg.id, () => {
              worker.emit('message', {
                data: {
                  type: 'result',
                  id: msg.id,
                  tokens: [
                    {
                      char: msg.text,
                      offset: 0,
                      isHan: true,
                      jyutping: `reading${msg.id}`,
                      candidates: [`reading${msg.id}`],
                      source: 'auto',
                    },
                  ],
                },
              })
            })
          }
        }),
    })

    const opts = { useWordDictionary: true, userDict: [], overrides: {} }
    const req1 = client.tokenize('一', opts)
    const req2 = client.tokenize('二', opts)

    // Resolve request 2 first, then request 1 (simulating slower first request).
    deferredResponses.get(2)()
    const res2 = await req2

    deferredResponses.get(1)()
    const res1 = await req1

    assert.equal(res1.id, 1)
    assert.equal(res2.id, 2)
    assert.equal(res2.stale, false)
    assert.equal(res1.stale, true)

    // Verify a consumer keeping only non-stale responses keeps only the second result.
    let applied = null
    for (const res of [res2, res1]) {
      if (!res.stale) applied = res.tokens
    }
    assert.equal(applied?.[0]?.char, '二')
  })
})

describe('error recovery and retry', () => {
  it('terminates a failed worker and recovers cleanly on retry', async () => {
    const engine = await loadToJyutping()
    const workers = []
    let attempt = 0

    const client = createJyutpingClient({
      isWorkerSupported: () => true,
      createWorker: () => {
        attempt += 1
        const currentAttempt = attempt
        const worker = new MockWorker((msg, selfWorker) => {
          if (currentAttempt === 1) {
            queueMicrotask(() =>
              selfWorker.emit('error', { message: 'Network error loading worker' }),
            )
            return
          }
          if (msg.type === 'tokenize') {
            const tokens = tokenize(msg.text, engine, msg.options)
            queueMicrotask(() =>
              selfWorker.emit('message', {
                data: { type: 'result', id: msg.id, tokens },
              }),
            )
          }
        })
        workers.push(worker)
        return worker
      },
    })

    const opts = { useWordDictionary: true, userDict: [], overrides: {} }
    await assert.rejects(
      () => client.tokenize('香港', opts),
      /Network error loading worker/,
    )
    assert.equal(workers.length, 1)
    assert.equal(workers[0].terminated, true)
    assert.equal(client.isReady(), false)

    // Simulate clicking Retry: reset and re-request tokenization.
    client.reset()
    const recovered = await client.tokenize('香港', opts)
    assert.equal(workers.length, 2)
    assert.equal(recovered.stale, false)
    assert.equal(client.isReady(), true)
    assert.deepEqual(recovered.tokens, tokenize('香港', engine, opts))
  })
})

describe('main-thread fallback when Worker is unsupported', () => {
  it('falls back to loadToJyutping() and tokenize() synchronously when Worker is unavailable', async () => {
    const engine = await loadToJyutping()
    let workerCreated = false

    const client = createJyutpingClient({
      isWorkerSupported: () => false,
      createWorker: () => {
        workerCreated = true
        throw new Error('Should not create worker')
      },
      loadFallbackEngine: async () => engine,
    })

    assert.equal(client.isReady(), false)
    await client.warmup()
    assert.equal(client.isReady(), true)
    assert.equal(workerCreated, false)

    const opts = { useWordDictionary: true, userDict: [], overrides: {} }
    const result = await client.tokenize(SAMPLE, opts)
    assert.equal(result.stale, false)
    assert.deepEqual(result.tokens, tokenize(SAMPLE, engine, opts))
  })
})

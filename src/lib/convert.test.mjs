import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

// Allow Node's native TypeScript runner to resolve extensionless relative
// imports (e.g. `./pingyam`, `./schemes`) used by Next.js/bundler tsconfig.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z]+$/i.test(specifier)
    ) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
})

const ToJyutpingModule = await import('to-jyutping')
const ToJyutping = ToJyutpingModule.default ?? ToJyutpingModule

const {
  createIncrementalTokenizer,
  findLastSafeSplitIndex,
  respellTokens,
  tokenize,
} = await import('./convert.ts')

const { PINGYAM_COLUMNS } = await import('./schemes.ts')
const { clampCodePoints, createStreamCoalescer } = await import(
  './streamCoalescer.ts'
)

const __dirname = dirname(fileURLToPath(import.meta.url))
const schemeTables = new Map()
function loadSchemeTable(scheme) {
  if (scheme === 'jyutping') return null
  if (!schemeTables.has(scheme)) {
    schemeTables.set(
      scheme,
      JSON.parse(
        readFileSync(
          resolve(__dirname, `../../public/data/pingyam/${scheme}.json`),
          'utf8',
        ),
      ),
    )
  }
  return schemeTables.get(scheme)
}

const BASE_SENTENCES = [
  '咁啱老世要求佢等陣要開會，剩低嘅嘢我會搞掂㗎喇。',
  '佢去銀行辦事，行為好有禮貌，大家都覺得好方便！',
  '呢首音樂好聽又令人快樂，重覆聽幾次都覺得好重要。\n',
  '長大之後先知條路嘅長度同便宜無關，最緊要係開心🍜。',
  '古字測試𠀀𠂇同廣東話詞語：得閒飲茶、唔該晒、冇問題！\n',
]

/** Builds a Cantonese sample of at least `targetCodePoints` code points. */
function buildSample(targetCodePoints) {
  const chars = []
  let idx = 0
  while (chars.length < targetCodePoints) {
    chars.push(...Array.from(BASE_SENTENCES[idx % BASE_SENTENCES.length]))
    idx++
  }
  return chars.slice(0, targetCodePoints).join('')
}

/** Splits `text` into chunks of `chunkSize` Unicode code points. */
function chunkByCodePoints(text, chunkSize) {
  const cps = Array.from(text)
  const chunks = []
  for (let i = 0; i < cps.length; i += chunkSize) {
    chunks.push(cps.slice(i, i + chunkSize).join(''))
  }
  return chunks
}

describe('findLastSafeSplitIndex', () => {
  it('returns 0 for pure Han runs including surrogate-pair Extension B ideographs', () => {
    assert.equal(findLastSafeSplitIndex(''), 0)
    assert.equal(findLastSafeSplitIndex('廣東話銀行行為'), 0)
    assert.equal(findLastSafeSplitIndex('測試𠀀𠂇字'), 0)
  })

  it('splits immediately after the last non-Han delimiter including emoji surrogate pairs', () => {
    assert.equal(findLastSafeSplitIndex('咁啱老世，等陣'), '咁啱老世，'.length)
    assert.equal(findLastSafeSplitIndex('第一行\n第二行'), '第一行\n'.length)
    assert.equal(findLastSafeSplitIndex('開心🍜好味'), '開心🍜'.length)
    assert.equal(findLastSafeSplitIndex('完成。'), '完成。'.length)
  })
})

describe('createIncrementalTokenizer', () => {
  for (const size of [500, 1000, 2000]) {
    for (const useWordDictionary of [true, false]) {
      it(`matches single-pass tokenize + respellTokens at ${size} chars (useWordDictionary=${useWordDictionary})`, () => {
        const sample = buildSample(size)
        const chunks = chunkByCodePoints(sample, 4)
        const options = { useWordDictionary, userDict: [], overrides: {} }

        const incremental = createIncrementalTokenizer()
        let accumulated = ''
        for (const chunk of chunks) {
          accumulated += chunk
          incremental.update(accumulated, ToJyutping, options, 'jyutping', null)
        }
        const finalIncremental = incremental.finalize(
          accumulated,
          ToJyutping,
          options,
          'jyutping',
          null,
        )

        const expectedTokens = tokenize(sample, ToJyutping, options)
        const expectedPieces = respellTokens(expectedTokens, 'jyutping', null)

        assert.deepEqual(finalIncremental.tokens, expectedTokens)
        assert.deepEqual(finalIncremental.pieces, expectedPieces)
      })
    }
  }

  it('matches single-pass output across all 11 romanization schemes', () => {
    const sample = buildSample(500)
    const chunks = chunkByCodePoints(sample, 4)
    const options = { useWordDictionary: true, userDict: [], overrides: {} }
    const expectedTokens = tokenize(sample, ToJyutping, options)

    for (const scheme of PINGYAM_COLUMNS) {
      const table = loadSchemeTable(scheme)
      const incremental = createIncrementalTokenizer()
      let accumulated = ''
      for (const chunk of chunks) {
        accumulated += chunk
        incremental.update(accumulated, ToJyutping, options, scheme, table)
      }
      const result = incremental.finalize(
        accumulated,
        ToJyutping,
        options,
        scheme,
        table,
      )
      const expectedPieces = respellTokens(expectedTokens, scheme, table)

      assert.deepEqual(result.tokens, expectedTokens)
      assert.deepEqual(result.pieces, expectedPieces)
    }
  })

  it('preserves exact word disambiguation for unbroken Han runs split across chunks', () => {
    const unbroken = '銀行行為重要重覆音樂快樂長度長大方便便宜咁啱老世要求佢等陣要開會剩低嘅嘢我會搞掂㗎喇'
    const chunks = chunkByCodePoints(unbroken, 4)
    const options = { useWordDictionary: true, userDict: [], overrides: {} }

    const incremental = createIncrementalTokenizer()
    let accumulated = ''
    for (const chunk of chunks) {
      accumulated += chunk
      incremental.update(accumulated, ToJyutping, options, 'jyutping', null)
    }
    const result = incremental.finalize(
      accumulated,
      ToJyutping,
      options,
      'jyutping',
      null,
    )

    const expectedTokens = tokenize(unbroken, ToJyutping, options)
    const expectedPieces = respellTokens(expectedTokens, 'jyutping', null)
    assert.deepEqual(result.tokens, expectedTokens)
    assert.deepEqual(result.pieces, expectedPieces)
  })

  it('handles mid-stream scheme changes and useWordDictionary toggles accurately', () => {
    const sample = buildSample(300)
    const chunks = chunkByCodePoints(sample, 4)
    const incremental = createIncrementalTokenizer()

    let accumulated = ''
    for (let i = 0; i < chunks.length; i++) {
      accumulated += chunks[i]
      const useWordDictionary = i >= Math.floor(chunks.length / 2)
      const scheme = i >= Math.floor(chunks.length / 3) ? 'yale-dia' : 'jyutping'
      const table = loadSchemeTable(scheme)
      incremental.update(
        accumulated,
        ToJyutping,
        { useWordDictionary, userDict: [], overrides: {} },
        scheme,
        table,
      )
    }

    const finalOptions = { useWordDictionary: true, userDict: [], overrides: {} }
    const yaleTable = loadSchemeTable('yale-dia')
    const result = incremental.finalize(
      accumulated,
      ToJyutping,
      finalOptions,
      'yale-dia',
      yaleTable,
    )
    const expectedTokens = tokenize(sample, ToJyutping, finalOptions)
    const expectedPieces = respellTokens(expectedTokens, 'yale-dia', yaleTable)
    assert.deepEqual(result.tokens, expectedTokens)
    assert.deepEqual(result.pieces, expectedPieces)
  })

  it('regression guard: processes O(N) cumulative characters during a 2,000-char coalesced stream', () => {
    const sample = buildSample(2000)
    const chunks = chunkByCodePoints(sample, 4)
    const options = { useWordDictionary: true, userDict: [], overrides: {} }

    let cumulativeListChars = 0
    let cumulativeCandChars = 0
    const countingEngine = {
      getJyutpingList(text) {
        cumulativeListChars += Array.from(text).length
        return ToJyutping.getJyutpingList(text)
      },
      getJyutpingCandidates(text) {
        cumulativeCandChars += Array.from(text).length
        return ToJyutping.getJyutpingCandidates(text)
      },
    }

    // Replay 4-char chunks through the coalescer (batching every 5 chunks as a
    // ~50 ms window) and incremental tokenizer.
    const incremental = createIncrementalTokenizer()
    let pendingCb = null
    const coalescer = createStreamCoalescer(
      (partial) => {
        incremental.update(partial, countingEngine, options, 'jyutping', null)
      },
      {
        intervalMs: 50,
        schedule(cb) {
          pendingCb = cb
          return 1
        },
        cancel() {
          pendingCb = null
        },
      },
    )

    let accumulated = ''
    for (let i = 0; i < chunks.length; i++) {
      accumulated += chunks[i]
      coalescer.push(accumulated)
      if ((i + 1) % 5 === 0 && pendingCb) {
        const cb = pendingCb
        pendingCb = null
        cb()
      }
    }
    coalescer.cancel()
    const result = incremental.finalize(
      accumulated,
      countingEngine,
      options,
      'jyutping',
      null,
    )

    const expectedTokens = tokenize(sample, ToJyutping, options)
    assert.deepEqual(result.tokens, expectedTokens)
    assert.ok(
      cumulativeListChars <= 2000 * 2,
      `expected cumulative tokenized chars <= 4000 (2x single pass), got ${cumulativeListChars}`,
    )
    assert.equal(cumulativeCandChars, cumulativeListChars)
  })
})

describe('createStreamCoalescer', () => {
  it('coalesces rapid pushes into a single flush and flushes immediately on flush()', () => {
    const flushed = []
    let scheduled = null
    let cancelledCount = 0

    const coalescer = createStreamCoalescer((value) => flushed.push(value), {
      intervalMs: 50,
      schedule(cb) {
        scheduled = cb
        return 42
      },
      cancel() {
        scheduled = null
        cancelledCount++
      },
    })

    coalescer.push('咁')
    coalescer.push('咁啱')
    coalescer.push('咁啱老世')
    assert.equal(coalescer.isPending(), true)
    assert.deepEqual(flushed, [])

    // Trigger scheduled flush: only latest value is delivered once.
    const cb = scheduled
    scheduled = null
    cb()
    assert.deepEqual(flushed, ['咁啱老世'])
    assert.equal(coalescer.isPending(), false)

    // Queue another chunk and flush immediately (e.g. stream end).
    coalescer.push('咁啱老世要求')
    assert.equal(coalescer.isPending(), true)
    coalescer.flush()
    assert.deepEqual(flushed, ['咁啱老世', '咁啱老世要求'])
    assert.equal(coalescer.isPending(), false)
    assert.equal(cancelledCount, 1)
  })

  it('cancels pending flushes immediately so stale chunks never overwrite state after abort/undo/clear/unmount', () => {
    const flushed = []
    let scheduled = null
    let cancelled = false

    const coalescer = createStreamCoalescer((value) => flushed.push(value), {
      intervalMs: 50,
      schedule(cb) {
        scheduled = cb
        cancelled = false
        return 7
      },
      cancel() {
        scheduled = null
        cancelled = true
      },
    })

    coalescer.push('stale partial chunk')
    assert.equal(coalescer.isPending(), true)

    // User clicks Undo / Clear / Sample or component unmounts.
    const staleCallback = scheduled
    coalescer.cancel()
    assert.equal(cancelled, true)
    assert.equal(coalescer.isPending(), false)

    // Even if an already-queued timer callback somehow invoked, it is a no-op.
    staleCallback?.()
    coalescer.flush()
    assert.deepEqual(flushed, [])
  })
})

describe('clampCodePoints', () => {
  it('counts code points and clamps without splitting surrogate pairs', () => {
    const text = '你好🍜𠀀世界'
    assert.deepEqual(clampCodePoints(text, 10), {
      count: 6,
      overLimit: false,
      clamped: text,
    })
    assert.deepEqual(clampCodePoints(text, 4), {
      count: 6,
      overLimit: true,
      clamped: '你好🍜𠀀',
    })
    assert.deepEqual(clampCodePoints('', 5000), {
      count: 0,
      overLimit: false,
      clamped: '',
    })
  })
})

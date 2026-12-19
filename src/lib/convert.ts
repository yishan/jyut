import type { SchemeId } from './schemes'
import { respell, type PingyamTable } from './pingyam'
import type { DictEntry } from './userDict'

export type ReadingSource = 'auto' | 'word' | 'user' | 'manual'

/** Han script, including the extension blocks and compatibility ideographs. */
const HAN = /\p{Script=Han}/u

export interface Token {
  /** The original character (a single code point). */
  char: string
  /** Code-unit offset of the character in the source text. */
  offset: number
  /**
   * True for Han characters, whether or not a reading was found — a Han
   * character with no reading is a conversion failure worth marking, while a
   * comma simply has nothing to convert.
   */
  isHan: boolean
  /** Chosen Jyutping reading, or null when there is none. */
  jyutping: string | null
  /** Every reading on record, most common first. */
  candidates: string[]
  source: ReadingSource
}

export interface TokenizeOptions {
  /** Use word-level segmentation to disambiguate 多音字 (recommended). */
  useWordDictionary: boolean
  userDict: DictEntry[]
  /** Manual per-character choices, keyed by `${offset}:${char}`. */
  overrides: Record<string, string>
}

export const overrideKey = (token: Pick<Token, 'offset' | 'char'>) =>
  `${token.offset}:${token.char}`

/** The slice of `to-jyutping` this app uses. */
export interface JyutpingEngine {
  getJyutpingList(text: string): [string, string | null][]
  getJyutpingCandidates(text: string): [string, string[]][]
}

let modulePromise: Promise<JyutpingEngine> | null = null

/** Loads the ~1.2 MB pronunciation dictionary lazily, once. */
export function loadToJyutping(): Promise<JyutpingEngine> {
  modulePromise ??= import('to-jyutping')
    .then((module) => (module.default ?? module) as JyutpingEngine)
    .catch((error) => {
      // Forget the failure so a retry fetches again instead of replaying it.
      modulePromise = null
      throw error
    })
  return modulePromise
}

export function tokenize(
  text: string,
  toJyutping: JyutpingEngine,
  options: TokenizeOptions,
  baseOffset = 0,
): Token[] {
  if (!text) return []

  // Both calls return one entry per code point, aligned with each other and
  // with the input string, which is what lets us zip them by index.
  const contextual = toJyutping.getJyutpingList(text)
  const candidates = toJyutping.getJyutpingCandidates(text)

  const tokens: Token[] = []
  let offset = baseOffset

  for (let i = 0; i < contextual.length; i++) {
    const char = contextual[i][0]
    const wordReading = contextual[i][1]
    const charCandidates = candidates[i]?.[1] ?? []
    const isHan = HAN.test(char)

    const jyutping = options.useWordDictionary
      ? wordReading
      : (charCandidates[0] ?? null)

    tokens.push({
      char,
      offset,
      isHan,
      jyutping,
      candidates: charCandidates,
      // A word-dictionary reading that overrides the most common single-character
      // reading is worth surfacing in the UI.
      source:
        options.useWordDictionary &&
        wordReading !== null &&
        charCandidates[0] !== undefined &&
        wordReading !== charCandidates[0]
          ? 'word'
          : 'auto',
    })

    offset += char.length
  }

  applyUserDict(tokens, options.userDict)
  applyOverrides(tokens, options.overrides)

  return tokens
}

/**
 * Returns the UTF-16 code-unit index immediately after the last non-Han code
 * point in `text`, or `0` if every code point in `text` is Han.
 *
 * `to-jyutping` trie matching only traverses Han characters, so splitting
 * immediately after a non-Han delimiter (punctuation, whitespace, newlines,
 * ASCII, emoji, etc.) guarantees word-dictionary lookups never cross the
 * boundary. Scans backwards while preserving UTF-16 surrogate pairs.
 */
export function findLastSafeSplitIndex(text: string): number {
  let i = text.length
  while (i > 0) {
    const low = text.charCodeAt(i - 1)
    let charStart = i - 1
    if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
      const high = text.charCodeAt(i - 2)
      if (high >= 0xd800 && high <= 0xdbff) {
        charStart = i - 2
      }
    }
    const ch = text.slice(charStart, i)
    if (!HAN.test(ch)) {
      return i
    }
    i = charStart
  }
  return 0
}

export interface IncrementalResult {
  tokens: Token[]
  pieces: Piece[]
}

export interface IncrementalTokenizer {
  /**
   * Advances the streaming buffer to `text`. Completed prefix segments ending
   * at a non-Han delimiter are tokenized and respelled once; only the
   * uncommitted trailing segment is re-processed.
   */
  update(
    text: string,
    toJyutping: JyutpingEngine,
    options: TokenizeOptions,
    scheme: SchemeId,
    table: PingyamTable | null,
  ): IncrementalResult
  /**
   * Tokenizes any remaining uncommitted trailing segment, returns the final
   * `Token[]` and `Piece[]`, and resets all internal streaming buffers.
   */
  finalize(
    text: string,
    toJyutping: JyutpingEngine,
    options: TokenizeOptions,
    scheme: SchemeId,
    table: PingyamTable | null,
  ): IncrementalResult
  /** Clears all committed and trailing buffers. */
  reset(): void
}

/**
 * Creates a stateful incremental tokenizer for monotonically growing text
 * streams. Preserves exact `Token[]` and `Piece[]` equivalence with a single
 * full-text `tokenize` + `respellTokens` pass while reducing cumulative
 * streaming work from O(N^2) to O(N).
 */
export function createIncrementalTokenizer(): IncrementalTokenizer {
  let committedText = ''
  let committedTokens: Token[] = []
  let committedPieces: Piece[] = []

  let tailText = ''
  let tailTokens: Token[] = []
  let tailPieces: Piece[] = []

  let lastEngine: JyutpingEngine | null = null
  let lastUseWordDictionary: boolean | null = null
  let lastOverrides: Record<string, string> | null = null
  let lastScheme: SchemeId | null = null
  let lastTable: PingyamTable | null = null
  let lastResult: IncrementalResult | null = null

  const reset = () => {
    committedText = ''
    committedTokens = []
    committedPieces = []
    tailText = ''
    tailTokens = []
    tailPieces = []
    lastEngine = null
    lastUseWordDictionary = null
    lastOverrides = null
    lastScheme = null
    lastTable = null
    lastResult = null
  }

  const update = (
    text: string,
    toJyutping: JyutpingEngine,
    options: TokenizeOptions,
    scheme: SchemeId,
    table: PingyamTable | null,
  ): IncrementalResult => {
    // If a custom user dictionary is supplied, an entry could theoretically
    // span a non-Han character; fall back to full tokenization for safety.
    if (options.userDict.length > 0) {
      reset()
      const tokens = tokenize(text, toJyutping, options)
      const pieces = respellTokens(tokens, scheme, table)
      return { tokens, pieces }
    }

    const hasOverrides = Object.keys(options.overrides).length > 0
    const lastHadOverrides =
      lastOverrides !== null && Object.keys(lastOverrides).length > 0
    const overridesChanged =
      hasOverrides !== lastHadOverrides ||
      (hasOverrides && lastOverrides !== options.overrides)

    const tokenizeConfigChanged =
      lastEngine !== toJyutping ||
      lastUseWordDictionary !== options.useWordDictionary ||
      overridesChanged

    const respellConfigChanged = lastScheme !== scheme || lastTable !== table

    if (
      lastResult !== null &&
      !tokenizeConfigChanged &&
      !respellConfigChanged &&
      text.length === committedText.length + tailText.length &&
      text.startsWith(committedText) &&
      text.endsWith(tailText)
    ) {
      return lastResult
    }

    if (tokenizeConfigChanged || !text.startsWith(committedText)) {
      committedText = ''
      committedTokens = []
      committedPieces = []
      tailText = ''
      tailTokens = []
      tailPieces = []
    } else if (respellConfigChanged && committedTokens.length > 0) {
      committedPieces = respellTokens(committedTokens, scheme, table)
    }

    const uncommitted = text.slice(committedText.length)
    const splitAt = findLastSafeSplitIndex(uncommitted)

    if (splitAt > 0) {
      const newlyCommitted = uncommitted.slice(0, splitAt)
      const newTokens = tokenize(
        newlyCommitted,
        toJyutping,
        options,
        committedText.length,
      )
      const newPieces = respellTokens(newTokens, scheme, table)
      for (let i = 0; i < newTokens.length; i++) {
        committedTokens.push(newTokens[i])
        committedPieces.push(newPieces[i])
      }
      committedText += newlyCommitted
      tailText = uncommitted.slice(splitAt)
    } else {
      tailText = uncommitted
    }

    if (tailText) {
      tailTokens = tokenize(tailText, toJyutping, options, committedText.length)
      tailPieces = respellTokens(tailTokens, scheme, table)
    } else {
      tailTokens = []
      tailPieces = []
    }

    const tokens =
      tailTokens.length === 0
        ? committedTokens.slice()
        : committedTokens.concat(tailTokens)
    const pieces =
      tailPieces.length === 0
        ? committedPieces.slice()
        : committedPieces.concat(tailPieces)

    lastEngine = toJyutping
    lastUseWordDictionary = options.useWordDictionary
    lastOverrides = options.overrides
    lastScheme = scheme
    lastTable = table
    lastResult = { tokens, pieces }

    return lastResult
  }

  const finalize = (
    text: string,
    toJyutping: JyutpingEngine,
    options: TokenizeOptions,
    scheme: SchemeId,
    table: PingyamTable | null,
  ): IncrementalResult => {
    const result = update(text, toJyutping, options, scheme, table)
    reset()
    return result
  }

  return { update, finalize, reset }
}

/**
 * Pins readings for words listed in the user's dictionary. Scanning left to
 * right and preferring the earliest matching entry gives the documented
 * "entries at the top of the list win" behaviour.
 */
function applyUserDict(tokens: Token[], entries: DictEntry[]) {
  if (entries.length === 0) return

  for (let i = 0; i < tokens.length; i++) {
    for (const entry of entries) {
      const word = Array.from(entry.word)
      if (i + word.length > tokens.length) continue

      let matches = true
      for (let k = 0; k < word.length; k++) {
        if (tokens[i + k].char !== word[k]) {
          matches = false
          break
        }
      }
      if (!matches) continue

      for (let k = 0; k < word.length; k++) {
        tokens[i + k].jyutping = entry.readings[k]
        tokens[i + k].source = 'user'
        // A user reading is always offered as a candidate so the picker can
        // show it as the selected one.
        if (!tokens[i + k].candidates.includes(entry.readings[k])) {
          tokens[i + k].candidates = [
            entry.readings[k],
            ...tokens[i + k].candidates,
          ]
        }
      }
      // Skip past the word we just pinned; an entry cannot overlap itself.
      i += word.length - 1
      break
    }
  }
}

function applyOverrides(tokens: Token[], overrides: Record<string, string>) {
  if (Object.keys(overrides).length === 0) return
  for (const token of tokens) {
    const reading = overrides[overrideKey(token)]
    if (reading === undefined) continue
    token.jyutping = reading
    token.source = 'manual'
  }
}

export interface Piece extends Token {
  /** The reading spelt in the selected scheme, or null when unavailable. */
  phonetic: string | null
  /** True when a reading exists but the scheme has no spelling for it. */
  unmapped: boolean
}

/** Spells every token's reading in the requested scheme. */
export function respellTokens(
  tokens: Token[],
  scheme: SchemeId,
  table: PingyamTable | null,
): Piece[] {
  return tokens.map((token) => {
    if (token.jyutping === null) {
      return { ...token, phonetic: null, unmapped: false }
    }
    const { text, ok } = respell(token.jyutping, scheme, table)
    return { ...token, phonetic: text, unmapped: !ok }
  })
}

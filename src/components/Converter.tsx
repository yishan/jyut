'use client'

import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import {
  createIncrementalTokenizer,
  loadToJyutping,
  respellTokens,
  tokenize,
  type IncrementalTokenizer,
  type Piece,
  type Token,
} from '@/lib/convert'
import {
  clampCodePoints,
  createStreamCoalescer,
  type StreamCoalescer,
} from '@/lib/streamCoalescer'
import type { DictEntry } from '@/lib/userDict'
import { loadPingyam, type SchemeTable } from '@/lib/pingyam'
import { DEFAULT_SCHEME, type SchemeId } from '@/lib/schemes'
import { DEFAULT_FORMAT, toPlainText, type FormatOptions } from '@/lib/format'
import { useI18n, type StringKey } from '@/lib/i18n'
import {
  streamTranslation,
  TranslateFailure,
  type FinishReason,
} from '@/lib/translate'
import { TRANSLATE_MAX_CHARS } from '@/lib/cantonesePrompt'
import { usePersisted } from '@/lib/usePersisted'
import { useSpeech } from '@/lib/tts'
import { Header } from './Header'
import { ResultView } from './ResultView'
import { LayoutPicker, SettingsPanel } from './SettingsPanel'
import { Button, Card, SectionLabel, SwapLabel } from './ui'

const MAX_CHARS = 5000
const STREAM_FLUSH_MS = 50
const EMPTY_USER_DICT: DictEntry[] = []
const EMPTY_OVERRIDES: Record<string, string> = {}
const SAMPLE = '咁啱老世要求佢等陣要開會，剩低嘅嘢我會搞掂㗎喇。'

/** Failures worth explaining specifically; everything else gets one message. */
const SPECIFIC_ERRORS = new Set<StringKey>([
  'translate.err.translate_unconfigured',
  'translate.err.rate_limited',
  'translate.err.too_long',
])

const FINISH_WARNING: Record<Exclude<FinishReason, 'stop'>, StringKey> = {
  length: 'translate.warn.truncated',
  incomplete: 'translate.warn.truncated',
  content_filter: 'translate.warn.filtered',
}

type Engine = Awaited<ReturnType<typeof loadToJyutping>>

interface StreamSnapshot {
  text: string
  pieces: Piece[]
  engine: Engine
  useWordDictionary: boolean
  scheme: SchemeId
  table: SchemeTable | null
}

export function Converter() {
  const { t } = useI18n()

  const [text, setText] = useState('')
  const [scheme, setScheme] = usePersisted<SchemeId>('jyut.scheme', DEFAULT_SCHEME)
  const [format, setFormat] = usePersisted<FormatOptions>('jyut.format', DEFAULT_FORMAT)
  const [useWordDictionary, setUseWordDictionary] = usePersisted('jyut.wordDict', true)
  const [overrides, setOverrides] = useState<Record<string, string>>({})
  const [copied, setCopied] = useState(false)

  const [translating, setTranslating] = useState(false)
  const [translateError, setTranslateError] = useState<StringKey | null>(null)
  const [translateWarning, setTranslateWarning] = useState<StringKey | null>(null)
  // Holds the pre-rewrite text so a bad rewrite is one click away from undone.
  const [original, setOriginal] = useState<string | null>(null)
  const abortTranslate = useRef<AbortController | null>(null)
  const streamCoalescerRef = useRef<StreamCoalescer<string> | null>(null)
  const streamTokenizerRef = useRef<IncrementalTokenizer | null>(null)
  const [streamSnapshot, setStreamSnapshot] = useState<StreamSnapshot | null>(null)

  const [engine, setEngine] = useState<Engine | null>(null)
  const [tables, setTables] = useState<Partial<Record<SchemeId, SchemeTable>>>({})
  const [engineFailed, setEngineFailed] = useState(false)
  const [failedSchemes, setFailedSchemes] = useState<
    Partial<Record<SchemeId, boolean>>
  >({})
  // Bumping this re-runs the loaders after a failure.
  const [loadAttempt, setLoadAttempt] = useState(0)
  const speech = useSpeech()

  const activeTable = scheme === 'jyutping' ? null : (tables[scheme] ?? null)
  const tableFailed = scheme !== 'jyutping' && Boolean(failedSchemes[scheme])

  useEffect(() => {
    if (engine) return
    let cancelled = false
    loadToJyutping().then(
      (module) => {
        if (!cancelled) setEngine(() => module)
      },
      () => {
        if (!cancelled) setEngineFailed(true)
      },
    )
    return () => {
      cancelled = true
    }
  }, [engine, loadAttempt])

  // Only fetch a scheme's lookup map once that scheme is actually selected.
  useEffect(() => {
    if (scheme === 'jyutping' || activeTable || tableFailed) return
    let cancelled = false
    loadPingyam(scheme).then(
      (loaded) => {
        if (!cancelled) {
          setTables((current) => ({ ...current, [scheme]: loaded }))
        }
      },
      () => {
        if (!cancelled) {
          setFailedSchemes((current) => ({ ...current, [scheme]: true }))
        }
      },
    )
    return () => {
      cancelled = true
    }
  }, [scheme, activeTable, tableFailed, loadAttempt])

  const retryLoad = () => {
    setEngineFailed(false)
    setFailedSchemes((current) => {
      if (!current[scheme]) return current
      const next = { ...current }
      delete next[scheme]
      return next
    })
    setLoadAttempt((n) => n + 1)
  }

  // Until the scheme's table arrives every reading would render in Jyutping and
  // be counted as "no spelling in this scheme", so treat that as still loading.
  const schemeReady = scheme === 'jyutping' || activeTable !== null
  const ready = engine !== null && schemeReady
  const loadFailed = engineFailed || tableFailed

  const streamConfigRef = useRef({
    engine,
    useWordDictionary,
    scheme,
    table: activeTable,
  })
  useEffect(() => {
    streamConfigRef.current = {
      engine,
      useWordDictionary,
      scheme,
      table: activeTable,
    }
  }, [engine, useWordDictionary, scheme, activeTable])

  const { count: charCount, overLimit, clamped } = useMemo(
    () => clampCodePoints(text, MAX_CHARS),
    [text],
  )
  const deferred = useDeferredValue(clamped)

  const streamSnapshotMatches =
    streamSnapshot !== null &&
    streamSnapshot.text === clamped &&
    streamSnapshot.engine === engine &&
    streamSnapshot.useWordDictionary === useWordDictionary &&
    streamSnapshot.scheme === scheme &&
    streamSnapshot.table === activeTable &&
    Object.keys(overrides).length === 0

  const tokens = useMemo<Token[]>(() => {
    if (!engine || streamSnapshotMatches) return []
    return tokenize(deferred, engine, {
      useWordDictionary,
      // The custom-dictionary editor is hidden from the UI, so nothing feeds
      // this. `parseUserDict` and the panel are kept for when it comes back.
      userDict: EMPTY_USER_DICT,
      overrides,
    })
  }, [engine, deferred, useWordDictionary, overrides, streamSnapshotMatches])

  const fullPieces = useMemo(
    () => (streamSnapshotMatches ? [] : respellTokens(tokens, scheme, activeTable)),
    [tokens, scheme, activeTable, streamSnapshotMatches],
  )

  const pieces = streamSnapshotMatches ? streamSnapshot.pieces : fullPieces

  const unmapped = useMemo(
    () => (ready ? pieces.filter((piece) => piece.unmapped).length : 0),
    [pieces, ready],
  )
  const overrideCount = Object.keys(overrides).length

  const pick = (key: string, reading: string | null) => {
    setStreamSnapshot(null)
    setOverrides((current) => {
      const next = { ...current }
      if (reading === null) delete next[key]
      else next[key] = reading
      return next
    })
  }

  const copy = async () => {
    const output = toPlainText(pieces, format)
    if (!output) return
    try {
      await navigator.clipboard.writeText(output)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard permission denied — nothing useful to do but stay quiet.
    }
  }

  const patchFormat = (patch: Partial<FormatOptions>) =>
    setFormat((current) => ({ ...current, ...patch }))

  // Abandon an in-flight rewrite and cancel any pending flush if the component goes away.
  useEffect(
    () => () => {
      streamCoalescerRef.current?.cancel()
      streamCoalescerRef.current = null
      streamTokenizerRef.current?.reset()
      streamTokenizerRef.current = null
      abortTranslate.current?.abort()
    },
    [],
  )

  /**
   * Stops an in-flight rewrite. Every action that replaces the text (Clear,
   * Sample, Undo) has to call this first, or the stream keeps writing into the
   * textarea and silently undoes what the user just did.
   */
  const cancelTranslate = () => {
    streamCoalescerRef.current?.cancel()
    streamCoalescerRef.current = null
    streamTokenizerRef.current?.reset()
    streamTokenizerRef.current = null
    setStreamSnapshot(null)
    abortTranslate.current?.abort()
    abortTranslate.current = null
    setTranslating(false)
  }

  const resetTranslateState = () => {
    setOriginal(null)
    setTranslateError(null)
    setTranslateWarning(null)
  }

  const translate = async () => {
    const before = text
    const source = before.trim()
    if (!source || translating) return

    const controller = new AbortController()
    const tokenizer = createIncrementalTokenizer()
    abortTranslate.current = controller
    streamTokenizerRef.current = tokenizer

    setTranslating(true)
    setTranslateError(null)
    setTranslateWarning(null)
    setOriginal(before)
    setOverrides({})
    setStreamSnapshot(null)
    // Streaming straight into the textarea means the annotation below rebuilds
    // as the rewrite arrives, rather than jumping at the end.
    setText('')

    const applyStreamText = (partial: string, finalize = false) => {
      const { clamped: nextClamped } = clampCodePoints(partial, MAX_CHARS)
      setText(partial)
      const cfg = streamConfigRef.current
      if (!cfg.engine) return
      const opts = {
        useWordDictionary: cfg.useWordDictionary,
        userDict: EMPTY_USER_DICT,
        overrides: EMPTY_OVERRIDES,
      }
      const { pieces: nextPieces } = finalize
        ? tokenizer.finalize(nextClamped, cfg.engine, opts, cfg.scheme, cfg.table)
        : tokenizer.update(nextClamped, cfg.engine, opts, cfg.scheme, cfg.table)
      setStreamSnapshot({
        text: nextClamped,
        pieces: nextPieces,
        engine: cfg.engine,
        useWordDictionary: cfg.useWordDictionary,
        scheme: cfg.scheme,
        table: cfg.table,
      })
    }

    const coalescer = createStreamCoalescer<string>(
      (partial) => {
        if (!controller.signal.aborted) applyStreamText(partial, false)
      },
      { intervalMs: STREAM_FLUSH_MS },
    )
    streamCoalescerRef.current = coalescer

    const restore = (error: StringKey) => {
      setStreamSnapshot(null)
      setText(before)
      setOriginal(null)
      setTranslateError(error)
    }

    try {
      const result = await streamTranslation(
        source,
        // Coalesce incoming chunks on a bounded interval; the signal check
        // stops a late chunk from scheduling after cancellation.
        (partial) => {
          if (!controller.signal.aborted) coalescer.push(partial)
        },
        controller.signal,
      )
      coalescer.cancel()
      if (controller.signal.aborted) return

      if (!result.text.trim()) {
        tokenizer.reset()
        restore('translate.err.empty_result')
      } else {
        applyStreamText(result.text, true)
        if (result.finish !== 'stop') {
          setTranslateWarning(FINISH_WARNING[result.finish])
        }
      }
    } catch (error) {
      coalescer.cancel()
      tokenizer.reset()
      if (controller.signal.aborted || (error as Error).name === 'AbortError') return
      const code = error instanceof TranslateFailure ? error.code : 'upstream_error'
      const key = `translate.err.${code}` as StringKey
      restore(SPECIFIC_ERRORS.has(key) ? key : 'translate.err.generic')
    } finally {
      // A cancelled run must not flip the flag back if a newer run owns it.
      if (abortTranslate.current === controller) {
        streamCoalescerRef.current?.cancel()
        streamCoalescerRef.current = null
        streamTokenizerRef.current = null
        abortTranslate.current = null
        setTranslating(false)
      }
    }
  }

  /** Also works mid-stream: it doubles as "stop and put my text back". */
  const undoTranslate = () => {
    if (original === null) return
    cancelTranslate()
    setText(original)
    setOverrides({})
    resetTranslateState()
  }

  const loadSample = () => {
    cancelTranslate()
    setText(SAMPLE)
    setOverrides({})
    resetTranslateState()
  }

  const clearInput = () => {
    cancelTranslate()
    setText('')
    setOverrides({})
    resetTranslateState()
  }

  const editInput = (value: string) => {
    setStreamSnapshot(null)
    setText(value)
    // An override is keyed `${offset}:${char}`; once an edit moves that
    // character, the key would otherwise re-attach to whatever lands there next.
    setOverrides((current) => {
      const stale = Object.keys(current).filter((key) => {
        const split = key.indexOf(':')
        return !value.startsWith(key.slice(split + 1), Number(key.slice(0, split)))
      })
      if (stale.length === 0) return current
      const next = { ...current }
      for (const key of stale) delete next[key]
      return next
    })
    // Undo means "revert the rewrite". Once the user edits by hand, reverting
    // would throw their edits away, so the offer goes.
    if (original !== null) resetTranslateState()
  }

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-8 sm:px-6 sm:py-12">
      <Header />

      <p className="max-w-3xl text-sm leading-relaxed text-[var(--text-secondary)]">
        {t('app.intro')}
      </p>

      <Card className="p-5">
        {/* Wraps on narrow screens: the English labels don't fit on one row at 375px. */}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <SectionLabel>
            <label htmlFor="source-text" className="cursor-text">
              {t('input.label')}
            </label>
          </SectionLabel>
          {/* The ::before on each button grows its 24px height to a 40px hit
              area: as far as it goes without overlapping the label above when
              the row wraps. */}
          <div className="flex flex-wrap items-center gap-1.5 whitespace-nowrap">
            {original !== null && (
              <button
                type="button"
                onClick={undoTranslate}
                className="relative rounded-lg px-2 py-1 text-xs text-[var(--accent-text)] transition-press before:absolute before:-inset-y-2 before:inset-x-0 hover:bg-[var(--surface-sunken)]"
              >
                {t('translate.undo')}
              </button>
            )}
            <button
              type="button"
              onClick={translate}
              disabled={!text.trim() || translating}
              title={t('translate.hint')}
              className="relative inline-flex items-center rounded-lg border border-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--accent-text)] transition-press before:absolute before:-inset-y-2 before:inset-x-0 hover:bg-[var(--accent-soft)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <SwapLabel
                showAlt={translating}
                label={t('translate.action')}
                alt={
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="size-2.5 animate-spin rounded-full border border-current border-t-transparent motion-reduce:[animation-play-state:paused]"
                    />
                    {t('translate.running')}
                  </span>
                }
              />
            </button>
            <button
              type="button"
              onClick={loadSample}
              className="relative rounded-lg px-2 py-1 text-xs text-[var(--text-secondary)] transition-press before:absolute before:-inset-y-2 before:inset-x-0 hover:bg-[var(--surface-sunken)]"
            >
              {t('input.sample')}
            </button>
            <button
              type="button"
              onClick={clearInput}
              disabled={!text && !translating}
              className="relative rounded-lg px-2 py-1 text-xs text-[var(--text-secondary)] transition-press before:absolute before:-inset-y-2 before:inset-x-0 hover:bg-[var(--surface-sunken)] disabled:opacity-40"
            >
              {t('input.clear')}
            </button>
          </div>
        </div>

        <textarea
          id="source-text"
          value={text}
          onChange={(event) => editInput(event.target.value)}
          onKeyDown={(event) => {
            // Enter mid-IME confirms a candidate; only a finished Cmd/Ctrl+Enter
            // means "translate".
            if (
              (event.metaKey || event.ctrlKey) &&
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault()
              void translate()
            }
          }}
          // Keystrokes during a rewrite would be overwritten by the next chunk.
          readOnly={translating}
          aria-busy={translating}
          placeholder={t('input.placeholder')}
          rows={4}
          spellCheck={false}
          className="thin-scroll font-han mt-3 w-full resize-y rounded-xl border bg-[var(--surface-sunken)] p-3 text-lg leading-relaxed read-only:cursor-progress"
        />

        <div className="mt-2 flex items-center justify-between gap-3 text-xs text-[var(--text-faint)]">
          <span className="tabular-nums">
            {charCount} / {MAX_CHARS} {t('input.chars')}
          </span>
          {overLimit && (
            <span className="text-[var(--color-vermilion-500)] dark:text-[var(--color-vermilion-300)]">
              {t('input.overLimit', { limit: MAX_CHARS })}
            </span>
          )}
        </div>

        {translateError && (
          <p
            role="alert"
            className="mt-2 text-xs text-[var(--color-vermilion-500)] dark:text-[var(--color-vermilion-300)]"
          >
            {t(translateError, { limit: TRANSLATE_MAX_CHARS })}
          </p>
        )}
        {translateWarning && (
          <p role="status" className="mt-2 text-xs text-[var(--text-secondary)]">
            {t(translateWarning)}
          </p>
        )}
      </Card>

      <Card className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SectionLabel>{t('result.title')}</SectionLabel>
          <div className="flex items-center gap-2">
            {speech.supported && (
              <Button
                onClick={() => (speech.speaking ? speech.stop() : speech.speak(clamped))}
                disabled={!clamped}
                title={speech.hasCantoneseVoice ? undefined : t('notice.noVoice')}
              >
                <SwapLabel
                  showAlt={speech.speaking}
                  label={t('result.speak')}
                  alt={t('result.stop')}
                />
              </Button>
            )}
            <Button onClick={copy} disabled={!ready || pieces.length === 0} variant="solid">
              <SwapLabel showAlt={copied} label={t('result.copy')} alt={t('result.copied')} />
            </Button>
            {/* A label swap inside a focused button isn't announced; this is. */}
            <span role="status" className="sr-only">
              {copied ? t('result.copied') : ''}
            </span>
          </div>
        </div>

        <div className="mt-3">
          <LayoutPicker
            value={format.layout}
            onChange={(layout) => patchFormat({ layout })}
          />
        </div>

        <div className="mt-4 border-t pt-4">
          {loadFailed ? (
            <div role="alert" className="py-12 text-center text-sm text-[var(--text-secondary)]">
              <p>{t('result.loadFailed')}</p>
              <div className="mt-3 inline-block">
                <Button onClick={retryLoad}>{t('result.retry')}</Button>
              </div>
            </div>
          ) : !ready && text ? (
            <p className="py-12 text-center text-sm text-[var(--text-faint)]">
              {t('result.loading')}
            </p>
          ) : pieces.length === 0 ? (
            <p className="py-12 text-center text-sm text-[var(--text-faint)]">
              {t('result.empty')}
            </p>
          ) : (
            <ResultView
              pieces={pieces}
              format={format}
              scheme={scheme}
              table={activeTable}
              overrides={overrides}
              onPick={pick}
              speech={speech}
            />
          )}
        </div>

        {(unmapped > 0 ||
          overrideCount > 0 ||
          (speech.supported && !speech.hasCantoneseVoice && !!clamped)) && (
          <div className="mt-4 space-y-1 border-t pt-3 text-xs text-[var(--text-faint)]">
            {unmapped > 0 && <p>{t('notice.unmapped', { n: unmapped })}</p>}
            {speech.supported && !speech.hasCantoneseVoice && !!clamped && (
              <p>{t('notice.noVoice')}</p>
            )}
            {overrideCount > 0 && (
              <p className="flex items-center gap-2">
                {t('notice.overrides', { n: overrideCount })}
                <button
                  type="button"
                  onClick={() => setOverrides({})}
                  className="text-[var(--accent-text)] underline underline-offset-2"
                >
                  {t('notice.clearOverrides')}
                </button>
              </p>
            )}
          </div>
        )}
      </Card>

      <SettingsPanel
        scheme={scheme}
        onScheme={setScheme}
        format={format}
        onFormat={patchFormat}
        useWordDictionary={useWordDictionary}
        onUseWordDictionary={setUseWordDictionary}
      />

      <footer className="mt-4 border-t pt-6 text-xs leading-relaxed text-[var(--text-faint)]">
        <p className="mb-1 font-medium text-[var(--text-secondary)]">
          {t('about.title')}
        </p>
        <p>{t('about.body')}</p>
        <p className="mt-2">{t('about.privacy')}</p>
        <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
          <a
            className="underline underline-offset-2 hover:text-[var(--accent-text)]"
            href="https://github.com/CanCLID/ToJyutping"
            target="_blank"
            rel="noreferrer"
          >
            CanCLID/ToJyutping
          </a>
          <a
            className="underline underline-offset-2 hover:text-[var(--accent-text)]"
            href="https://github.com/kfcd/pingyam"
            target="_blank"
            rel="noreferrer"
          >
            kfcd/pingyam
          </a>
          <a
            className="underline underline-offset-2 hover:text-[var(--accent-text)]"
            href="https://words.hk/"
            target="_blank"
            rel="noreferrer"
          >
            {t('about.words')}
          </a>
        </p>
        <p className="mt-4 border-t pt-4">
          Built by{' '}
          <a
            className="font-medium text-[var(--text-secondary)] underline underline-offset-2 hover:text-[var(--accent-text)]"
            href="https://yishan.li"
            target="_blank"
            rel="noreferrer"
          >
            Yishan
          </a>
        </p>
      </footer>
    </div>
  )
}

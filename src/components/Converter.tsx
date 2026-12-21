'use client'
import { useState, useEffect, useRef, useMemo } from 'react'
import {
  createIncrementalTokenizer,
  loadToJyutping,
  tokenize,
  respellTokens,
  type IncrementalTokenizer,
  type JyutpingEngine,
  type Piece,
} from '@/lib/convert'
import {
  clampCodePoints,
  createStreamCoalescer,
  type StreamCoalescer,
} from '@/lib/streamCoalescer'
import type { DictEntry } from '@/lib/userDict'
import { loadPingyam, type SchemeTable } from '@/lib/pingyam'
import { DEFAULT_FORMAT, toPlainText, type FormatOptions } from '@/lib/format'
import { SCHEMES, DEFAULT_SCHEME, type SchemeId } from '@/lib/schemes'
import { usePersisted } from '@/lib/usePersisted'
import { useI18n } from '@/lib/i18n'
import { SITE_URL } from '@/lib/site'
import { ResultView } from '@/components/ResultView'
import { streamTranslation, TranslateFailure } from '@/lib/translate'
import { TRANSLATE_MAX_CHARS } from '@/lib/cantonesePrompt'
import { useSpeech } from '@/lib/tts'
import { recordUsage, type Outcome } from '@/lib/usage'
import { Header } from './Header'
import './workbench.css'

const MAX_CHARS = 5000
const STREAM_FLUSH_MS = 50
const EMPTY_USER_DICT: DictEntry[] = []
const EMPTY_OVERRIDES: Record<string, string> = {}

const traditional: Record<string, string> = {
  '翻译已停止，已保留当前内容': '翻譯已停止，已保留目前內容',
  '内容被过滤，请修改原文': '內容被過濾，請修改原文',
  '未收到译文，请重试': '未收到譯文，請重試',
  '译文不完整，请重试': '譯文不完整，請重試',
  请求频繁或服务繁忙: '請求頻繁或服務繁忙',
  '翻译中断，当前译文不完整': '翻譯中斷，目前譯文不完整',
  '翻译密钥未配置或无效，请检查服务端配置': '翻譯服務尚未設定或密鑰無效',
  '无法连接翻译服务，请稍后重试': '無法連接翻譯服務，請稍後重試',
  '翻译中断，请重试': '翻譯中斷，請重試',
  设备暂无粤语语音: '裝置暫無粵語語音',
  请手动选择复制: '請手動選取複製',
}
const samples = [
  '聽日得唔得閒？一齊去飲茶啦。',
  '今天天气很好，我们去海边走走吧。',
  '他给了我一本书。',
  'Are you free tomorrow?',
  '銀行要求我星期一去開戶。',
]

interface StreamSnapshot {
  text: string
  pieces: Piece[]
  engine: JyutpingEngine
  useWordDictionary: boolean
  scheme: SchemeId
  table: SchemeTable | null
}

export function Converter() {
  const { t, lang } = useI18n()
  const zh = (simple: string, traditional: string) => (lang === 'zh-Hans' ? simple : traditional)
  const localize = (s: string) => zh(s, traditional[s] ?? s)
  const [copied, setCopied] = useState(-1)
  useEffect(() => {
    if (copied < 0) return
    const timer = setTimeout(() => setCopied(-1), 1600)
    return () => clearTimeout(timer)
  }, [copied])
  const [text, write] = useState(''),
    [translate, mode] = useState(false),
    [out, result] = useState('')
  const [engine, load] = useState<JyutpingEngine>(),
    [msg, tell] = useState(''),
    [busy, wait] = useState(false)
  const [failed, fail] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const streamCoalescerRef = useRef<StreamCoalescer<string> | null>(null)
  const streamTokenizerRef = useRef<IncrementalTokenizer | null>(null)
  const [streamSnapshot, setStreamSnapshot] = useState<StreamSnapshot | null>(null)
  const annotated = useRef(false)
  const sample = useRef(false)
  const modeName = translate ? 'translation' : 'annotation'
  const speech = useSpeech()

  const cancelStream = () => {
    streamCoalescerRef.current?.cancel()
    streamCoalescerRef.current = null
    streamTokenizerRef.current?.reset()
    streamTokenizerRef.current = null
  }

  useEffect(() => {
    loadToJyutping()
      .then((e) => load(() => e))
      .catch(() => fail(true))
    return () => {
      cancelStream()
      controller.current?.abort()
    }
  }, [])
  const [cooldown, setCooldown] = useState(0)
  const [notice, notify] = useState('')
  useEffect(() => {
    if (!cooldown) return
    const timer = setTimeout(() => setCooldown((n) => n - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  const [scheme, setScheme] = usePersisted<SchemeId>('jyut.scheme', DEFAULT_SCHEME)
  const [formatOptions, setFormat] = usePersisted<FormatOptions>('jyut.format', DEFAULT_FORMAT)
  const [useWordDictionary, setUseWordDictionary] = usePersisted('jyut.wordDict', true)
  const [overrides, setOverrides] = useState<Record<string, string>>({})

  const [tables, setTables] = useState<Partial<Record<SchemeId, SchemeTable>>>({})
  const table = tables[scheme] ?? null
  const [failedScheme, setFailedScheme] = useState<SchemeId | null>(null)
  const tableFailed = !table && failedScheme === scheme
  const [loadAttempt, setLoadAttempt] = useState(0)
  // Only fetch the cross-scheme table once a scheme actually needs it.
  useEffect(() => {
    if (scheme === 'jyutping' || table) return
    let cancelled = false
    loadPingyam(scheme).then(
      (loaded) => {
        if (!cancelled) setTables((current) => ({ ...current, [scheme]: loaded }))
      },
      () => {
        if (!cancelled) setFailedScheme(scheme)
      },
    )
    return () => {
      cancelled = true
    }
  }, [scheme, table, loadAttempt])

  const ready = !!engine && (scheme === 'jyutping' || !!table)
  const streamConfigRef = useRef({
    engine,
    ready,
    useWordDictionary,
    scheme,
    table,
  })
  useEffect(() => {
    streamConfigRef.current = {
      engine,
      ready,
      useWordDictionary,
      scheme,
      table,
    }
  }, [engine, ready, useWordDictionary, scheme, table])

  function edit(s: string) {
    notify('')
    setCopied(-1)
    setOverrides((current) =>
      translate || !s
        ? {}
        : Object.fromEntries(
            Object.entries(current).filter(([key]) => {
              const [offset, char] = key.split(':')
              return s.startsWith(char, Number(offset))
            }),
          ),
    )
    cancelStream()
    setStreamSnapshot(null)
    controller.current?.abort()
    speech.stop()
    wait(false)
    write(s)
    result('')
    tell('')
  }
  const { count, clamped: clampedText } = useMemo(() => clampCodePoints(text, MAX_CHARS), [text])
  const tooLong = count > TRANSLATE_MAX_CHARS
  function stop() {
    cancelStream()
    controller.current?.abort()
    wait(false)
    notify('翻译已停止，已保留当前内容')
  }
  async function run() {
    if (!translate || busy || cooldown || tooLong || !text.trim()) return
    notify('')
    setCopied(-1)
    setOverrides({})
    speech.stop()
    cancelStream()
    setStreamSnapshot(null)
    const c = new AbortController()
    const tokenizer = createIncrementalTokenizer()
    controller.current = c
    streamTokenizerRef.current = tokenizer
    wait(true)
    tell('')
    let received = false
    const started = performance.now()
    let outcome: Outcome = 'error'
    recordUsage('translation_started', {
      source: sample.current ? 'sample' : 'manual',
      length: count <= 50 ? '1-50' : count <= 500 ? '51-500' : '501-2000',
    })

    const applyStreamText = (partial: string, finalize = false) => {
      result(partial)
      const cfg = streamConfigRef.current
      if (!cfg.engine || !cfg.ready) return
      const opts = {
        useWordDictionary: cfg.useWordDictionary,
        userDict: EMPTY_USER_DICT,
        overrides: EMPTY_OVERRIDES,
      }
      const { pieces: nextPieces } = finalize
        ? tokenizer.finalize(partial, cfg.engine, opts, cfg.scheme, cfg.table)
        : tokenizer.update(partial, cfg.engine, opts, cfg.scheme, cfg.table)
      setStreamSnapshot({
        text: partial,
        pieces: nextPieces,
        engine: cfg.engine,
        useWordDictionary: cfg.useWordDictionary,
        scheme: cfg.scheme,
        table: cfg.table,
      })
    }

    const coalescer = createStreamCoalescer<string>(
      (partial) => {
        if (!c.signal.aborted) applyStreamText(partial, false)
      },
      { intervalMs: STREAM_FLUSH_MS },
    )
    streamCoalescerRef.current = coalescer

    try {
      const r = await streamTranslation(
        text,
        (partial) => {
          if (!c.signal.aborted && partial.trim()) {
            received = true
            coalescer.push(partial)
          }
        },
        c.signal,
      )
      coalescer.cancel()
      if (c.signal.aborted) return
      if (r.text.trim()) {
        applyStreamText(r.text, true)
      } else {
        tokenizer.reset()
      }
      outcome =
        r.finish === 'content_filter'
          ? 'filtered'
          : !r.text.trim()
            ? 'error'
            : r.finish === 'stop'
              ? 'success'
              : 'incomplete'
      if (r.finish === 'content_filter') notify('内容被过滤，请修改原文')
      else if (!r.text.trim()) notify('未收到译文，请重试')
      else if (r.finish !== 'stop') notify('译文不完整，请重试')
    } catch (error) {
      coalescer.cancel()
      tokenizer.reset()
      if (c.signal.aborted) return
      const code = error instanceof TranslateFailure ? error.code : 'network'
      if (error instanceof TranslateFailure && ['rate_limited', 'daily_quota'].includes(code)) {
        outcome = 'limited'
      } else if (received) outcome = 'incomplete'
      if (error instanceof TranslateFailure && error.retryAfter) setCooldown(error.retryAfter)
      notify(
        code === 'rate_limited'
          ? '请求频繁或服务繁忙'
          : received
            ? '翻译中断，当前译文不完整'
            : code === 'translate_unconfigured'
              ? '翻译密钥未配置或无效，请检查服务端配置'
              : code === 'upstream_unreachable'
                ? '无法连接翻译服务，请稍后重试'
                : '翻译中断，请重试',
      )
    } finally {
      const elapsed = performance.now() - started
      recordUsage('translation_finished', {
        outcome: c.signal.aborted ? 'stopped' : outcome,
        duration: elapsed < 2000 ? 'under_2s' : elapsed <= 5000 ? '2_to_5s' : 'over_5s',
      })
      if (controller.current === c) {
        streamCoalescerRef.current?.cancel()
        streamCoalescerRef.current = null
        streamTokenizerRef.current = null
        controller.current = null
        if (!c.signal.aborted) wait(false)
      }
    }
  }
  const value = translate ? out : clampedText

  const pick = (key: string, reading: string | null) => {
    setStreamSnapshot(null)
    setOverrides((current) => {
      const next = { ...current }
      if (reading === null) delete next[key]
      else next[key] = reading
      return next
    })
  }
  const streamSnapshotMatches =
    translate &&
    streamSnapshot !== null &&
    streamSnapshot.text === value &&
    streamSnapshot.engine === engine &&
    streamSnapshot.useWordDictionary === useWordDictionary &&
    streamSnapshot.scheme === scheme &&
    streamSnapshot.table === table &&
    Object.keys(overrides).length === 0

  const fullPieces = useMemo(() => {
    if (!engine || !ready || streamSnapshotMatches) return []
    return respellTokens(
      tokenize(value, engine, { useWordDictionary, userDict: EMPTY_USER_DICT, overrides }),
      scheme,
      table,
    )
  }, [engine, ready, value, useWordDictionary, overrides, scheme, table, streamSnapshotMatches])

  const pieces = streamSnapshotMatches ? streamSnapshot.pieces : fullPieces
  const missing = pieces.filter((p) => p.unmapped).length
  useEffect(() => {
    if (annotated.current || translate || sample.current || !pieces.some((p) => p.phonetic)) return
    if (
      !SCHEMES.some((s) => s.id === scheme) ||
      !['ruby', 'inline', 'phonetic'].includes(formatOptions.layout)
    )
      return
    annotated.current = true
    recordUsage('annotation_ready', { scheme, layout: formatOptions.layout })
  }, [translate, pieces, scheme, formatOptions.layout])

  function requestSpeech(scope: 'character' | 'full', content: string) {
    speech.speak(content)
    recordUsage('speech_requested', { mode: modeName, scope })
  }
  function retry() {
    setFailedScheme(null)
    setLoadAttempt((n) => n + 1)
    if (failed) {
      fail(false)
      loadToJyutping()
        .then((e) => load(() => e))
        .catch(() => fail(true))
    }
  }
  const workbench = (
    <section className="reading">
      <header>
        <select
          aria-label={t('scheme.label')}
          value={scheme}
          onChange={(e) => setScheme(e.target.value as SchemeId)}
        >
          {SCHEMES.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label[lang]}
            </option>
          ))}
        </select>
        <select
          aria-label={t('layout.label')}
          value={formatOptions.layout}
          onChange={(e) =>
            setFormat((f) => ({ ...f, layout: e.target.value as FormatOptions['layout'] }))
          }
        >
          <option value="ruby">{zh('上方注音', '上方注音')}</option>
          <option value="inline">{zh('行内注音', '行內注音')}</option>
          <option value="phonetic">{zh('仅拼音', '僅拼音')}</option>
        </select>
      </header>
      <div className="wb-result">
        {failed || (scheme !== 'jyutping' && tableFailed) ? (
          <div role="alert">
            {t('result.loadFailed')} <button onClick={retry}>{t('result.retry')}</button>
          </div>
        ) : !value ? (
          busy ? (
            zh('正在翻译…', '翻譯中…')
          ) : translate ? (
            zh('点击翻译查看粤语表达', '點選翻譯查看粵語表達')
          ) : (
            zh('等待输入', '等待輸入')
          )
        ) : !ready ? (
          zh('正在加载词典…', '載入詞典中…')
        ) : (
          <ResultView
            pieces={pieces}
            format={formatOptions}
            scheme={scheme}
            table={table}
            overrides={overrides}
            onPick={pick}
            speech={{ ...speech, speak: (char) => requestSpeech('character', char) }}
            onReadingChange={() => {
              if (SCHEMES.some((s) => s.id === scheme))
                recordUsage('reading_changed', { mode: modeName, scheme })
            }}
          />
        )}
      </div>
      {missing > 0 && <small>{t('notice.unmapped', { n: missing })}</small>}
      {pieces.length > 0 && (
        <small>
          {zh('点汉字可选读音', '點選漢字可選讀音')}
          {Object.keys(overrides).length > 0 && (
            <button onClick={() => setOverrides({})}>{t('notice.clearOverrides')}</button>
          )}
        </small>
      )}
      <footer>
        <button
          disabled={!value}
          onClick={() =>
            speech.speaking
              ? speech.stop()
              : speech.hasCantoneseVoice
                ? requestSpeech('full', value)
                : tell('设备暂无粤语语音')
          }
        >
          {speech.speaking ? '停止' : zh('▷ 朗读', '▷ 朗讀')}
        </button>
        {[zh('复制文字', '複製文字'), zh('复制拼音', '複製拼音'), zh('复制结果', '複製結果')].map(
          (label, i) => (
            <button
              key={i}
              disabled={!pieces.length}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(
                    i === 0
                      ? value
                      : toPlainText(
                          pieces,
                          i === 1 ? { ...formatOptions, layout: 'phonetic' } : formatOptions,
                        ),
                  )
                  setCopied(i)
                  recordUsage('result_copied', {
                    mode: modeName,
                    kind: i === 0 ? 'text' : i === 1 ? 'phonetic' : 'formatted',
                  })
                } catch {
                  tell('请手动选择复制')
                }
              }}
              aria-live="polite"
            >
              {copied === i ? zh('✓ 已复制', '✓ 已複製') : label}
            </button>
          ),
        )}
      </footer>
    </section>
  )
  const options = (
    <details className="wb-options">
      <summary>{t('option.title')}</summary>
      <div>
        <label>
          <input
            type="checkbox"
            checked={useWordDictionary}
            onChange={(e) => setUseWordDictionary(e.target.checked)}
          />
          {zh('按词语选读音', '按詞語選讀音')}
        </label>
        {(
          [
            ['spaceAfter', t('option.spaceAfter')],
            ['failedMarker', t('option.failedMarker')],
            ['keepNonHan', t('option.keepNonHan')],
            ['normalizeFullwidth', t('option.normalizeFullwidth')],
          ] as const
        ).map(([key, label]) => (
          <label key={key}>
            <input
              type="checkbox"
              checked={formatOptions[key]}
              onChange={(e) => {
                const checked = e.target.checked
                setFormat((f) => ({ ...f, [key]: checked }))
              }}
            />
            {label}
          </label>
        ))}
      </div>
    </details>
  )

  const modes = (
    <div className="modes">
      {[zh('粤拼注音', '粵拼注音'), zh('译成粤语', '譯做粵語')].map((m, i) => (
        <button
          key={i}
          aria-pressed={translate === !!i}
          onClick={() => {
            if (translate !== !!i) {
              setOverrides({})
              edit(text)
              mode(!!i)
            }
          }}
        >
          {m}
        </button>
      ))}
    </div>
  )
  const input = (
    <section>
      <header>
        <label htmlFor="original">{t('input.label')}</label>
        <button
          onClick={() => {
            setOverrides({})
            sample.current = true
            edit(samples[(samples.indexOf(text) + 1) % samples.length])
          }}
        >
          {zh('换个示例 ↗', '換個例子 ↗')}
        </button>
      </header>
      <textarea
        id="original"
        spellCheck={false}
        value={text}
        placeholder={t('input.placeholder')}
        onChange={(e) => {
          sample.current = false
          edit(e.target.value)
        }}
        onKeyDown={(e) => {
          if (
            translate &&
            (e.metaKey || e.ctrlKey) &&
            e.key === 'Enter' &&
            !e.nativeEvent.isComposing
          ) {
            e.preventDefault()
            void run()
          }
        }}
      />
      {!translate && count > MAX_CHARS && <small>{t('input.overLimit', { limit: MAX_CHARS })}</small>}
      {translate && (
        <small role="status">
          {tooLong
            ? zh('请缩短原文后再翻译', '請縮短原文後再翻譯')
            : busy
              ? zh('正在翻译…', '翻譯中…')
              : localize(notice) ||
                zh('翻译时原文会发送至 DeepSeek', '翻譯時原文會傳送至 DeepSeek')}
        </small>
      )}
      {translate && msg && <small role="status">{localize(msg)}</small>}
      <footer>
        <small>
          {count} / {translate ? TRANSLATE_MAX_CHARS : MAX_CHARS}
        </small>
        <button onClick={() => edit('')}>{t('input.clear')}</button>
        {translate && (
          <button
            className="go"
            disabled={!text.trim() || tooLong || cooldown > 0}
            onClick={busy ? stop : run}
          >
            {busy
              ? '停止'
              : cooldown
                ? cooldown + zh(' 秒后重试', ' 秒後重試')
                : notice
                  ? t('result.retry')
                  : out
                    ? zh('重新翻译', '重新翻譯')
                    : zh('翻译 →', '翻譯 →')}
          </button>
        )}
      </footer>
    </section>
  )
  return (
    <div className="workbench">
      <article>
        <Header />
        {modes}
        <div className="desk">
          {input}
          {workbench}
        </div>
        {options}
        {!translate && msg && <div role="status">{localize(msg)}</div>}
        <UsageGuide />
        <div className="credits">
          <p className="mb-1 font-medium text-[var(--text-secondary)]">{t('about.title')}</p>
          <p>{t('about.body')}</p>
          <p className="mt-2">
            {t('about.privacy')}{' '}
            {zh(
              '本站通过 Vercel 统计功能使用情况、字数和耗时区间，不向统计服务发送原文、译文或剪贴板内容。',
              '本站透過 Vercel 統計功能使用情況、字數及耗時區間，不向統計服務傳送原文、譯文或剪貼簿內容。',
            )}
          </p>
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
        </div>
      </article>
    </div>
  )
}

function UsageGuide() {
  const { lang, t } = useI18n()
  const simple = lang === 'zh-Hans'
  const questions = simple
    ? [
        [
          '粤拼是什么？',
          '粤拼是香港语言学学会制定的粤语拼音方案，用拉丁字母表示读音，用音节末尾的数字表示声调。例如「你好」读作 nei5 hou2。',
        ],
        [
          '怎样把汉字转换成粤拼？',
          '选择「粤拼注音」，输入简体或繁体汉字即可查看读音。结果区提供 11 种方案，包括粤拼、耶鲁拼音和国际音标。选择「仅拼音」可隐藏汉字。',
        ],
        [
          '怎样修改多音字的读音？',
          '点击结果中的汉字或拼音，选择符合语境的读音。例如「银行」和「行路」中的「行」读音不同。',
        ],
        [
          '注音和翻译有什么区别？',
          '注音只标读音，不改原句。选择「译成粤语」会把原文发送给 DeepSeek 改写，例如把「明天」译成「聽日」，再为译文注音。只用注音时，文字在浏览器本地处理。',
        ],
      ]
    : [
        [
          '粵拼是甚麼？',
          '粵拼是香港語言學學會制定的粵語拼音方案，用拉丁字母表示讀音，用音節末尾的數字表示聲調。例如「你好」讀作 nei5 hou2。',
        ],
        [
          '如何將漢字轉換成粵拼？',
          '選擇「粵拼注音」，輸入簡體或繁體漢字即可查看讀音。結果區提供 11 種方案，包括粵拼、耶魯拼音和國際音標。選擇「僅拼音」可隱藏漢字。',
        ],
        [
          '如何修改多音字的讀音？',
          '點選結果中的漢字或拼音，選擇符合語境的讀音。例如「銀行」和「行路」中的「行」讀音不同。',
        ],
        [
          '注音和翻譯有甚麼分別？',
          '注音只標示讀音，不改原句。選擇「譯做粵語」會將原文傳送至 DeepSeek 改寫，例如將「明天」譯成「聽日」，再為譯文注音。只用注音時，文字在瀏覽器本地處理。',
        ],
      ]
  const identity = {
    name: t('app.title'),
    alternateName: ['Jyutping Converter', simple ? '粵拼轉換器' : '粤拼转换器'],
    url: SITE_URL + '/',
    inLanguage: ['zh-Hant', 'zh-Hans'],
  }
  const schema = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', ...identity },
      {
        '@type': 'WebApplication',
        ...identity,
        applicationCategory: 'UtilitiesApplication',
        operatingSystem: 'Any',
        description: questions[1][1],
      },
      {
        '@type': 'FAQPage',
        inLanguage: lang,
        mainEntity: questions.map(([name, text]) => ({
          '@type': 'Question',
          name,
          acceptedAnswer: { '@type': 'Answer', text },
        })),
      },
    ],
  }
  return (
    <div className="guide">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(schema).replace(/</g, '\\u003c') }}
      />
      <h2>{simple ? '常见问题' : '常見問題'}</h2>
      {questions.map(([question, answer], index) => (
        <details key={index}>
          <summary>{question}</summary>
          <p>{answer}</p>
        </details>
      ))}
    </div>
  )
}

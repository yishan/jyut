/**
 * Coalesces rapid streaming updates so UI state and tokenization only flush
 * once per bounded interval (default 50 ms), while supporting immediate flush
 * on stream end and immediate cancellation on abort/undo/clear/unmount.
 */

export type TimerHandle = ReturnType<typeof setTimeout> | number

export interface StreamCoalescerOptions {
  /** Minimum delay between scheduled flushes in milliseconds. Defaults to 50. */
  intervalMs?: number
  /** Custom scheduler for deterministic testing or rAF-based flushing. */
  schedule?: (callback: () => void, intervalMs: number) => TimerHandle
  /** Custom cancellation function paired with `schedule`. */
  cancel?: (handle: TimerHandle) => void
}

export interface StreamCoalescer<T> {
  /** Queues the latest value and schedules a flush if none is pending. */
  push(value: T): void
  /** Cancels any pending timer and immediately flushes the latest queued value. */
  flush(): void
  /** Cancels any pending timer and discards any queued value. */
  cancel(): void
  /** Returns true when a flush is currently scheduled. */
  isPending(): boolean
}

export function createStreamCoalescer<T>(
  onFlush: (value: T) => void,
  options: StreamCoalescerOptions = {},
): StreamCoalescer<T> {
  const intervalMs = options.intervalMs ?? 50
  const schedule =
    options.schedule ?? ((cb, ms) => setTimeout(cb, ms))
  const cancelTimer =
    options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let timer: TimerHandle | null = null
  let hasPendingValue = false
  let latestValue!: T

  const clearScheduled = () => {
    if (timer !== null) {
      cancelTimer(timer)
      timer = null
    }
  }

  const flush = () => {
    clearScheduled()
    if (!hasPendingValue) return
    const value = latestValue
    hasPendingValue = false
    onFlush(value)
  }

  const push = (value: T) => {
    latestValue = value
    hasPendingValue = true
    if (timer === null) {
      timer = schedule(() => {
        timer = null
        if (!hasPendingValue) return
        const next = latestValue
        hasPendingValue = false
        onFlush(next)
      }, intervalMs)
    }
  }

  const cancel = () => {
    clearScheduled()
    hasPendingValue = false
  }

  const isPending = () => timer !== null

  return { push, flush, cancel, isPending }
}

export interface ClampedText {
  /** Total Unicode code-point count of the original text. */
  count: number
  /** Whether `count > maxChars`. */
  overLimit: boolean
  /** Original text if within limit, otherwise truncated to `maxChars` code points. */
  clamped: string
}

/**
 * Counts Unicode code points and clamps to `maxChars` in a single pass without
 * allocating an intermediate `Array.from(text)` array.
 */
export function clampCodePoints(text: string, maxChars: number): ClampedText {
  let count = 0
  let cutIndex = text.length

  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i)
    const step =
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
        ? 2
        : 1

    count++
    i += step
    if (count === maxChars) {
      cutIndex = i
    }
  }

  const overLimit = count > maxChars
  return {
    count,
    overLimit,
    clamped: overLimit ? text.slice(0, cutIndex) : text,
  }
}

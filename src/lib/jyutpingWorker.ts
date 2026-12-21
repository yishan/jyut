import {
  loadToJyutping,
  tokenize as tokenizeSync,
  type JyutpingEngine,
  type Token,
  type TokenizeOptions,
} from './convert'
import type { WorkerRequest, WorkerResponse } from '../workers/jyutping.worker'

export type { WorkerRequest, WorkerResponse }

export interface WorkerLike {
  postMessage(message: WorkerRequest): void
  terminate(): void
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<WorkerResponse>) => void,
  ): void
  addEventListener(
    type: 'error',
    listener: (event: ErrorEvent | Event) => void,
  ): void
  addEventListener(
    type: 'messageerror',
    listener: (event: MessageEvent | Event) => void,
  ): void
  removeEventListener(
    type: 'message',
    listener: (event: MessageEvent<WorkerResponse>) => void,
  ): void
  removeEventListener(
    type: 'error',
    listener: (event: ErrorEvent | Event) => void,
  ): void
  removeEventListener(
    type: 'messageerror',
    listener: (event: MessageEvent | Event) => void,
  ): void
}

export interface TokenizeResult {
  id: number
  tokens: Token[]
  /** True when a newer request has already been issued after this one. */
  stale: boolean
}

export interface JyutpingClient {
  isReady(): boolean
  warmup(): Promise<void>
  tokenize(text: string, options: TokenizeOptions): Promise<TokenizeResult>
  reset(): void
}

export interface JyutpingClientDeps {
  isWorkerSupported?: () => boolean
  createWorker?: () => WorkerLike
  loadFallbackEngine?: () => Promise<JyutpingEngine>
  runFallbackTokenize?: (
    text: string,
    engine: JyutpingEngine,
    options: TokenizeOptions,
  ) => Token[]
}

interface PendingRequest {
  resolve: (result: TokenizeResult) => void
  reject: (error: Error) => void
}

function defaultCreateWorker(): WorkerLike {
  return new Worker(new URL('../workers/jyutping.worker.ts', import.meta.url), {
    type: 'module',
  })
}

export function createJyutpingClient(
  deps: JyutpingClientDeps = {},
): JyutpingClient {
  const isWorkerSupported =
    deps.isWorkerSupported ?? (() => typeof Worker !== 'undefined')
  const createWorker = deps.createWorker ?? defaultCreateWorker
  const loadFallbackEngine = deps.loadFallbackEngine ?? loadToJyutping
  const runFallbackTokenize = deps.runFallbackTokenize ?? tokenizeSync

  let worker: WorkerLike | null = null
  let ready = false
  let readyPromise: Promise<void> | null = null
  let resolveReady: (() => void) | null = null
  let rejectReady: ((error: Error) => void) | null = null

  let fallbackEngine: JyutpingEngine | null = null
  let fallbackPromise: Promise<JyutpingEngine> | null = null

  let nextRequestId = 0
  let latestRequestId = 0
  const pending = new Map<number, PendingRequest>()

  const markReady = () => {
    ready = true
    const resolve = resolveReady
    resolveReady = null
    rejectReady = null
    resolve?.()
  }

  const detachWorker = () => {
    if (!worker) return
    worker.removeEventListener('message', onMessage)
    worker.removeEventListener('error', onError)
    worker.removeEventListener('messageerror', onMessageError)
    worker.terminate()
    worker = null
  }

  const failAndReset = (error: Error) => {
    detachWorker()
    ready = false
    const rejectWarmup = rejectReady
    readyPromise = null
    resolveReady = null
    rejectReady = null

    const queued = Array.from(pending.values())
    pending.clear()

    rejectWarmup?.(error)
    for (const entry of queued) {
      entry.reject(error)
    }
  }

  const onMessage = (event: MessageEvent<WorkerResponse>) => {
    const message = event.data
    if (!message) return

    if (message.type === 'ready') {
      markReady()
      return
    }

    if (message.type === 'result') {
      markReady()
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      entry.resolve({
        id: message.id,
        tokens: message.tokens,
        stale: message.id !== latestRequestId,
      })
      return
    }

    if (message.type === 'error') {
      failAndReset(new Error(message.message || 'Jyutping worker error'))
    }
  }

  const onError = (event: ErrorEvent | Event) => {
    const message =
      'message' in event && typeof event.message === 'string' && event.message
        ? event.message
        : 'Failed to initialize Jyutping worker'
    failAndReset(new Error(message))
  }

  const onMessageError = () => {
    failAndReset(new Error('Failed to deserialize Jyutping worker message'))
  }

  const ensureWorker = (): WorkerLike => {
    if (worker) return worker
    const instance = createWorker()
    instance.addEventListener('message', onMessage)
    instance.addEventListener('error', onError)
    instance.addEventListener('messageerror', onMessageError)
    worker = instance
    return instance
  }

  const ensureFallbackEngine = (): Promise<JyutpingEngine> => {
    if (fallbackEngine) return Promise.resolve(fallbackEngine)
    fallbackPromise ??= loadFallbackEngine()
      .then((engine) => {
        fallbackEngine = engine
        ready = true
        return engine
      })
      .catch((error: unknown) => {
        fallbackPromise = null
        ready = false
        throw error
      })
    return fallbackPromise
  }

  const warmup = (): Promise<void> => {
    if (ready) return Promise.resolve()

    if (!isWorkerSupported()) {
      return ensureFallbackEngine().then(() => undefined)
    }

    if (readyPromise) return readyPromise

    readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
      try {
        const instance = ensureWorker()
        instance.postMessage({ type: 'warmup' })
      } catch (error: unknown) {
        failAndReset(error instanceof Error ? error : new Error(String(error)))
      }
    })

    return readyPromise
  }

  const tokenize = (
    text: string,
    options: TokenizeOptions,
  ): Promise<TokenizeResult> => {
    const id = ++nextRequestId
    latestRequestId = id

    if (!isWorkerSupported()) {
      return ensureFallbackEngine().then((engine) => ({
        id,
        tokens: runFallbackTokenize(text, engine, options),
        stale: id !== latestRequestId,
      }))
    }

    return new Promise<TokenizeResult>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      try {
        const instance = ensureWorker()
        instance.postMessage({ type: 'tokenize', id, text, options })
      } catch (error: unknown) {
        failAndReset(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  const reset = () => {
    latestRequestId = ++nextRequestId
    fallbackEngine = null
    fallbackPromise = null
    failAndReset(new Error('Jyutping worker reset'))
  }

  return {
    isReady: () => ready,
    warmup,
    tokenize,
    reset,
  }
}

export const jyutpingClient = createJyutpingClient()

import { loadToJyutping, tokenize, type Token, type TokenizeOptions } from '../lib/convert'

export type WorkerRequest =
  | { type: 'warmup' }
  | {
      type: 'tokenize'
      id: number
      text: string
      options: TokenizeOptions
    }

export type WorkerResponse =
  | { type: 'ready' }
  | { type: 'result'; id: number; tokens: Token[] }
  | { type: 'error'; id?: number; message: string }

interface WorkerScope {
  postMessage(message: WorkerResponse): void
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<WorkerRequest>) => void,
  ): void
}

const workerScope = self as unknown as WorkerScope

workerScope.addEventListener('message', (event) => {
  const message = event.data

  if (message.type === 'warmup') {
    loadToJyutping().then(
      () => {
        workerScope.postMessage({ type: 'ready' })
      },
      (error: unknown) => {
        workerScope.postMessage({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
      },
    )
    return
  }

  if (message.type === 'tokenize') {
    loadToJyutping().then(
      (engine) => {
        const tokens = tokenize(message.text, engine, message.options)
        workerScope.postMessage({ type: 'result', id: message.id, tokens })
      },
      (error: unknown) => {
        workerScope.postMessage({
          type: 'error',
          id: message.id,
          message: error instanceof Error ? error.message : String(error),
        })
      },
    )
  }
})

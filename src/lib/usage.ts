import { track } from '@vercel/analytics'
import type { SchemeId } from './schemes'
import type { Layout } from './format'

type Mode = 'translation' | 'annotation'
export type Outcome = 'success' | 'stopped' | 'incomplete' | 'error' | 'limited' | 'filtered'
type Events = {
  annotation_ready: { scheme: SchemeId; layout: Layout }
  translation_started: { source: 'sample' | 'manual'; length: '1-50' | '51-500' | '501-2000' }
  translation_finished: { outcome: Outcome; duration: 'under_2s' | '2_to_5s' | 'over_5s' }
  result_copied: { mode: Mode; kind: 'text' | 'phonetic' | 'formatted' }
  speech_requested: { mode: Mode; scope: 'character' | 'full' }
  reading_changed: { mode: Mode; scheme: SchemeId }
  theme_changed: { theme: 'light' | 'dark' }
}

export function recordUsage<K extends keyof Events>(event: K, properties: Events[K]) {
  try {
    track(event, properties)
  } catch {
    // Analytics must never interrupt conversion or a clipboard action.
  }
}

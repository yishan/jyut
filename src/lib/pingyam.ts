import type { SchemeId } from './schemes'

export type SchemeTable = Record<string, string>

const cache = new Map<SchemeId, Promise<SchemeTable>>()

/**
 * Loads a single scheme's syllable conversion map on demand. Jyutping output
 * never needs a table, so a visitor who sticks to the default never downloads
 * any `/data/pingyam/` payload.
 */
export function loadPingyam(
  scheme: Exclude<SchemeId, 'jyutping'>,
): Promise<SchemeTable> {
  let pending = cache.get(scheme)
  if (!pending) {
    pending = fetch(`/data/pingyam/${scheme}.json`)
      .then((res) => {
        if (!res.ok) throw new Error(`pingyam/${scheme}.json: HTTP ${res.status}`)
        return res.json() as Promise<SchemeTable>
      })
      .catch((err) => {
        cache.delete(scheme)
        throw err
      })
    cache.set(scheme, pending)
  }
  return pending
}

export interface Respelt {
  text: string
  /** False when at least one syllable had no entry in the table. */
  ok: boolean
}

/**
 * Re-spells a Jyutping reading in `scheme`. A reading may hold several
 * space-separated syllables (a handful of CJK compatibility characters such as
 * ㍶ carry multi-syllable readings), so each is converted independently.
 */
export function respell(
  jyutping: string,
  scheme: SchemeId,
  table: SchemeTable | null,
): Respelt {
  if (scheme === 'jyutping') return { text: jyutping, ok: true }
  // Callers must wait for the table rather than render this: `ok: false` here
  // means "not loaded", which is not the same as "no spelling in this scheme".
  if (!table) return { text: jyutping, ok: false }

  let ok = true
  const parts = jyutping.split(' ').map((syllable) => {
    if (!Object.hasOwn(table, syllable)) {
      ok = false
      return syllable
    }
    return table[syllable]
  })

  return { text: parts.join(' '), ok }
}

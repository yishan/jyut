#!/usr/bin/env node
/**
 * Builds `public/data/pingyam/<scheme>.json` — per-scheme syllable-level lookup
 * tables that let us re-spell a Jyutping syllable in any of the other 10
 * romanisation schemes without downloading unused columns.
 *
 * Source: https://github.com/kfcd/pingyam (CC BY 3.0, 開放詞典)
 * The upstream file is a headerless TSV whose 11 columns are, in order:
 *   yale-num, yale-dia, cantonese-pinyin, sl-wong-num, sl-wong-dia,
 *   ipa, jyutping, canton, sidney-lau, penkyamp-num, penkyamp-dia
 *
 * Run: npm run data
 */
import { writeFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE = 'https://raw.githubusercontent.com/kfcd/pingyam/master/pingyambiu'
const COLUMNS = [
  'yale-num',
  'yale-dia',
  'cantonese-pinyin',
  'sl-wong-num',
  'sl-wong-dia',
  'ipa',
  'jyutping',
  'canton',
  'sidney-lau',
  'penkyamp-num',
  'penkyamp-dia',
]
const JYUTPING_INDEX = COLUMNS.indexOf('jyutping')
const OUTPUT_SCHEMES = COLUMNS.map((id, index) => ({ id, index })).filter(
  ({ id }) => id !== 'jyutping',
)

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(root, 'public/data/pingyam')

const res = await fetch(SOURCE)
if (!res.ok) throw new Error(`Failed to fetch pingyam table: ${res.status}`)
const raw = await res.text()

/** @type {Record<string, Record<string, string>>} */
const tables = Object.fromEntries(OUTPUT_SCHEMES.map(({ id }) => [id, {}]))
const seen = new Set()
let rows = 0
let collisions = 0

for (const line of raw.split('\n')) {
  if (!line.trim()) continue
  const cells = line.split('\t')
  if (cells.length !== COLUMNS.length) {
    throw new Error(`Unexpected column count ${cells.length} in row: ${line}`)
  }
  rows++
  const key = cells[JYUTPING_INDEX]
  // The table lists every attested tone of every syllable, so a Jyutping key is
  // expected to be unique. Keep the first spelling if upstream ever duplicates.
  if (seen.has(key)) {
    collisions++
    continue
  }
  seen.add(key)
  for (const { id, index } of OUTPUT_SCHEMES) {
    tables[id][key] = cells[index]
  }
}

await mkdir(outDir, { recursive: true })
await Promise.all(
  OUTPUT_SCHEMES.map(({ id }) =>
    writeFile(resolve(outDir, `${id}.json`), JSON.stringify(tables[id]), 'utf8'),
  ),
)

console.log(
  `pingyam: ${rows} rows -> ${seen.size} syllables x ${OUTPUT_SCHEMES.length} schemes` +
    (collisions ? ` (${collisions} duplicate keys skipped)` : ''),
)

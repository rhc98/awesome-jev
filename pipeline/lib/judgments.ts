/**
 * The judgment log: data/judgments/0001.jsonl, 0002.jsonl, … read in order as one append-only log.
 *
 * It was one file until that file came within days of GitHub's 100 MiB limit, past which a push
 * is rejected and the daily run loses its work. Rows are still never edited or dropped. When the
 * newest part is full the next row starts a new one, and older parts are not written again.
 * Rolling by size rather than by month holds the limit even when a new question set re-judges
 * every repo at once.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Judgment } from '../judge.js'
import { appendJsonl, DATA, readJsonl } from './store.js'

const DIR = join(DATA, 'judgments')
/** GitHub warns above 50 MiB and rejects above 100 MiB. */
const MAX_PART_BYTES = 25 * 1024 * 1024
const PART_NAME = /^\d{4,}\.jsonl$/

const partName = (n: number) => `${String(n).padStart(4, '0')}.jsonl`

/** Part numbers, oldest first. */
function parts(dir: string): number[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => PART_NAME.test(f))
    .map(f => Number.parseInt(f, 10))
    .sort((a, b) => a - b)
}

/** Every stored judgment in the order it was made, so the last row per repo is the latest. */
export function readJudgments(dir = DIR): Judgment[] {
  return parts(dir).flatMap(n => readJsonl<Judgment>(join(dir, partName(n))))
}

/** Append one judgment to the newest part, starting the next part when it would not fit. */
export function appendJudgment(j: Judgment, dir = DIR, maxBytes = MAX_PART_BYTES) {
  let n = parts(dir).at(-1) ?? 1
  const file = join(dir, partName(n))
  const size = existsSync(file) ? statSync(file).size : 0
  // +1 for the newline appendJsonl writes after the row.
  if (size > 0 && size + Buffer.byteLength(JSON.stringify(j)) + 1 > maxBytes) n++
  appendJsonl(join(dir, partName(n)), [j])
}

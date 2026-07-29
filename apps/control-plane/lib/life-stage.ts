/**
 * Life stages, derived from the age the game reports — NOT from elapsed days.
 *
 * ─── WHY NOT DAYS ───────────────────────────────────────────────────────────
 * The obvious design ("a stage lasts N sim-days, so compute the stage from the Sim's age in days")
 * is wrong. Stage lengths are player-configurable tuning (the aging speed FAST / NORMAL / SLOW
 * setting), not engine constants — a Sim on a long lifespan spends far more than the "normal"
 * number of days as a child. So the stage is READ from the game's own age, and a stage transition
 * is detected when that age advances. The day counts people quote (Child 14, Teen 21, …) are the
 * NORMAL-lifespan defaults and are informational only; nothing here uses them.
 *
 * ─── THE AGE STRING ─────────────────────────────────────────────────────────
 * The mod sends `str(sim_info.age)`, which is the enum repr — `"Age.TEEN"`, `"Age.YOUNGADULT"`
 * (one word, no underscore), `"Age.ADULT"`. The server has never parsed this before, so any stage
 * logic built on a bare `"Teen"` would have silently never fired. `memoryStageOrdinal` therefore
 * requires the exact enum representation and rejects alternate age spellings.
 *
 * ─── ORDER IS NOT THE ENUM VALUE ────────────────────────────────────────────
 * The raw `Age` enum ints are NOT monotonic with life order (`INFANT = 128` is greater than
 * `ELDER = 64`). Ordering must follow EA's `Age.SEQUENTIAL_VALUE_MAP`, which is what the collapsed
 * ordinals below encode. Baby and Infant collapse to one "infant" memory stage — neither lasts long
 * enough to accumulate its own weekly memories.
 */
// The ordered list has ONE owner, shared with the SQL that buckets memories by stage — see
// packages/db/life-stage.ts. Re-exported here so callers keep reading it from the stage module.
import {
  MEMORY_STAGES, TEEN_ORDINAL, type MemoryStage,
} from '../../../packages/db/life-stage'

export { MEMORY_STAGES, TEEN_ORDINAL, type MemoryStage }

// Sequential order (baby+infant → 0), NOT the raw enum ints.
const AGE_TO_ORDINAL: Record<string, number> = {
  BABY: 0, INFANT: 0, TODDLER: 1, CHILD: 2, TEEN: 3, YOUNGADULT: 4, ADULT: 5, ELDER: 6,
}

/**
 * The collapsed memory-stage ordinal for a reported age, or null when it cannot be read.
 *
 * Null (rather than a guess) for anything unrecognised — an unknown age must not be mistaken for
 * infancy and trigger a spurious stage summary.
 */
export function memoryStageOrdinal(ageStr: unknown): number | null {
  if (typeof ageStr !== 'string') return null
  const match = /^Age\.([A-Z]+)$/.exec(ageStr)
  if (match === null) return null
  const key = match[1]!
  const o = AGE_TO_ORDINAL[key]
  return o === undefined ? null : o
}

/** The stage name for an ordinal, or null if out of range. */
export function memoryStageLabel(ordinal: number): MemoryStage | null {
  return MEMORY_STAGES[ordinal] ?? null
}

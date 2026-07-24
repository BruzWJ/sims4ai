/**
 * MEMORY — everything the Sim has written about its own past and self.
 *
 * Three kinds of row in `memory`, all model-written:
 *   'period' — one summary of a configured memory window.
 *   'stage'  — one lossy summary of a whole life stage, written on age-up. The compression is the
 *              intended forgetting: small things fade, only what the Sim would still carry remains.
 *   'soul'   — one revision of the Sim's understanding of itself. Not time-sensitive like the
 *              other two, so it is never part of the memories block; the CURRENT soul is simply
 *              the newest valid soul row, which the one ordered scan below yields for free.
 *
 * The current unflushed stream is NOT here — it is RECENT LIFE (lib/recent-life.ts), rebuilt
 * from the durable `decision` journal every turn. This file is only the compressed older past.
 *
 * Mirrors recent-life.ts: query + pure selectors + formatter, side by side. The table is tiny
 * (a small number of periods + ≤6 stages + the soul's revisions), so every consumer fetches all
 * rows for the Sim and filters in TypeScript — one SQL shape, no fragile array binding.
 */
import { sql } from 'drizzle-orm'

import type { Db } from '../../../packages/db/index'
import { MEMORY_STAGES, type MemoryStage } from './life-stage'

interface MemoryBase {
  stage: MemoryStage
  body: string
  absTicks: number
}
export type MemoryRow =
  | (MemoryBase & { kind: 'period'; period: number })
  | (MemoryBase & { kind: 'stage'; period: null })
  | (MemoryBase & { kind: 'soul'; period: null })

/** How the Sim refers to a past stage of its own life — never a game term. */
export const STAGE_PHRASE: Record<MemoryStage, string> = {
  infant: 'a baby',
  toddler: 'a toddler',
  child: 'a child',
  teen: 'a teenager',
  youngadult: 'a young adult',
  adult: 'an adult',
  elder: 'an elder',
}

const ordOf = (stage: string): number => (MEMORY_STAGES as readonly string[]).indexOf(stage)

/** Every memory row for a Sim, oldest first — soul revisions included. */
export async function loadMemories(
  db: Db, scope: { playerId: string; simId: string },
): Promise<MemoryRow[]> {
  const rows = await db.execute(sql`
    SELECT kind, stage, body, period, abs_ticks
    FROM memory
    WHERE player_id = ${scope.playerId} AND sim_id = ${scope.simId} AND valid = true
    ORDER BY id ASC`)
  return (rows as unknown as {
    kind: string
    stage: string
    body: string
    period: number | null
    abs_ticks: number | string
  }[]).map((r) => {
    if (r.kind !== 'period' && r.kind !== 'stage' && r.kind !== 'soul') {
      throw new TypeError(`invalid memory kind: ${r.kind}`)
    }
    if (!(MEMORY_STAGES as readonly string[]).includes(r.stage)) {
      throw new TypeError(`invalid memory stage: ${r.stage}`)
    }
    const stage = r.stage as MemoryStage
    if (typeof r.abs_ticks !== 'number'
        && (typeof r.abs_ticks !== 'string' || !/^\d+$/.test(r.abs_ticks))) {
      throw new TypeError(`invalid memory abs_ticks: ${r.abs_ticks}`)
    }
    const absTicks = Number(r.abs_ticks)
    if (!Number.isSafeInteger(absTicks) || absTicks < 0) {
      throw new TypeError(`invalid memory abs_ticks: ${r.abs_ticks}`)
    }
    if (r.kind === 'stage' || r.kind === 'soul') {
      if (r.period !== null) throw new TypeError(`${r.kind} memory must not have a period`)
      return { kind: r.kind, stage, body: r.body, period: null, absTicks }
    }
    if (typeof r.period !== 'number' || !Number.isSafeInteger(r.period) || r.period <= 0) {
      throw new TypeError(`invalid period memory period: ${r.period}`)
    }
    return { kind: 'period', stage, body: r.body, period: r.period, absTicks }
  })
}

type PeriodMemory = Extract<MemoryRow, { kind: 'period' }>
type StageMemory = Extract<MemoryRow, { kind: 'stage' }>

export const periodMemories = (rows: readonly MemoryRow[]): PeriodMemory[] =>
  rows.filter((r): r is PeriodMemory => r.kind === 'period').sort((a, b) => a.period - b.period)

export const stageMemories = (rows: readonly MemoryRow[]): StageMemory[] =>
  rows.filter((r): r is StageMemory => r.kind === 'stage')
    .sort((a, b) => ordOf(a.stage) - ordOf(b.stage))

/**
 * The Sim's current soul, or `''` if it has never reflected.
 *
 * The rows arrive in id order, so the newest valid soul revision is the last one — and a save
 * reload that invalidated a discarded future automatically restores the revision before it.
 */
export const currentSoul = (rows: readonly MemoryRow[]): string =>
  rows.filter((r) => r.kind === 'soul').at(-1)?.body ?? ''

/** This stage's period rows — the raw material a stage summary compresses. */
export const periodMemoriesForStage = (
  rows: readonly MemoryRow[], stage: MemoryStage,
): PeriodMemory[] =>
  periodMemories(rows).filter((r) => r.stage === stage)

/**
 * The ordinary-turn view: the last two prior stages plus the current stage's period notes.
 * Oldest→newest, so resolution rises toward the present.
 *
 * `< currentOrdinal` mirrors the durable stage-transition reservation: the current stage's own
 * (not-yet-written) stage row can never appear. `absTicks <= upTo` on period rows is the reload
 * guard: a save reload rewinds the clock, so a note from a
 * future the reload undid must not be shown. Both degrade to `[]`, never throw.
 */
export function currentStageView(
  rows: readonly MemoryRow[], currentOrdinal: number | null, upToAbsTicks: number | null,
): MemoryRow[] {
  if (currentOrdinal === null) return []
  const withinBranch = (row: MemoryRow): boolean =>
    upToAbsTicks === null || row.absTicks <= upToAbsTicks
  const stages = stageMemories(rows)
    .filter((r) => ordOf(r.stage) >= 0 && ordOf(r.stage) < currentOrdinal && withinBranch(r))
    .slice(-2)
  const periods = periodMemories(rows).filter((r) =>
    ordOf(r.stage) === currentOrdinal && withinBranch(r))
  return [...stages, ...periods]
}

/** Render memory rows for a prompt. Empty bodies and soul revisions drop out. */
export function formatMemories(rows: readonly MemoryRow[]): string {
  return rows
    .map((r) => {
      const b = r.body.trim()
      if (b === '' || r.kind === 'soul') return null
      if (r.kind === 'stage') return `When you were ${STAGE_PHRASE[r.stage]}: ${b}`
      return `[period ${r.period}] ${b}`
    })
    .filter((l): l is string => l !== null)
    .join('\n')
}

/**
 * MEMORY — what the Sim did and what happened, across its life. The time-sensitive counterpart to
 * the soul (personality, not time-sensitive).
 *
 * Two kinds of row in `sim.memory`, both model-written:
 *   'period' — one summary of a configured memory window.
 *   'stage'  — one lossy summary of a whole life stage, written on age-up. The compression is the
 *              intended forgetting: small things fade, only what the Sim would still carry remains.
 *
 * The current unflushed stream is NOT here — it is RECENT LIFE (lib/recent-life.ts), rebuilt
 * from the durable sim.decision_log every turn. This file is only the compressed older past.
 *
 * Mirrors recent-life.ts: query + pure selectors + formatter, side by side. The table is tiny
 * (a small number of periods + ≤6 stages), so every consumer fetches all rows for the Sim and
 * filters in TypeScript — one SQL shape, no fragile array binding.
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

/** Every memory row for a Sim, oldest first. */
export async function loadMemories(
  db: Db, scope: { playerId: string; simId: string },
): Promise<MemoryRow[]> {
  const rows = await db.execute(sql`
    SELECT kind, stage, body, period, abs_ticks
    FROM sim.memory
    WHERE player_id = ${scope.playerId} AND sim_id = ${scope.simId} AND valid = true
    ORDER BY id ASC`)
  return (rows as unknown as {
    kind: string
    stage: string
    body: string
    period: number | null
    abs_ticks: number | string
  }[]).map((r) => {
    if (r.kind !== 'period' && r.kind !== 'stage') {
      throw new TypeError(`invalid sim.memory kind: ${r.kind}`)
    }
    if (!(MEMORY_STAGES as readonly string[]).includes(r.stage)) {
      throw new TypeError(`invalid sim.memory stage: ${r.stage}`)
    }
    const stage = r.stage as MemoryStage
    if (typeof r.abs_ticks !== 'number'
        && (typeof r.abs_ticks !== 'string' || !/^\d+$/.test(r.abs_ticks))) {
      throw new TypeError(`invalid sim.memory abs_ticks: ${r.abs_ticks}`)
    }
    const absTicks = Number(r.abs_ticks)
    if (!Number.isSafeInteger(absTicks) || absTicks < 0) {
      throw new TypeError(`invalid sim.memory abs_ticks: ${r.abs_ticks}`)
    }
    if (r.kind === 'stage') {
      if (r.period !== null) throw new TypeError('stage memory must not have a period')
      return { kind: 'stage', stage, body: r.body, period: null, absTicks }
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

/** Render memory rows for a prompt. Empty bodies drop out. */
export function formatMemories(rows: readonly MemoryRow[]): string {
  return rows
    .map((r) => {
      const b = r.body.trim()
      if (b === '') return null
      if (r.kind === 'stage') return `When you were ${STAGE_PHRASE[r.stage]}: ${b}`
      return `[period ${r.period}] ${b}`
    })
    .filter((l): l is string => l !== null)
    .join('\n')
}

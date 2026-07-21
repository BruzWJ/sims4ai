/**
 * MEMORY — what the Sim did and what happened, across its life. The time-sensitive counterpart to
 * the soul (personality, not time-sensitive).
 *
 * Two kinds of row in `sim.memory`, both model-written:
 *   'weekly' — one summary of a sim-week.
 *   'stage'  — one lossy summary of a whole life stage, written on age-up. The compression is the
 *              intended forgetting: small things fade, only what the Sim would still carry remains.
 *
 * The CURRENT week's live event stream is NOT here — it is RECENT LIFE (lib/recent-life.ts), rebuilt
 * from research.decision every turn. This file is only the compressed older past.
 *
 * Mirrors recent-life.ts: query + pure selectors + formatter, side by side. The table is tiny
 * (~19 weekly + ≤6 stage over a whole life), so every consumer fetches all rows for the Sim and
 * filters in TypeScript — one SQL shape, no fragile array binding.
 */
import { sql } from 'drizzle-orm'

import type { Db } from '../../../packages/db/index'
import { MEMORY_STAGES } from './life-stage'

export interface MemoryRow {
  kind: 'weekly' | 'stage'
  stage: string
  body: string
  simWeek: number | null
  absTicks: number | null
}

/** How the Sim refers to a past stage of its own life — never a game term. */
export const STAGE_PHRASE: Record<string, string> = {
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
    SELECT kind, stage, body, sim_week, abs_ticks
    FROM sim.memory
    WHERE player_id = ${scope.playerId} AND sim_id = ${scope.simId}
    ORDER BY id ASC`)
  return (rows as unknown as {
    kind: string; stage: string; body: string; sim_week: number | null; abs_ticks: number | null
  }[]).map((r) => ({
    kind: r.kind === 'stage' ? 'stage' : 'weekly',
    stage: r.stage,
    body: r.body,
    simWeek: r.sim_week === null ? null : Number(r.sim_week),
    absTicks: r.abs_ticks === null ? null : Number(r.abs_ticks),
  }))
}

export const weeklyMemories = (rows: readonly MemoryRow[]): MemoryRow[] =>
  rows.filter((r) => r.kind === 'weekly').sort((a, b) => (a.simWeek ?? 0) - (b.simWeek ?? 0))

export const stageMemories = (rows: readonly MemoryRow[]): MemoryRow[] =>
  rows.filter((r) => r.kind === 'stage').sort((a, b) => ordOf(a.stage) - ordOf(b.stage))

/** This stage's weekly rows — the raw material a stage summary compresses. */
export const weeklyMemoriesForStage = (rows: readonly MemoryRow[], stage: string): MemoryRow[] =>
  weeklyMemories(rows).filter((r) => r.stage === stage)

/**
 * The ORDINARY-TURN view: the last 2 PRIOR stages' stage-summaries + the CURRENT stage's weekly
 * notes. Oldest→newest, so resolution rises toward the present.
 *
 * `< currentOrdinal` on prior stages is the same strict-`<` discipline as claimMemoryStage — the
 * current stage's own (not-yet-written) stage row can never appear. `absTicks <= upTo` on the
 * weeklies is loadRecentLife's reload guard: a save reload rewinds the clock, so a weekly from a
 * future the reload undid must not be shown. Both degrade to `[]`, never throw.
 */
export function currentStageView(
  rows: readonly MemoryRow[], currentOrdinal: number | null, upToAbsTicks: number | null,
): MemoryRow[] {
  if (currentOrdinal === null) return []
  const stages = stageMemories(rows)
    .filter((r) => ordOf(r.stage) >= 0 && ordOf(r.stage) < currentOrdinal)
    .slice(-2)
  const weeks = weeklyMemories(rows).filter((r) =>
    ordOf(r.stage) === currentOrdinal
    && (upToAbsTicks === null || r.absTicks === null || r.absTicks <= upToAbsTicks))
  return [...stages, ...weeks]
}

/** Render memory rows for a prompt. Empty bodies drop out. */
export function formatMemories(rows: readonly MemoryRow[]): string {
  return rows
    .map((r) => {
      const b = r.body.trim()
      if (b === '') return null
      if (r.kind === 'stage') return `When you were ${STAGE_PHRASE[r.stage] ?? r.stage}: ${b}`
      return r.simWeek === null ? b : `[week ${r.simWeek}] ${b}`
    })
    .filter((l): l is string => l !== null)
    .join('\n')
}

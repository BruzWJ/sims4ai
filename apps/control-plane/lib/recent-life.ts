/**
 * RECENT LIFE — the Sim's own account of its current unflushed memory period.
 *
 * Read straight from `sim.decision_log`, the DURABLE per-turn record (not `research.decision`, which
 * is batched and may drop a row under load — a hole here would read as amnesia the platform can't
 * tell from real memory decay). One row per responded turn; the render is a narrated chain:
 *
 *   - a DELIBERATED decision carries the model's own sentence  → "want to make eggs because I'm starving"
 *   - an AUTOPILOT act (drive / survival fallback) has no reason → the bare label, "grabbed a plate"
 *   - a THOUGHT the Sim let pass                                → "too wiped for the gym, letting it pass"
 *
 * Only a settled adverse outcome (`failed`/`gone`/…) earns a `[bracket]`; a success is the silent
 * default. The chain reads as what the Sim did and why, not a log of triggers and menu labels.
 *
 * The save-reload problem is a bound on `abs_ticks`, the monotonic tick count: a reload rewinds the
 * clock, so a line from a future the reload undid must not be shown. It CANNOT be `sim_day`, which is
 * a weekday index that wraps 0..6 (decompiled EA `date_and_time.py`) and would empty the window every
 * Sunday.
 */
import { sql } from 'drizzle-orm'

import type { Db } from '../../../packages/db/index'
import { scopeKey } from '../../../packages/db/index'

export interface LifeEntry {
  /** The agent's own first-person line; `null` for an autopilot act (renders as the bare `action`). */
  reason: string | null
  /** Humanised affordance label. `null` for a pure thought. */
  action: string | null
  /** What the game reported back: `acted`, `failed`, `gone`… `null` while still in flight. */
  status: string | null
  /** The action this turn was a consequence of, if any (the causal chain). */
  causedBy: string | null
  simDay: number | null
  simHour: number | null
}

/**
 * The Sim's decisions for a bounded window, oldest first so it reads as a narrative.
 *
 * Nothing extra is stored for this: it is the durable operational record, rebuilt into the prompt on
 * every turn. Kept: any turn the SIM lived through — it acted (deliberately or on autopilot), or it
 * thought and chose to sit with it. Dropped: operational-only rows with neither authored prose nor
 * an action label, including recorded world gates and `fallback_no_actions`; pre-admission throttle
 * and busy-heartbeat requests never write a row in the first place.
 */
export async function loadRecentLife(
  db: Db,
  scope: { playerId: string; simId: string },
  opts: {
    upToAbsTicks?: number | null
    sinceAbsTicks?: number | null
    afterDecisionId?: number | null
    throughDecisionId?: number | null
  } = {},
): Promise<LifeEntry[]> {
  const upTo = opts.upToAbsTicks ?? null
  const since = opts.sinceAbsTicks ?? null
  const afterId = opts.afterDecisionId ?? null
  const throughId = opts.throughDecisionId ?? null
  const key = scopeKey([scope.playerId, scope.simId])

  const rows = await db.execute(sql`
    SELECT description, action_label, status, caused_by, sim_day, sim_hour
    FROM sim.decision_log
    WHERE scope = ${key}
      -- an act or a thought; a row is always one of the two, this just future-proofs the read
      AND (description IS NOT NULL OR action_label IS NOT NULL)
      AND (${upTo}::bigint IS NULL OR abs_ticks IS NULL OR abs_ticks <= ${upTo}::bigint)
      -- Ticks reject discarded-future rows after a rewind; ids partition equal-tick rows exactly.
      AND (${since}::bigint IS NULL OR abs_ticks IS NULL OR abs_ticks >= ${since}::bigint)
      AND (${afterId}::bigint IS NULL OR id > ${afterId}::bigint)
      AND (${throughId}::bigint IS NULL OR id <= ${throughId}::bigint)
    ORDER BY id ASC`)

  return (rows as unknown as {
    description: string | null
    action_label: string | null
    status: string | null
    caused_by: string | null
    sim_day: number | null
    sim_hour: number | null
  }[])
    .map((r) => ({
      reason: r.description,
      action: r.action_label,
      status: r.status,
      causedBy: r.caused_by,
      simDay: r.sim_day,
      simHour: r.sim_hour,
    }))
}

/**
 * Render for the prompt: one line per decision, oldest first.
 *
 * The sentence IS the line. A deliberated decision reads in the Sim's own voice; an autopilot act
 * reads as the bare thing it did, so reflex is visibly lighter than choice and nothing synthetic is
 * invented for it. A failed action is marked so the Sim does not repeat one that cannot succeed —
 * without it, by the next turn its own history says it simply did the thing.
 */
export function formatRecentLife(entries: readonly LifeEntry[]): string {
  return entries
    .map((e) => {
      const when =
        e.simDay === null ? '' : `day ${e.simDay}${e.simHour === null ? '' : ` ${e.simHour}:00`} — `
      const desc = e.reason === null ? '' : e.reason.trim()
      const isAct = e.action !== null && e.action !== ''

      // A current decision is either still awaiting its result (`null`) or has one exact executor
      // status. Only a real adverse outcome earns a marker.
      const settled = e.status === null || e.status === 'acted'
      const outcome = isAct && !settled ? ` [${e.status}]` : ''

      // Deliberated act OR a thought: the model's own sentence is the whole line.
      if (desc !== '') return `${when}${desc}${outcome}`
      // Autopilot act: the bare label, no invented reason.
      if (isAct) return `${when}${e.action}${outcome}`
      // A malformed/non-narrative operational row is not part of remembered life.
      return null
    })
    .filter((line): line is string => line !== null)
    .join('\n')
}

/**
 * RECENT LIFE — what the Sim just did, and why.
 *
 * Read straight from `research.decision`. There is no separate journal, deliberately: a journal
 * entry was `{trigger, action, reason, ts, game_time}` and a decision row already stores every
 * one of those plus the outcome. Writing both meant recording the same fact twice, down two
 * paths that could disagree about what the Sim did.
 *
 * The save-reload problem solves itself here too. The sim clock goes BACKWARDS when a player
 * reloads, so entries describing a future the save undid must not be shown — otherwise the Sim
 * "remembers" things that never happened. That is a `WHERE sim_day/sim_hour <= now` on this
 * query, not a background repair job that has to find and quarantine rows after the fact.
 */
import { sql } from 'drizzle-orm'

import type { Db } from '../../../packages/db/index'

/** How many events the Sim carries. Older ones fall off the end and are gone from its head. */
export const WINDOW = 24

export interface LifeEntry {
  trigger: string | null
  action: string | null
  reason: string | null
  /** What the game reported back: `acted`, `failed`, `gone`… `null` while still in flight. */
  status: string | null
  simDay: number | null
  simHour: number | null
}

/**
 * The Sim's last {@link WINDOW} events, oldest first so it reads as a narrative.
 *
 * Nothing is stored for this. It is rebuilt from the record on every turn, which is why there is no
 * memory table and no memory tool: a model cannot forget to write its memory, cannot write more of
 * it by being verbose, and cannot be compared unfavourably for using the mechanism less. Every
 * model gets the same window on the same terms.
 *
 * Kept: any turn the SIM lived through — it acted, or it thought and chose not to. A thought
 * occupies a slot exactly like an action does and ages out the same way, which is the whole of the
 * inner-voice mechanism.
 *
 * Dropped: turns the SERVER refused before anything happened — fast-forward, off-lot, deduped,
 * budget, no-actions. Those are essential to the research record and are not part of anyone's lived
 * experience; feeding them to the model spends tokens narrating our own bookkeeping.
 *
 * The predicate is "did the Sim do or think something", NOT `used_llm`. Using `used_llm` looked
 * right and was badly wrong: the deterministic drive layer records `usedLlm: false`, and it
 * produces MOST of what the Sim does. Filtering on it meant every action the Sim took on its own
 * initiative was excluded from its own memory — it could remember conversations and nothing else.
 * The Sim is present for a drive act; it is the MODEL that was not.
 *
 * The save-reload problem is handled by a bound on `abs_ticks`, the monotonic tick count. When a
 * player loads an earlier save the clock goes BACKWARDS, so entries describing a future the save
 * undid must not be shown — otherwise the Sim "remembers" things that never happened. A bound on
 * this query handles it, rather than a repair job that quarantines rows after the fact.
 *
 * It must be `abs_ticks` and CANNOT be `sim_day`. The game's `DateAndTime.day()` is
 * `absolute_seconds() / SECONDS_PER_DAY % DAYS_PER_WEEK` — a weekday index that wraps every 7 days
 * (decompiled EA `simulation/date_and_time.py`, unchanged 2014→2025). Bounding on it emptied the
 * window every Sunday, because nothing is less than 0, and discarded the back half of the previous
 * week every Wednesday. It also never caught the case it existed for: a reload landing on the same
 * weekday passes straight through. Weekly amnesia is indistinguishable from the memory decay this
 * platform exists to measure, which is what made it worth a migration to fix properly.
 */
export async function loadRecentLife(
  db: Db,
  scope: { playerId: string; simId: string },
  opts: { limit?: number; upToAbsTicks?: number | null; sinceAbsTicks?: number | null } = {},
): Promise<LifeEntry[]> {
  const limit = opts.limit ?? WINDOW
  const upTo = opts.upToAbsTicks ?? null
  const since = opts.sinceAbsTicks ?? null

  // The outcome comes from a LATERAL taking the LATEST tool_call row, not a plain join: a dispatch
  // and its result are two rows carrying the same tool_call_id, so a plain join would double every
  // acted entry and show the stale `dispatched` state half the time.
  const rows = await db.execute(sql`
    SELECT d.trigger, d.action_label, d.reason, d.sim_day, d.sim_hour, tc.status
    FROM research.decision d
    JOIN research.sim s ON s.sim_uid = d.sim_uid
    LEFT JOIN LATERAL (
      SELECT t.status FROM research.tool_call t
      WHERE t.decision_uid = d.decision_uid
      ORDER BY t.ts DESC LIMIT 1
    ) tc ON true
    WHERE s.player_id = ${scope.playerId}
      AND s.sim_id = ${scope.simId}
      AND (d.action_label IS NOT NULL OR d.reason IS NOT NULL)
      AND (${upTo}::bigint IS NULL OR d.abs_ticks IS NULL OR d.abs_ticks <= ${upTo}::bigint)
      -- Lower bound for the weekly reflection: everything SINCE the Sim last reflected, not just
      -- the 24 most recent. The reflection consolidates a whole week; the ordinary turn shows the
      -- last 24. Same query, two windows.
      AND (${since}::bigint IS NULL OR d.abs_ticks IS NULL OR d.abs_ticks >= ${since}::bigint)
    ORDER BY d.ts DESC
    LIMIT ${limit}`)

  return (rows as unknown as {
    trigger: string | null
    action_label: string | null
    reason: string | null
    status: string | null
    sim_day: number | null
    sim_hour: number | null
  }[])
    .map((r) => ({
      trigger: r.trigger,
      action: r.action_label,
      reason: r.reason,
      status: r.status,
      simDay: r.sim_day,
      simHour: r.sim_hour,
    }))
    .reverse()
}

/**
 * Render for the prompt: one line per event, in the Sim's own voice where it gave a reason.
 *
 * Each line carries what happened, what the Sim did about it, and how that turned out. The trigger
 * used to be selected here and then thrown away at formatting, so the Sim could see that it made
 * breakfast and never why — every entry read as an unprompted impulse.
 *
 * A failed action is marked. Without it a Sim repeats an action that cannot succeed forever: it
 * learns of the failure inside the turn, and by the next turn its own history says it simply did
 * the thing. Only failure is rendered — annotating every success with "(worked)" spends tokens
 * stating the default.
 */
export function formatRecentLife(entries: readonly LifeEntry[]): string {
  return entries
    .map((e) => {
      const when =
        e.simDay === null ? '' : `day ${e.simDay}${e.simHour === null ? '' : ` ${e.simHour}:00`} — `
      const because = e.reason === null || e.reason === '' ? '' : ` (${e.reason})`

      // No action: the Sim thought about it and let it pass. The thought IS the entry.
      if (e.action === null || e.action === '') {
        const thought = e.reason === null || e.reason === '' ? 'let it pass' : e.reason
        return `${when}${e.trigger === null || e.trigger === '' ? '' : `${e.trigger} — `}thought: ${thought}`
      }

      // `dispatched` is NOT a failure — it means the game has not reported back yet, which is the
      // normal state of the most recent action, since the result arrives on a LATER request. Marking
      // it told the Sim its latest act had gone wrong, in the vocabulary of an internal state
      // machine. Only a real adverse outcome is worth a mark.
      const settled = e.status === null || e.status === '' || e.status === 'acted' || e.status === 'dispatched'
      const outcome = settled ? '' : ` [${e.status}]`
      const cause = e.trigger === null || e.trigger === '' ? '' : `${e.trigger} — `
      return `${when}${cause}${e.action}${outcome}${because}`
    })
    .join('\n')
}

/**
 * RECENT LIFE — the Sim's own account of its current unflushed memory period.
 *
 * Read straight from `decision`, the one per-turn record, filtered to the outcomes the Sim
 * actually LIVED — a refusal we issued is our bookkeeping, and rendering it as a beat of the
 * Sim's life would put the server's own voice in the Sim's memory. One row per lived turn; the
 * render is a narrated chain:
 *
 *   - a DELIBERATED decision carries the model's own sentence  → "want to make eggs because I'm starving"
 *   - an AUTOPILOT act (drive / survival fallback) has no reason → the bare label, "grabbed a plate"
 *   - a THOUGHT the Sim let pass                                → "too wiped for the gym, letting it pass"
 *
 * Only a settled adverse outcome (`failed`/`gone`/…) earns a `[bracket]`; a success is the silent
 * default — which holds because a pick that ran nothing (`opened`, a drill-down into its own
 * choices) is stripped of its action id and label at settlement (`agent.ts`), so it reaches this
 * read as the intent it was and can never render as a completed act. The chain reads as what the
 * Sim did and why, not a log of triggers and menu labels.
 *
 * The save-reload problem is a bound on `abs_ticks`, the monotonic tick count: a reload rewinds the
 * clock, so a line from a future the reload undid must not be shown. It CANNOT be `sim_day`, which is
 * a weekday index that wraps 0..6 (decompiled EA `date_and_time.py`) and would empty the window every
 * Sunday.
 */
import { sql } from 'drizzle-orm'

import { LIVED_OUTCOMES, type Db } from '../../../packages/db/index'
import type { LifeMessage } from './prompts'

export interface LifeEntry {
  /** The agent's own first-person line; `null` for an autopilot act. */
  reason: string | null
  /** Humanised action label. `null` for a pure thought. */
  actionLabel: string | null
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
 * thought and chose to sit with it. Dropped: the server's own refusals, and rows with neither
 * authored prose nor an action label — recorded world gates, `no_actions`, and the reflections
 * whose text belongs in `memory` rather than in the Sim's account of its week. Pre-admission
 * throttle and busy-heartbeat requests never write a row in the first place.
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

  const rows = await db.execute(sql`
    SELECT description, action_label, status, caused_by, sim_day, sim_hour
    FROM decision
    WHERE player_id = ${scope.playerId} AND sim_id = ${scope.simId}
      AND outcome IN (${sql.join(LIVED_OUTCOMES.map((o) => sql`${o}`), sql`, `)})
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
      actionLabel: r.action_label,
      status: r.status,
      causedBy: r.caused_by,
      simDay: r.sim_day,
      simHour: r.sim_hour,
    }))
}

/** A dispatch id is a uuid; it is machinery, and must never be spoken as if it were a thing done. */
const SPEAKABLE = (value: string | null): value is string =>
  value !== null && value.trim() !== ''
  && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim())

/**
 * The lived past as the conversation it actually was.
 *
 * The Sim's recorded sentence is an ASSISTANT turn, because it is the thing the Sim itself said —
 * replaying it as narration inside the system prompt is what made the whole context read as a
 * dossier about someone else. What prompted it, and how it turned out, are USER turns, because
 * the world is what says those.
 *
 * An adverse outcome is reported by the world rather than folded into the Sim's own sentence: it
 * used to render as `I put the dish on [failed]`, which puts a status code in the Sim's mouth.
 */
export function lifeAsTurns(entries: readonly LifeEntry[]): LifeMessage[] {
  const turns: LifeMessage[] = []
  for (const entry of entries) {
    const said = (entry.reason ?? '').trim()
    const did = SPEAKABLE(entry.actionLabel) ? entry.actionLabel : null
    // A row that is neither a sentence nor a thing done is not part of a remembered life, and
    // must not even prompt a turn.
    if (said === '' && did === null) continue

    if (said !== '') {
      // SOMETHING prompted this, and the world is what says it. Where the causal chain is known
      // it says so; otherwise all we truthfully know is that time moved. Saying nothing is not an
      // option: every entry would become an assistant turn, `conversation` would merge them into
      // one, that one would lead, and a leading assistant turn is dropped — which is how
      // twenty-four remembered turns reached the model as none at all.
      turns.push({
        role: 'user',
        content: SPEAKABLE(entry.causedBy)
          ? `You finished ${entry.causedBy} — what now?`
          : 'A while later.',
      })
      turns.push({ role: 'assistant', content: said })
    } else {
      // Autopilot: the body moved without deliberation. The world reporting it IS the prompt, so
      // nothing synthetic is put in the Sim's voice and no extra turn is invented.
      turns.push({
        role: 'user',
        content: `Without deciding to, you found yourself doing ${did}.`,
      })
    }

    const settled = entry.status === null || entry.status === 'acted'
    if (!settled && did !== null) {
      turns.push({ role: 'user', content: `${did} did not work.` })
    }
  }
  return turns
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
      const hasActionLabel = e.actionLabel !== null && e.actionLabel !== ''

      // A current decision is either still awaiting its result (`null`) or has one exact executor
      // status. Only a real adverse outcome earns a marker.
      const settled = e.status === null || e.status === 'acted'
      const outcome = settled ? '' : ` [${e.status}]`
      // Deliberated act OR a thought: the model's own sentence is the whole line.
      if (desc !== '') return `${when}${desc}${outcome}`
      // Autopilot act: the bare label, no invented reason.
      if (hasActionLabel) return `${when}${e.actionLabel}${outcome}`
      // A malformed/non-narrative operational row is not part of remembered life.
      return null
    })
    .filter((line): line is string => line !== null)
    .join('\n')
}

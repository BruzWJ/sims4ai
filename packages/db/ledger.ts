/**
 * The decision ledger: dedupe, lease, and the per-hour call counter.
 *
 * These are **correctness primitives**, not telemetry. Read docs/PORTING.md §C before changing
 * anything here.
 *
 * The one rule that matters: `claim` and `acquireLease` are SINGLE statements. In the original
 * Python they were a SELECT followed by an INSERT, which was safe only by accident — the code
 * was synchronous, so nothing could interleave between the two. Every statement here is an
 * `await`, a genuine yield point, so two events sharing a dedupe key would both observe "free"
 * and both act. Do not express these through the query builder if it splits them.
 */
import { sql } from 'drizzle-orm'

import type { Db } from './client'

export type Scope = readonly [playerId: string, simId: string]

/** NUL is the only byte Postgres text cannot store; a pipe in a player_id would collide. */
export const scopeKey = (s: Scope): string => `${s[0]}\u001F${s[1]}`

export const nowSeconds = (): number => Date.now() / 1000

export type ClaimResult = 'ok' | 'duplicate'

/**
 * Claim a (scope, dedupeKey) unless it was claimed within the TTL.
 *
 * `DO NOTHING` would be WRONG here: it never refreshes `claimed_at`, so an expired key would
 * keep colliding and the Sim would be deduped forever. `now` is computed by the caller, not by
 * the database, so a TTL of 0 still means "never dedupe".
 */
export async function claim(
  db: Db, dedupeKey: string, scope: Scope, eventId: string, ttlSeconds = 90,
): Promise<ClaimResult> {
  const now = nowSeconds()
  const rows = await db.execute(sql`
    INSERT INTO sim.dedupe (scope, dedupe_key, event_id, claimed_at)
    VALUES (${scopeKey(scope)}, ${dedupeKey}, ${eventId}, ${now})
    ON CONFLICT (scope, dedupe_key) DO UPDATE
      SET event_id = EXCLUDED.event_id, claimed_at = EXCLUDED.claimed_at
      WHERE sim.dedupe.claimed_at <= EXCLUDED.claimed_at - ${ttlSeconds}
    RETURNING 1 AS claimed`)
  return rows.length > 0 ? 'ok' : 'duplicate'
}

/**
 * Grant a lease unless a live one is held by a DIFFERENT request.
 *
 * Single statement for the same reason as `claim`. This is also the guarantee a file-local
 * SQLite lease could never provide: it was invisible to a second process, so two servers would
 * each believe they held it.
 */
export async function acquireLease(
  db: Db, scope: Scope, requestId: string, ttlSeconds = 120,
): Promise<boolean> {
  const now = nowSeconds()
  const rows = await db.execute(sql`
    INSERT INTO sim.lease (scope, request_id, expires_at)
    VALUES (${scopeKey(scope)}, ${requestId}, ${now + ttlSeconds})
    ON CONFLICT (scope) DO UPDATE
      SET request_id = EXCLUDED.request_id, expires_at = EXCLUDED.expires_at
      WHERE sim.lease.expires_at <= ${now} OR sim.lease.request_id = EXCLUDED.request_id
    RETURNING 1 AS acquired`)
  return rows.length > 0
}

export async function releaseLease(db: Db, scope: Scope, requestId?: string): Promise<void> {
  if (requestId === undefined) {
    await db.execute(sql`DELETE FROM sim.lease WHERE scope = ${scopeKey(scope)}`)
  } else {
    await db.execute(sql`
      DELETE FROM sim.lease WHERE scope = ${scopeKey(scope)} AND request_id = ${requestId}`)
  }
}

export async function renewLease(
  db: Db, scope: Scope, requestId: string, ttlSeconds = 120,
): Promise<void> {
  await db.execute(sql`
    UPDATE sim.lease SET expires_at = ${nowSeconds() + ttlSeconds}
    WHERE scope = ${scopeKey(scope)} AND request_id = ${requestId}`)
}

export async function hasLease(db: Db, scope: Scope): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT expires_at FROM sim.lease WHERE scope = ${scopeKey(scope)}`)
  const row = rows[0] as { expires_at: number } | undefined
  return row !== undefined && Number(row.expires_at) > nowSeconds()
}


/* ─── decision log: counter, loop guard, novelty damping ───────────────────── */

export interface DecisionRecord {
  eventId?: string | null
  trigger?: string | null
  actionHash?: string | null
  /** Humanised affordance label — what the render falls back to for an autopilot act with no reason. */
  actionLabel?: string | null
  /** The agent's own first-person line. Null for autopilot acts, which read as the bare label. */
  description?: string | null
  usedLlm?: boolean | null
  causedBy?: string | null
  absTicks?: number | null
  simDay?: number | null
  simHour?: number | null
}

export async function noteDecision(
  db: Db, scope: Scope, opts: DecisionRecord = {},
): Promise<void> {
  await db.execute(sql`
    INSERT INTO sim.decision_log
      (scope, event_id, trigger, action_hash, action_label, description, used_llm, caused_by,
       abs_ticks, sim_day, sim_hour, ts)
    VALUES (${scopeKey(scope)}, ${opts.eventId ?? null}, ${opts.trigger ?? null},
            ${opts.actionHash ?? null}, ${opts.actionLabel ?? null}, ${opts.description ?? null},
            ${opts.usedLlm ?? null}, ${opts.causedBy ?? null}, ${opts.absTicks ?? null},
            ${opts.simDay ?? null}, ${opts.simHour ?? null}, ${nowSeconds()})`)
}

/**
 * Write back the game's outcome onto the decision it belongs to, keyed by the originating event.
 *
 * The act is dispatched on one request and the game reports the result on a LATER one carrying only
 * the request_id (= the event_id we stamped on the row). Forward-only in spirit: we only ever move a
 * row from no-status to a real status, so a duplicate or out-of-order report cannot un-mark a
 * failure the Sim already learned about. A missing row (never happens on a real act) is a silent
 * no-op, never an error.
 */
export async function recordDecisionOutcome(
  db: Db, scope: Scope, eventId: string, status: string,
): Promise<void> {
  if (eventId === '' || status === '') return
  await db.execute(sql`
    UPDATE sim.decision_log SET status = ${status}
    WHERE scope = ${scopeKey(scope)} AND event_id = ${eventId} AND status IS NULL`)
}

/**
 * Decisions in the recent window.
 *
 * WINDOWED deliberately. Counting every decision ever recorded — with nothing pruning the table
 */
export async function decisionsThisSession(
  db: Db, scope: Scope, windowSeconds = 86_400,
): Promise<number> {
  const rows = await db.execute(sql`
    SELECT count(*)::int AS n FROM sim.decision_log
    WHERE scope = ${scopeKey(scope)} AND ts >= ${nowSeconds() - windowSeconds}`)
  return Number((rows[0] as { n: number } | undefined)?.n ?? 0)
}

export async function consecutiveSameAction(
  db: Db, scope: Scope, actionHash: string,
): Promise<number> {
  const rows = await db.execute(sql`
    SELECT action_hash FROM sim.decision_log
    WHERE scope = ${scopeKey(scope)} ORDER BY id DESC LIMIT 50`) as { action_hash: string }[]
  let n = 0
  for (const r of rows) {
    if (r.action_hash !== actionHash) break
    n += 1
  }
  return n
}

export async function recentActionIds(db: Db, scope: Scope, n = 3): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT action_hash FROM sim.decision_log
    WHERE scope = ${scopeKey(scope)} AND action_hash IS NOT NULL
    ORDER BY id DESC LIMIT ${n}`) as { action_hash: string }[]
  return rows.map((r) => r.action_hash)
}

/* ─── rate accounting ──────────────────────────────────────────────────────── */

/**
 * Count one model call against the per-hour budget, BEFORE the response is known.
 *
 * Only the fact and the time. What the call COST lives once, in `research.llm_call`. Keeping a
 * second copy here is how the two drift apart.
 *
 * Must be called for EVERY model call including the resume inside the tool loop — an
 * LLM-driven action costs two calls and the original counted one. PORTING.md A4.
 */
export async function noteLlmCall(
  db: Db, scope: Scope, opts: { requestId?: string | null; trigger?: string | null } = {},
): Promise<void> {
  await db.execute(sql`
    INSERT INTO sim.llm_call (scope, ts, request_id, trigger)
    VALUES (${scopeKey(scope)}, ${nowSeconds()}, ${opts.requestId ?? null},
            ${opts.trigger ?? null})`)
}

/**
 * Seconds since this Sim last did or thought anything, or `null` if it never has.
 *
 * Reads `sim.decision_log`, whose `ts` is written on every path where the Sim RESPONDED — the
 * drive layer acting, the model acting, and the model choosing to sit with a thought. It is NOT
 * written for events the server gated away, which is what makes it the right clock for pacing: a
 * Sim that has been refused for six hours has not been living, and throttling it further would
 * measure our own bookkeeping.
 *
 * `sim.*` and not `research.*`, like every other gate: the research writer batches and may drop,
 * and a gate reading a droppable table would let a Sim act at a rate its own record could not
 * reproduce.
 */
export async function secondsSinceLastDecision(db: Db, scope: Scope): Promise<number | null> {
  const rows = await db.execute(sql`
    SELECT max(ts) AS last FROM sim.decision_log WHERE scope = ${scopeKey(scope)}`)
  const last = (rows[0] as { last: number | string | null } | undefined)?.last
  if (last === null || last === undefined) return null
  return nowSeconds() - Number(last)
}

export async function llmCallsLastHour(db: Db, scope: Scope): Promise<number> {
  const rows = await db.execute(sql`
    SELECT count(*)::int AS n FROM sim.llm_call
    WHERE scope = ${scopeKey(scope)} AND ts >= ${nowSeconds() - 3600}`)
  return Number((rows[0] as { n: number } | undefined)?.n ?? 0)
}

/**
 * What this Sim has spent, in USD, since `since` (epoch seconds).
 *
 * Reads `research.llm_call`, which is the single source of truth for cost — the operational
 * counter deliberately stores only timestamps (A1/A4). That means this figure can lag by up to
 * one writer flush interval, which is why it gates a CUMULATIVE budget (a slow-moving number)
 * and not the per-hour call cap (which must be exact and therefore counts rows in `sim.*`).
 *
 * Summed in Postgres as `numeric`, never in JavaScript: adding costs as floats reintroduces
 * exactly the rounding A1 exists to prevent.
 */
export async function spendSince(db: Db, scope: Scope, since: number): Promise<string> {
  const rows = await db.execute(sql`
    SELECT coalesce(sum(l.cost_usd), 0)::text AS total
    FROM research.llm_call l
    JOIN research.sim s ON s.sim_uid = l.sim_uid
    WHERE s.player_id = ${scope[0]} AND s.sim_id = ${scope[1]}
      AND l.ts >= to_timestamp(${since})`)
  const row = rows[0] as { total: string } | undefined
  return row?.total ?? '0'
}

/** Compare two decimal strings without going through a float. */
export function exceedsBudget(spent: string, budget: string | null): boolean {
  if (budget === null || budget === '') return false
  const a = Number.parseFloat(spent)
  const b = Number.parseFloat(budget)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  // Float comparison is fine HERE — a threshold test, not accumulation. The stored values stay
  // exact decimal strings; only this one comparison is approximate, and being a fraction of a
  // cent off on "have I hit my cap" is immaterial.
  return a >= b
}

/* ─── the soul ─────────────────────────────────────────────────────────────── */

/**
 * Record which sim-week a Sim was first seen in, WITHOUT reflecting on it.
 *
 * A Sim that has never been seen has nothing to reflect on — a soul written about an empty life is
 * noise, and worse, it is the model inventing a person rather than describing one. So first sight
 * only marks the clock; the first real reflection lands a week later.
 */
export async function seedSoulWeek(db: Db, scope: Scope, week: number): Promise<void> {
  await db.execute(sql`
    UPDATE sim.config SET soul_week = ${week}
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND soul_week IS NULL`)
}

/**
 * Buy exactly one sim-week of reflection, or lose the race.
 *
 * ONE STATEMENT, like every other correctness primitive in this file. Reflection costs a model
 * call, and the heartbeat fans out across a household on a timer — so two events can arrive for the
 * same Sim in the same week concurrently. Read-then-write would let both through and the Sim would
 * reflect twice, paying twice and amending its own soul on top of an amendment it has not seen.
 *
 * `soul_week < week`, NOT `<>`: reloading a save rewinds the sim clock, and a rewind must never
 * re-buy a week already paid for. `IS NOT NULL` because a Sim that has never been seeded is not
 * eligible — {@link seedSoulWeek} handles first sight.
 */
export async function claimSoulWeek(db: Db, scope: Scope, week: number): Promise<boolean> {
  const rows = await db.execute(sql`
    UPDATE sim.config SET soul_week = ${week}
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND soul_week IS NOT NULL AND soul_week < ${week}
    RETURNING 1`)
  return (rows as unknown as unknown[]).length > 0
}

/**
 * Write the Sim's amended soul. The ONLY write path for the `soul` column.
 *
 * The control-plane PATCH route refuses them (`z.strictObject`) and the UI renders them read-only,
 * so a human cannot reach here. A soul a researcher wrote is not evidence of anything a model did.
 */
export async function writeSoul(db: Db, scope: Scope, soul: string): Promise<void> {
  await db.execute(sql`
    UPDATE sim.config SET soul = ${soul}, updated_at = now()
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}`)
}


/* ─── memory & life stage ──────────────────────────────────────────────────── */

/** Record the stage a Sim was first SEEN in, without summarising — there is no prior stage yet. */
export async function seedMemoryStage(
  db: Db, scope: Scope, ordinal: number, absTicks: number | null,
): Promise<void> {
  await db.execute(sql`
    UPDATE sim.config SET memory_stage = ${ordinal}, stage_start_ticks = ${absTicks}
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND memory_stage IS NULL`)
}

/**
 * Claim an age-up: advance the recorded stage forward, exactly once.
 *
 * `< ordinal`, not `<>`: a save reload can rewind the age, and a rewind must never re-claim a
 * transition already summarised. Returns true only for the caller that won the advance.
 */
export async function claimMemoryStage(
  db: Db, scope: Scope, ordinal: number, absTicks: number | null,
): Promise<boolean> {
  const rows = await db.execute(sql`
    UPDATE sim.config SET memory_stage = ${ordinal}, stage_start_ticks = ${absTicks}
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND memory_stage IS NOT NULL AND memory_stage < ${ordinal}
    RETURNING 1`)
  return (rows as unknown as unknown[]).length > 0
}

/** Write a memory row. `ON CONFLICT DO NOTHING` pairs with memory_weekly_uq for weekly idempotency. */
export async function writeMemory(
  db: Db, scope: Scope,
  m: { kind: 'weekly' | 'stage'; stage: string; body: string; simWeek?: number | null; absTicks?: number | null },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, sim_week, abs_ticks)
    VALUES (${scope[0]}, ${scope[1]}, ${m.kind}, ${m.stage}, ${m.body}, ${m.simWeek ?? null}, ${m.absTicks ?? null})
    ON CONFLICT DO NOTHING`)
}

/** Mark the aspiration chosen — the set-once flag. The offer is gated off after this. */
export async function markAspirationSet(db: Db, scope: Scope): Promise<void> {
  await db.execute(sql`
    UPDATE sim.config SET aspiration_set = true
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}`)
}

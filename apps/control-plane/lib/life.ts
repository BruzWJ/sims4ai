/**
 * The Sim-life query layer — every read behind the life timeline, and nothing else.
 *
 * This replaces `lib/arena.ts`. It keeps the two properties that made the Arena projection worth
 * having and drops the run-list framing that a per-life timeline made obsolete:
 *
 * - **Ownership is in the SQL, never in the page.** Every function scopes by the authenticated
 *   `user_id`, resolving a Sim by its stable `sim_id` (the engine key that survives a rename, a
 *   reload, a lot change and a household move). `household_id` is a readable URL prefix the page
 *   checks and redirects on — it is never the lookup key. The gate is the `owned` CTE below:
 *   `sim.user_id` is held provably equal to `player.user_id` by `sim_owner_fk`, so filtering it is
 *   the same tenancy proof the Arena got by joining through `player`, one join shorter.
 *
 * - **Every count / sum / cost / bigint crosses into the UI as an EXACT STRING.** PostgreSQL's
 *   `count` and integer `sum` are int8, cost is numeric, and `decision.id` / `abs_ticks` are
 *   bigints that also appear in URLs. Coercing any of them through JavaScript `Number` would make
 *   a monitoring screen the first place the supposedly exact experimental record becomes lossy, so
 *   they are cast `::text` in SQL and stay strings all the way to the browser (ARCHITECTURE.md §7).
 *   int4 columns (token counts, sim_day/sim_hour) and float8 (`latency_ms`) are returned as numbers
 *   because they cannot exceed 2^53 and a JS number represents them exactly.
 *
 * Ordering is always `decision.id` — never `ts`, never `abs_ticks`, never `sim_day`. The game's
 * clock moves BACKWARD on a save reload, so `abs_ticks` is descriptive, not an order; a backward
 * jump in it is a REWIND, exposed as a branch boundary by `getSegmentBoundaries` rather than
 * silently re-sorted away. Pagination is keyset on `decision.id`, never OFFSET — a life is still
 * being appended to while it is read, so OFFSET would duplicate and skip turns.
 *
 * The row list (`listTurns`) obeys a strict column ALLOWLIST: it never names `prompt_text`,
 * `reasoning_text`, `response_text`, `character_sheet` or `memory.body`. On Postgres those are
 * TOASTed, and selecting them into a 50-row page detoasts megabytes through the RSC payload.
 * `getTurn` is the ONE function permitted to read them, one decision at a time.
 */
import { sql, type SQL } from 'drizzle-orm'

import type { Db } from '../../../packages/db/index'
import { REFUSAL_OUTCOMES } from '../../../packages/db/index'

/**
 * One sim-day in absolute game ticks — the L0 grid's cell width.
 *
 * Currently duplicated as `DAY_TICKS` (decide.ts) and `SIM_DAY_TICKS` (ledger.ts); build-order
 * step 1 collapses all three into one exported symbol. Kept local here because neither is exported
 * yet and this module is not permitted to widen ledger.ts.
 */
const SIM_DAY_TICKS = 2_160_000

/** Anything that can run a statement — the pool, or a caller-owned transaction. */
type Executor = Pick<Db, 'execute'>

/**
 * The tenancy gate, as a CTE. Resolving by `sim_id` alone (never household) is deliberate: it is
 * the one key that survives every mutable fact about a Sim. In the ordinary case this binds one
 * `(player_id, sim_id)`; a single account with two game installs whose saves happen to share a
 * `sim_id` binds both, which is why `resolveSim` returns a list the page disambiguates.
 */
function owned(userId: string, simId: string): SQL {
  return sql`owned AS (
    SELECT player_id, sim_id FROM sim WHERE sim_id = ${simId} AND user_id = ${userId}
  )`
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value)
}

/* ─── resolution: sim_id → the owned life(ves) ─────────────────────────────── */

export interface ResolvedSim {
  playerId: string
  simId: string
  simName: string | null
  /** CURRENT household — the page redirects to this when the URL segment is stale. */
  householdId: string
  householdName: string
  status: string
  model: string | null
  provider: string | null
}

/**
 * Resolve a `sim_id` within one account's owned Sims. Returns 0 rows (→ `notFound()`), 1 (render),
 * or >1 (the two-install case → a disambiguation list; there is no unique index on `sim_id` alone).
 * Each row carries its current `household_id` so the page can detect a stale URL prefix and
 * `redirect()` to the canonical path.
 */
export async function resolveSim(db: Executor, userId: string, simId: string): Promise<ResolvedSim[]> {
  const rows = (await db.execute(sql`
    SELECT player_id, sim_id, sim_name, household_id, household_name, status, model, provider
    FROM sim
    WHERE sim_id = ${simId} AND user_id = ${userId}
    ORDER BY player_id`)) as unknown as {
      player_id: string
      sim_id: string
      sim_name: string | null
      household_id: string
      household_name: string
      status: string
      model: string | null
      provider: string | null
    }[]
  return rows.map((r) => ({
    playerId: r.player_id,
    simId: r.sim_id,
    simName: r.sim_name,
    householdId: r.household_id,
    householdName: r.household_name,
    status: r.status,
    model: r.model,
    provider: r.provider,
  }))
}

/* ─── the household view ───────────────────────────────────────────────────── */

export interface HouseholdSimSummary {
  playerId: string
  simId: string
  simName: string | null
  status: string
  model: string | null
  provider: string | null
  lastActivityIso: string
  /** sum(cost_usd) across every run of this Sim; null when it has never made a model call. */
  lifetimeCostUsd: string | null
}

export interface HouseholdView {
  householdId: string
  householdName: string
  sims: HouseholdSimSummary[]
}

/**
 * The household the game itself groups by: its name and every owned Sim in it, with just enough
 * per-Sim summary to list them. `null` when the account owns no Sim in that household — the page
 * treats that the same as a miss, without confirming whether the household exists for anyone else.
 */
export async function getHousehold(
  db: Executor,
  userId: string,
  householdId: string,
): Promise<HouseholdView | null> {
  const rows = (await db.execute(sql`
    WITH hh AS (
      SELECT player_id, sim_id, sim_name, household_name, status, model, provider, last_seen
      FROM sim WHERE household_id = ${householdId} AND user_id = ${userId}
    ),
    spend AS (
      SELECT c.player_id, c.sim_id,
             sum(c.cost_usd)::text AS lifetime_cost_usd,
             max(coalesce(c.completed_at, c.started_at)) AS last_call_at
      FROM llm_call c JOIN hh USING (player_id, sim_id)
      GROUP BY c.player_id, c.sim_id
    ),
    acted AS (
      SELECT d.player_id, d.sim_id, max(d.ts) AS last_decision_at
      FROM decision d JOIN hh USING (player_id, sim_id)
      GROUP BY d.player_id, d.sim_id
    )
    SELECT hh.player_id, hh.sim_id, hh.sim_name, hh.household_name,
           hh.status, hh.model, hh.provider,
           spend.lifetime_cost_usd,
           greatest(hh.last_seen, spend.last_call_at, acted.last_decision_at) AS last_activity_at
    FROM hh
    LEFT JOIN spend USING (player_id, sim_id)
    LEFT JOIN acted USING (player_id, sim_id)
    ORDER BY hh.sim_name NULLS LAST, hh.sim_id`)) as unknown as {
      player_id: string
      sim_id: string
      sim_name: string | null
      household_name: string
      status: string
      model: string | null
      provider: string | null
      lifetime_cost_usd: string | null
      last_activity_at: Date | string
    }[]

  if (rows.length === 0) return null
  return {
    householdId,
    householdName: rows[0]!.household_name,
    sims: rows.map((r) => ({
      playerId: r.player_id,
      simId: r.sim_id,
      simName: r.sim_name,
      status: r.status,
      model: r.model,
      provider: r.provider,
      lastActivityIso: iso(r.last_activity_at),
      lifetimeCostUsd: r.lifetime_cost_usd,
    })),
  }
}

/* ─── Q0: the life header ──────────────────────────────────────────────────── */

export interface LifeHeader {
  playerId: string
  simId: string
  simName: string | null
  householdId: string
  householdName: string
  status: string
  model: string | null
  provider: string | null
  /** Decision aggregate — every value an int8 string. `minId`/`maxId` are null for an empty life. */
  turns: string
  minId: string | null
  maxId: string | null
  acts: string
  refusals: string
  runs: string
  distinctActions: string
  /** LLM aggregate — the lifetime totals no per-run view can show. `costUsd` stays a decimal string. */
  costUsd: string | null
  totalTokens: string
  calls: string
  /** Calls whose turn ended in a refusal keep `decision_id` NULL: real spend no per-turn sum shows. */
  unattributedCalls: string
  openCalls: string
  firstActivityIso: string | null
  lastActivityIso: string | null
}

/**
 * The life header: identity, household, status, current model, and the lifetime totals summed
 * across ALL runs. Three reads, deliberately not one join — the decision aggregate and the
 * `llm_call` aggregate are kept apart because joining them would understate spend (a refusal's
 * call has a NULL `decision_id`), so the header prints `unattributedCalls` rather than letting a
 * per-turn sum quietly disagree with the life total. `null` when the Sim is not owned.
 */
export async function getLifeHeader(
  db: Executor,
  userId: string,
  simId: string,
): Promise<LifeHeader | null> {
  const identity = (await db.execute(sql`
    SELECT player_id, sim_id, sim_name, household_id, household_name, status, model, provider
    FROM sim WHERE sim_id = ${simId} AND user_id = ${userId}
    ORDER BY player_id LIMIT 1`)) as unknown as {
      player_id: string
      sim_id: string
      sim_name: string | null
      household_id: string
      household_name: string
      status: string
      model: string | null
      provider: string | null
    }[]
  if (identity.length === 0) return null
  const id = identity[0]!

  const refusalList = sql.join(REFUSAL_OUTCOMES.map((o) => sql`${o}`), sql`, `)
  const [decisionRows, llmRows] = await Promise.all([
    db.execute(sql`
      WITH ${owned(userId, simId)}
      SELECT count(d.id)::text AS turns,
             min(d.id)::text AS min_id,
             max(d.id)::text AS max_id,
             count(*) FILTER (WHERE d.outcome = 'act')::text AS acts,
             count(*) FILTER (WHERE d.outcome IN (${refusalList}))::text AS refusals,
             count(DISTINCT d.run_id)::text AS runs,
             count(DISTINCT d.action_id)::text AS distinct_actions,
             min(d.ts) AS first_activity_at,
             max(d.ts) AS last_activity_at
      FROM owned JOIN decision d USING (player_id, sim_id)`) as unknown as Promise<{
        turns: string
        min_id: string | null
        max_id: string | null
        acts: string
        refusals: string
        runs: string
        distinct_actions: string
        first_activity_at: Date | string | null
        last_activity_at: Date | string | null
      }[]>,
    db.execute(sql`
      WITH ${owned(userId, simId)}
      SELECT sum(c.cost_usd)::text AS cost_usd,
             coalesce(sum(c.total_tokens), 0)::text AS total_tokens,
             count(*)::text AS calls,
             count(*) FILTER (WHERE c.decision_id IS NULL AND c.job_id IS NULL)::text AS unattributed,
             count(*) FILTER (WHERE c.completed_at IS NULL)::text AS open
      FROM owned JOIN llm_call c USING (player_id, sim_id)`) as unknown as Promise<{
        cost_usd: string | null
        total_tokens: string
        calls: string
        unattributed: string
        open: string
      }[]>,
  ])

  const d = decisionRows[0]!
  const l = llmRows[0]!
  return {
    playerId: id.player_id,
    simId: id.sim_id,
    simName: id.sim_name,
    householdId: id.household_id,
    householdName: id.household_name,
    status: id.status,
    model: id.model,
    provider: id.provider,
    turns: d.turns,
    minId: d.min_id,
    maxId: d.max_id,
    acts: d.acts,
    refusals: d.refusals,
    runs: d.runs,
    distinctActions: d.distinct_actions,
    costUsd: l.cost_usd,
    totalTokens: l.total_tokens,
    calls: l.calls,
    unattributedCalls: l.unattributed,
    openCalls: l.open,
    firstActivityIso: isoOrNull(d.first_activity_at),
    lastActivityIso: isoOrNull(d.last_activity_at),
  }
}

/* ─── Q1: rewind — backward abs_ticks jumps as branch boundaries ───────────── */

export interface SegmentBoundary {
  /** The first turn on the replacement timeline — the row the boundary annotation renders at. */
  id: string
  /** The turn immediately before it in id order (the last turn of the abandoned future). */
  prevId: string
  /** The tick it landed back on (T). */
  absTicks: string
  /** The tick it jumped back FROM. */
  prevTicks: string
  /**
   * The last turn before `id` still on the surviving timeline (`abs_ticks <= T`). The abandoned
   * span is `(lastSurvivingId, id)`. NULL when nothing on this clock precedes the landing tick.
   */
  lastSurvivingId: string | null
}

/**
 * Every save-reload boundary in a life, and the exact span each one abandoned. A boundary is a
 * monotonic-id-ordered tick REGRESSION — a total order plus a deterministic predicate, which is
 * why deriving it per request is sound (the fork is marked in the row itself). Tens of rows for a
 * whole life, never thousands. The `abs_ticks IS NOT NULL` filter is load-bearing: the column is
 * nullable and Postgres has no `LAG … IGNORE NULLS`, so a null-clock row would otherwise fabricate
 * a boundary. Consecutive reloads are never compressed — one row per reload is research data.
 */
export async function getSegmentBoundaries(
  db: Executor,
  userId: string,
  simId: string,
): Promise<SegmentBoundary[]> {
  const rows = (await db.execute(sql`
    WITH ${owned(userId, simId)},
    clocked AS (
      SELECT d.id, d.abs_ticks,
             lag(d.abs_ticks) OVER (ORDER BY d.id) AS prev_ticks,
             lag(d.id)        OVER (ORDER BY d.id) AS prev_id
      FROM decision d JOIN owned USING (player_id, sim_id)
      WHERE d.abs_ticks IS NOT NULL
    ),
    boundaries AS (
      SELECT id, prev_id, abs_ticks, prev_ticks FROM clocked WHERE abs_ticks < prev_ticks
    )
    SELECT b.id::text AS id, b.prev_id::text AS prev_id,
           b.abs_ticks::text AS abs_ticks, b.prev_ticks::text AS prev_ticks,
           surv.last_surviving_id::text AS last_surviving_id
    FROM boundaries b
    LEFT JOIN LATERAL (
      SELECT max(d2.id) AS last_surviving_id
      FROM decision d2 JOIN owned USING (player_id, sim_id)
      WHERE d2.id < b.id AND d2.abs_ticks <= b.abs_ticks
    ) surv ON true
    ORDER BY b.id`)) as unknown as {
      id: string
      prev_id: string
      abs_ticks: string
      prev_ticks: string
      last_surviving_id: string | null
    }[]

  return rows.map((r) => ({
    id: r.id,
    prevId: r.prev_id,
    absTicks: r.abs_ticks,
    prevTicks: r.prev_ticks,
    lastSurvivingId: r.last_surviving_id,
  }))
}

/* ─── Q7: the L0 life grid ─────────────────────────────────────────────────── */

export interface LifeGridDay {
  /** Branch index — increments at each rewind so a sim-day that recurs on a fork is not merged. */
  segment: string
  /** `div(abs_ticks, one sim-day)` — the calendar cell. */
  dayOrd: string
  minId: string
  maxId: string
  turns: string
  acts: string
  modalOutcome: string
}

/**
 * Per sim-day aggregates for the masthead calendar — one row per `(segment, day_ord)`, ordered by
 * `min(id)`. Grouped by SEGMENT as well as day because after a reload sim-day 42 legitimately
 * exists on more than one branch, and a day-only grouping would recolour the original cell.
 * Returns only days that HAVE turns; the grid component fills the gaps between consecutive
 * `day_ord`s within a segment as explicit empty cells. Rows with a null clock cannot be placed on
 * a calendar and are excluded here by construction.
 */
export async function getLifeGrid(
  db: Executor,
  userId: string,
  simId: string,
): Promise<LifeGridDay[]> {
  const rows = (await db.execute(sql`
    WITH ${owned(userId, simId)},
    clocked AS (
      SELECT d.id, d.abs_ticks, d.outcome,
             CASE WHEN d.abs_ticks < lag(d.abs_ticks) OVER (ORDER BY d.id)
                  THEN 1 ELSE 0 END AS is_boundary
      FROM decision d JOIN owned USING (player_id, sim_id)
      WHERE d.abs_ticks IS NOT NULL
    ),
    segmented AS (
      SELECT id, abs_ticks, outcome,
             sum(is_boundary) OVER (ORDER BY id) AS segment
      FROM clocked
    )
    SELECT segment::text AS segment,
           div(abs_ticks, ${SIM_DAY_TICKS})::text AS day_ord,
           min(id)::text AS min_id,
           max(id)::text AS max_id,
           count(*)::text AS turns,
           count(*) FILTER (WHERE outcome = 'act')::text AS acts,
           mode() WITHIN GROUP (ORDER BY outcome) AS modal_outcome
    FROM segmented
    GROUP BY 1, 2
    ORDER BY min(id)`)) as unknown as {
      segment: string
      day_ord: string
      min_id: string
      max_id: string
      turns: string
      acts: string
      modal_outcome: string
    }[]

  return rows.map((r) => ({
    segment: r.segment,
    dayOrd: r.day_ord,
    minId: r.min_id,
    maxId: r.max_id,
    turns: r.turns,
    acts: r.acts,
    modalOutcome: r.modal_outcome,
  }))
}

/* ─── Q3: the L1 minimap ───────────────────────────────────────────────────── */

export interface MinimapBucket {
  bucket: string
  outcome: string
  count: string
}

/**
 * Stacked-bar counts for ~600 ordinal buckets across an id window. Bucketed by ORDINAL id via
 * `width_bucket`, NEVER by sim time: after a reload two branches occupy the same tick range and a
 * tick histogram would sum them into one bar. `maxId + 1` because `width_bucket`'s upper bound is
 * exclusive. Rides the existing `decision_outcome_idx (player_id, sim_id, outcome, id DESC)`, so it
 * costs no new index.
 */
export async function getLifeMinimap(
  db: Executor,
  userId: string,
  simId: string,
  range: { minId: string; maxId: string },
  buckets = 600,
): Promise<MinimapBucket[]> {
  const rows = (await db.execute(sql`
    WITH ${owned(userId, simId)}
    SELECT width_bucket(d.id, ${range.minId}::bigint, ${range.maxId}::bigint + 1, ${buckets}) AS bucket,
           d.outcome,
           count(*)::text AS count
    FROM owned JOIN decision d USING (player_id, sim_id)
    WHERE d.id BETWEEN ${range.minId}::bigint AND ${range.maxId}::bigint
    GROUP BY 1, 2
    ORDER BY 1, 2`)) as unknown as {
      bucket: number
      outcome: string
      count: string
    }[]

  // `bucket` is int4 (≤600) — lossless as a number, but stringified for a uniform id-space API.
  return rows.map((r) => ({ bucket: String(r.bucket), outcome: r.outcome, count: r.count }))
}

/* ─── Q4: the L2 row list ──────────────────────────────────────────────────── */

export interface TurnRow {
  id: string
  outcome: string
  description: string | null
  actionId: string | null
  actionLabel: string | null
  status: string | null
  error: string | null
  causedBy: string | null
  latencyMs: number
  absTicks: string | null
  simDay: number | null
  simHour: number | null
  dispatchId: string | null
  runId: string
  eventId: string | null
  eventType: string | null
  urgent: boolean | null
  onLot: boolean | null
  gameSpeed: number | null
  /** Two pinned jsonb PATHS, not the blob — `sim_context->'needs'->>'hunger'` and `->>'mood'`. */
  hunger: string | null
  mood: string | null
  /** Whether any model call backed this turn — EXISTS, since `used_llm` is not a column. */
  hasLlm: boolean
}

export interface ListTurnsOptions {
  /** Keyset anchor (decision.id). EXCLUSIVE: the next page starts strictly past it, never overlaps. */
  cursor?: string | null
  /** Page direction from the cursor. Rows are always returned newest-first (id DESC) for display. */
  dir?: 'older' | 'newer'
  /** Active crumb window — inclusive id bounds. */
  from?: string | null
  to?: string | null
  /** Verbosity tier: the outcomes to include (import `LIVED_OUTCOMES`/`REFUSAL_OUTCOMES` from ledger). */
  outcomes?: readonly string[]
  /** STORY view — the exact predicate `loadRecentLife()` uses, so the list matches the Sim's memory. */
  story?: boolean
  actionId?: string | null
  status?: string | null
  /** Rows per page (default 50). One extra is fetched to detect `hasMore`, then dropped. */
  limit?: number
}

export interface TurnPage {
  rows: TurnRow[]
  hasMore: boolean
}

/**
 * The one list query. Keyset-paginated on `decision.id`, obeying the column allowlist — it never
 * names `prompt_text` / `reasoning_text` / `response_text`, and deliberately not `length()` of them
 * either (that detoasts on Postgres; `prompt_tokens` is the size signal). The per-row model
 * accounting (attempts / cost / served_model chips) is a separate batched read; here a single
 * EXISTS says only whether a call backed the turn.
 */
export async function listTurns(
  db: Executor,
  userId: string,
  simId: string,
  opts: ListTurnsOptions = {},
): Promise<TurnPage> {
  const limit = opts.limit ?? 50
  const dir = opts.dir ?? 'older'

  const conditions: SQL[] = []
  if (opts.cursor != null) {
    conditions.push(dir === 'older'
      ? sql`d.id < ${opts.cursor}::bigint`
      : sql`d.id > ${opts.cursor}::bigint`)
  }
  if (opts.from != null) conditions.push(sql`d.id >= ${opts.from}::bigint`)
  if (opts.to != null) conditions.push(sql`d.id <= ${opts.to}::bigint`)
  if (opts.outcomes && opts.outcomes.length > 0) {
    conditions.push(sql`d.outcome IN (${sql.join(opts.outcomes.map((o) => sql`${o}`), sql`, `)})`)
  }
  if (opts.story) conditions.push(sql`(d.description IS NOT NULL OR d.action_label IS NOT NULL)`)
  if (opts.actionId != null) conditions.push(sql`d.action_id = ${opts.actionId}`)
  if (opts.status != null) conditions.push(sql`d.status = ${opts.status}`)

  const where = conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``
  const order = dir === 'older' ? sql`DESC` : sql`ASC`

  const raw = (await db.execute(sql`
    WITH ${owned(userId, simId)}
    SELECT d.id::text AS id, d.outcome, d.description, d.action_id, d.action_label, d.status,
           d.error, d.caused_by, d.latency_ms, d.abs_ticks::text AS abs_ticks,
           d.sim_day, d.sim_hour, d.dispatch_id, d.run_id, d.event_id::text AS event_id,
           e.type AS event_type, e.urgent, e.on_lot, e.game_speed,
           e.sim_context->'needs'->>'hunger' AS hunger, e.sim_context->>'mood' AS mood,
           EXISTS (SELECT 1 FROM llm_call lc WHERE lc.decision_id = d.id) AS has_llm
    FROM owned
    JOIN decision d USING (player_id, sim_id)
    LEFT JOIN game_event e ON e.id = d.event_id
    ${where}
    ORDER BY d.id ${order}
    LIMIT ${limit + 1}`)) as unknown as {
      id: string
      outcome: string
      description: string | null
      action_id: string | null
      action_label: string | null
      status: string | null
      error: string | null
      caused_by: string | null
      latency_ms: number
      abs_ticks: string | null
      sim_day: number | null
      sim_hour: number | null
      dispatch_id: string | null
      run_id: string
      event_id: string | null
      event_type: string | null
      urgent: boolean | null
      on_lot: boolean | null
      game_speed: number | null
      hunger: string | null
      mood: string | null
      has_llm: boolean
    }[]

  const hasMore = raw.length > limit
  const page = raw.slice(0, limit)
  // A 'newer' page is read ascending from the cursor; flip it so display is always newest-first.
  const ordered = dir === 'older' ? page : page.reverse()

  return {
    hasMore,
    rows: ordered.map((r) => ({
      id: r.id,
      outcome: r.outcome,
      description: r.description,
      actionId: r.action_id,
      actionLabel: r.action_label,
      status: r.status,
      error: r.error,
      causedBy: r.caused_by,
      latencyMs: r.latency_ms,
      absTicks: r.abs_ticks,
      simDay: r.sim_day,
      simHour: r.sim_hour,
      dispatchId: r.dispatch_id,
      runId: r.run_id,
      eventId: r.event_id,
      eventType: r.event_type,
      urgent: r.urgent,
      onLot: r.on_lot,
      gameSpeed: r.game_speed,
      hunger: r.hunger,
      mood: r.mood,
      hasLlm: r.has_llm,
    })),
  }
}

/* ─── Q8 + Q9: the full turn ───────────────────────────────────────────────── */

export interface TurnDecision {
  id: string
  playerId: string
  simId: string
  runId: string
  eventId: string | null
  requestId: string | null
  dispatchId: string | null
  idempotencyKey: string | null
  outcome: string
  causedBy: string | null
  description: string | null
  actionId: string | null
  actionLabel: string | null
  status: string | null
  latencyMs: number
  error: string | null
  absTicks: string | null
  simDay: number | null
  simHour: number | null
  tsIso: string
}

export interface TurnGameEvent {
  id: string
  runId: string
  /** The mod's own event id (text), NOT the surrogate `id`. Reused on a retry — never dedupe on it. */
  eventId: string | null
  type: string
  dedupeKey: string | null
  onLot: boolean
  gameSpeed: number
  urgent: boolean
  payload: unknown
  actionMenu: unknown
  actionsHealth: unknown
  characterSheet: string | null
  simContext: unknown
  simDay: number | null
  simHour: number | null
  absTicks: string | null
  tsIso: string
}

export interface TurnLlmCall {
  id: string
  provider: string
  requestedModel: string
  servedModel: string | null
  generationId: string | null
  finishReason: string | null
  outcome: string
  error: string | null
  latencyMs: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** ⊂ completionTokens — never added to the total. */
  reasoningTokens: number
  /** ⊂ promptTokens. */
  cachedPromptTokens: number
  costUsd: string | null
  rawUsage: unknown
  promptText: string | null
  responseText: string | null
  reasoningText: string | null
  startedAtIso: string
  completedAtIso: string | null
}

export interface TurnDetail {
  decision: TurnDecision
  /** null for a resumed or scheduled turn, which answered no fresh event. */
  event: TurnGameEvent | null
  /** Every PHYSICAL attempt, in id order — retries are sibling rows, collapsed for display. */
  llmCalls: TurnLlmCall[]
}

/**
 * The full turn, and the ONLY function permitted the large columns: the whole `game_event`
 * (payload, action_menu, actions_health, character_sheet, sim_context) and every `llm_call`
 * attempt with `prompt_text` / `response_text` / `reasoning_text`, tokens, cost and finish reason.
 * Ownership is proved once here by joining `sim`; the attempts query then trusts the validated id.
 * `null` when the decision is not owned.
 */
export async function getTurn(
  db: Executor,
  userId: string,
  simId: string,
  decisionId: string,
): Promise<TurnDetail | null> {
  const head = (await db.execute(sql`
    SELECT d.id::text AS d_id, d.player_id, d.sim_id, d.run_id AS d_run_id,
           d.event_id::text AS d_event_id, d.request_id, d.dispatch_id, d.idempotency_key,
           d.outcome AS d_outcome, d.caused_by, d.description, d.action_id, d.action_label,
           d.status AS d_status, d.latency_ms AS d_latency_ms, d.error AS d_error,
           d.abs_ticks::text AS d_abs_ticks, d.sim_day AS d_sim_day, d.sim_hour AS d_sim_hour,
           d.ts AS d_ts,
           e.id::text AS e_id, e.run_id AS e_run_id, e.event_id AS e_event_id, e.type AS e_type,
           e.dedupe_key, e.on_lot, e.game_speed, e.urgent, e.payload, e.action_menu,
           e.actions_health, e.character_sheet, e.sim_context, e.sim_day AS e_sim_day,
           e.sim_hour AS e_sim_hour, e.abs_ticks::text AS e_abs_ticks, e.ts AS e_ts
    FROM decision d
    JOIN sim s ON s.player_id = d.player_id AND s.sim_id = d.sim_id
    LEFT JOIN game_event e ON e.id = d.event_id
    WHERE d.id = ${decisionId}::bigint AND s.user_id = ${userId} AND s.sim_id = ${simId}`)) as unknown as {
      d_id: string
      player_id: string
      sim_id: string
      d_run_id: string
      d_event_id: string | null
      request_id: string | null
      dispatch_id: string | null
      idempotency_key: string | null
      d_outcome: string
      caused_by: string | null
      description: string | null
      action_id: string | null
      action_label: string | null
      d_status: string | null
      d_latency_ms: number
      d_error: string | null
      d_abs_ticks: string | null
      d_sim_day: number | null
      d_sim_hour: number | null
      d_ts: Date | string
      e_id: string | null
      e_run_id: string | null
      e_event_id: string | null
      e_type: string | null
      dedupe_key: string | null
      on_lot: boolean | null
      game_speed: number | null
      urgent: boolean | null
      payload: unknown
      action_menu: unknown
      actions_health: unknown
      character_sheet: string | null
      sim_context: unknown
      e_sim_day: number | null
      e_sim_hour: number | null
      e_abs_ticks: string | null
      e_ts: Date | string | null
    }[]

  if (head.length === 0) return null
  const r = head[0]!

  const calls = (await db.execute(sql`
    SELECT id::text AS id, provider, requested_model, served_model, generation_id, finish_reason,
           outcome, error, latency_ms, prompt_tokens, completion_tokens, total_tokens,
           reasoning_tokens, cached_prompt_tokens, cost_usd::text AS cost_usd, raw_usage,
           prompt_text, response_text, reasoning_text, started_at, completed_at
    FROM llm_call WHERE decision_id = ${decisionId}::bigint ORDER BY id`)) as unknown as {
      id: string
      provider: string
      requested_model: string
      served_model: string | null
      generation_id: string | null
      finish_reason: string | null
      outcome: string
      error: string | null
      latency_ms: number
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
      reasoning_tokens: number
      cached_prompt_tokens: number
      cost_usd: string | null
      raw_usage: unknown
      prompt_text: string | null
      response_text: string | null
      reasoning_text: string | null
      started_at: Date | string
      completed_at: Date | string | null
    }[]

  return {
    decision: {
      id: r.d_id,
      playerId: r.player_id,
      simId: r.sim_id,
      runId: r.d_run_id,
      eventId: r.d_event_id,
      requestId: r.request_id,
      dispatchId: r.dispatch_id,
      idempotencyKey: r.idempotency_key,
      outcome: r.d_outcome,
      causedBy: r.caused_by,
      description: r.description,
      actionId: r.action_id,
      actionLabel: r.action_label,
      status: r.d_status,
      latencyMs: r.d_latency_ms,
      error: r.d_error,
      absTicks: r.d_abs_ticks,
      simDay: r.d_sim_day,
      simHour: r.d_sim_hour,
      tsIso: iso(r.d_ts),
    },
    event: r.e_id === null ? null : {
      id: r.e_id,
      runId: r.e_run_id!,
      eventId: r.e_event_id,
      type: r.e_type!,
      dedupeKey: r.dedupe_key,
      onLot: r.on_lot!,
      gameSpeed: r.game_speed!,
      urgent: r.urgent!,
      payload: r.payload,
      actionMenu: r.action_menu,
      actionsHealth: r.actions_health,
      characterSheet: r.character_sheet,
      simContext: r.sim_context,
      simDay: r.e_sim_day,
      simHour: r.e_sim_hour,
      absTicks: r.e_abs_ticks,
      tsIso: iso(r.e_ts!),
    },
    llmCalls: calls.map((c) => ({
      id: c.id,
      provider: c.provider,
      requestedModel: c.requested_model,
      servedModel: c.served_model,
      generationId: c.generation_id,
      finishReason: c.finish_reason,
      outcome: c.outcome,
      error: c.error,
      latencyMs: c.latency_ms,
      promptTokens: c.prompt_tokens,
      completionTokens: c.completion_tokens,
      totalTokens: c.total_tokens,
      reasoningTokens: c.reasoning_tokens,
      cachedPromptTokens: c.cached_prompt_tokens,
      costUsd: c.cost_usd,
      rawUsage: c.raw_usage,
      promptText: c.prompt_text,
      responseText: c.response_text,
      reasoningText: c.reasoning_text,
      startedAtIso: iso(c.started_at),
      completedAtIso: isoOrNull(c.completed_at),
    })),
  }
}

/* ─── Q6: the memory rail ──────────────────────────────────────────────────── */

export interface MemoryRow {
  id: string
  /** period | stage | soul. */
  kind: string
  stage: string
  period: number | null
  absTicks: string
  valid: boolean
  /**
   * `reflection_job.input_end_decision_id` — the exact last turn this memory compressed, and a
   * monotonic, rewind-safe anchor into `decision.id` space (`memory.id` and `memory.abs_ticks`
   * cannot order the rail). Where the memory pins narratively: "after this turn, the Sim wrote
   * this down."
   */
  anchorId: string
  /** memory | soul | stage. */
  lane: string
  jobId: string
}

export interface MemoriesView {
  /** All rows, valid and superseded — `valid` is a DISPLAY filter, never a hard WHERE here. */
  rows: MemoryRow[]
  /** The current soul is simply the newest VALID `kind='soul'` row — there is no column to read. */
  currentSoulId: string | null
}

/**
 * The period / stage / soul rows for a life, each anchored into decision-id space through its
 * reflection job. Bodies are NOT selected — the rail shows kind/stage/period and pins; the text
 * loads with the turn panel or the soul page. Superseded (`valid=false`) rows are returned so the
 * UI can strike them through at their anchor, which lands inside the abandoned span they belong to.
 */
export async function getMemories(
  db: Executor,
  userId: string,
  simId: string,
): Promise<MemoriesView> {
  const rows = (await db.execute(sql`
    WITH ${owned(userId, simId)}
    SELECT m.id::text AS id, m.kind, m.stage, m.period, m.abs_ticks::text AS abs_ticks, m.valid,
           j.input_end_decision_id::text AS anchor_id, j.lane, j.job_id
    FROM memory m
    JOIN owned USING (player_id, sim_id)
    JOIN reflection_job j ON j.job_id = m.written_by_job_id
    ORDER BY j.input_end_decision_id, m.id`)) as unknown as {
      id: string
      kind: string
      stage: string
      period: number | null
      abs_ticks: string
      valid: boolean
      anchor_id: string
      lane: string
      job_id: string
    }[]

  // Newest valid soul by memory-id order — the rows come back anchor-ordered, so scan, don't slice.
  // ids are bigint strings; compare as BigInt so a life past 2^53 turns still picks the right one.
  let currentSoulId: string | null = null
  for (const r of rows) {
    if (r.kind === 'soul' && r.valid && (currentSoulId === null || BigInt(r.id) > BigInt(currentSoulId))) {
      currentSoulId = r.id
    }
  }

  return {
    currentSoulId,
    rows: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      stage: r.stage,
      period: r.period,
      absTicks: r.abs_ticks,
      valid: r.valid,
      anchorId: r.anchor_id,
      lane: r.lane,
      jobId: r.job_id,
    })),
  }
}

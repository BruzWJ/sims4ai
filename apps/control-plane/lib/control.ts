/**
 * The control plane: per-Sim configuration, owned by the UI and read by the server.
 *
 * A Sim registers itself the first time the game sends an event for it. It arrives
 * **`unconfigured`** and stays inert until a human picks a model and presses start. That default
 * is the load-bearing one — PORTING.md F2: a Sim nobody configured must never spend a token, and
 * a new Sim appearing in a household must not silently start costing money. This is what replaced
 * the old in-game `ai.start` / `ai.stop` cheats.
 *
 *     (first event)  unconfigured ──configure──► ready ──start──► running
 *                                                   ▲               │
 *                                                   └─────stop──────┘
 *
 * `running` is the only state in which the server makes decisions. Stopping is just a row update:
 * nothing is pushed to the game, because the mod asks on every event (PORTING.md G — the mod is
 * always the client) and the answer simply becomes "disabled" from then on.
 *
 * Written in hand-rolled SQL rather than the query builder, for the same reason db/ledger.ts is:
 * `registerSim` runs on the event path and depends on the exact
 * `INSERT … ON CONFLICT DO UPDATE … RETURNING` shape (PORTING.md C1a). A builder that splits it
 * into a read and a write turns two events for one new Sim into two racing registrations.
 */
import { sql, type SQL } from 'drizzle-orm'

// Type-only: db/client.ts throws at import time when DATABASE_URL is unset, and this module
// must stay importable by callers that bring their own connection (tests, scripts, workers).
import type { Db } from '../../../packages/db/index'

/** Mirrors SIM_STATUSES in db/schema.ts. Duplicated as a type so this module has no value import
 *  of the schema — see the file header on why the SQL here is hand-written. */
export type SimStatus = 'unconfigured' | 'paused' | 'enabled'

/** Only a Sim in this state acts. Everything else is inert by construction. */
const ENABLED: SimStatus = 'enabled'

export interface SimScope {
  playerId: string
  simId: string
}

export interface SimConfig {
  /** The owning tenant, resolved from the verified API key. Null on a single-user local install. */
  userId: string | null
  playerId: string
  simId: string
  simName: string | null
  householdId: string | null
  householdName: string | null
  status: SimStatus
  provider: string | null
  model: string | null
  autonomy: string
  maxLlmCallsPerHour: number | null
  minResponseIntervalS: number | null
  heartbeatIntervalS: number | null
  /** Decimal STRING, never a float — PORTING.md A1. Money does not survive binary rounding. */
  budgetUsd: string | null
  /** The agent-written "soul" — the Sim's understanding of itself. Read-only to humans. */
  soul: string | null
  soulWeek: number | null
  memoryStage: number | null
  stageStartTicks: number | null
  aspirationSet: boolean
  params: Record<string, unknown>
}

/**
 * NO in-process cache, deliberately — and this is a departure from the Python sidecar, which
 * cached config for 5s to keep the event path off the database.
 *
 * That cache was safe in a single long-lived process. Next.js is not one: the UI route that writes
 * `status = 'paused'` and the event route that reads it can execute in different workers or
 * instances, so the write that matters could not invalidate the reader's copy. The failure mode is
 * exactly the one this module exists to prevent — a Sim a human just stopped keeps spending for
 * the length of the TTL. `registerSim` is a single indexed upsert on the primary key; pay for it.
 */

const COLUMNS = sql`user_id, player_id, sim_id, sim_name, household_id, household_name, status, provider, model,
                    autonomy, max_llm_calls_per_hour, min_response_interval_s, heartbeat_interval_s, budget_usd, params, soul, soul_week, memory_stage, stage_start_ticks, aspiration_set`

/**
 * Resolve this Sim's config, creating an `unconfigured` row on first sight.
 *
 * ONE statement, on the hot path. Not a read-then-write: every statement is an `await`, a genuine
 * yield point, so two events arriving together for a Sim nobody has seen before would both observe
 * "absent" and both insert (PORTING.md C1).
 */
export async function registerSim(
  db: Db,
  scope: SimScope,
  opts?: {
    simName?: string | null
    userId?: string | null
    householdId?: string | null
    householdName?: string | null
  },
): Promise<SimConfig> {
  const rows = await db.execute(sql`
    INSERT INTO sim.config (player_id, sim_id, sim_name, user_id, household_id, household_name)
    VALUES (${scope.playerId}, ${scope.simId}, ${opts?.simName ?? null}, ${opts?.userId ?? null},
            ${opts?.householdId ?? null}, ${opts?.householdName ?? null})
    ON CONFLICT (player_id, sim_id) DO UPDATE
      SET last_seen = now(),
          -- The game omits sim_name on most events; an absent name must not erase a known one.
          sim_name = COALESCE(EXCLUDED.sim_name, sim.config.sim_name),
          -- Same rule, but these DO change legitimately — a Sim marries out, a household is
          -- renamed — so a supplied value wins and only an absent one preserves.
          household_id = COALESCE(EXCLUDED.household_id, sim.config.household_id),
          household_name = COALESCE(EXCLUDED.household_name, sim.config.household_name),
          -- Ownership is first-come and then FIXED, matching claimOwnership() in lib/auth.ts. A
          -- later caller naming an owned Sim adopts nothing — otherwise a valid key could quietly
          -- transfer another tenant's Sim to itself just by sending an event for it.
          user_id = COALESCE(sim.config.user_id, EXCLUDED.user_id)
    RETURNING ${COLUMNS}`)
  // DO UPDATE (unlike DO NOTHING) never suppresses RETURNING, so there is always a row.
  const config = firstConfig(rows)
  if (config === null) throw new Error(`registerSim returned no row for ${scope.playerId}`)
  return config
}

/** Scoped to one tenant when `userId` is given; every Sim when it is null or omitted. */
export async function listSims(db: Db, userId?: string | null): Promise<SimConfig[]> {
  const rows = await db.execute(
    userId == null
      ? sql`SELECT ${COLUMNS} FROM sim.config ORDER BY last_seen DESC`
      : sql`SELECT ${COLUMNS} FROM sim.config WHERE user_id = ${userId} ORDER BY last_seen DESC`,
  )
  return asRows(rows).map(toConfig)
}

/**
 * Apply a settings change from the UI.
 *
 * Choosing a model promotes `unconfigured` → `ready` in the same statement, so the UI does not
 * have to model that transition itself. A Sim already `running` stays running.
 *
 * `status` is NOT writable here even though it is part of `SimConfig`: routing it through this
 * function would let `{status: 'enabled'}` start a Sim with no model, walking straight around the
 * refusal in `setSimStatus` and defeating PORTING.md F2. `playerId`/`simId` are not writable
 * either — they are the primary key, and setting them moves the row rather than editing it.
 */
export async function configureSim(
  db: Db,
  scope: SimScope,
  fields: Partial<SimConfig>,
): Promise<SimConfig> {
  const sets: SQL[] = []
  if ('simName' in fields) sets.push(sql`sim_name = ${fields.simName ?? null}`)
  if ('provider' in fields) sets.push(sql`provider = ${fields.provider ?? null}`)
  if ('model' in fields) sets.push(sql`model = ${fields.model ?? null}`)
  if ('autonomy' in fields) sets.push(sql`autonomy = ${fields.autonomy ?? 'live'}`)
  if ('minResponseIntervalS' in fields) {
    sets.push(sql`min_response_interval_s = ${fields.minResponseIntervalS ?? null}`)
  }
  if ('heartbeatIntervalS' in fields) {
    sets.push(sql`heartbeat_interval_s = ${fields.heartbeatIntervalS ?? null}`)
  }
  if ('maxLlmCallsPerHour' in fields) {
    sets.push(sql`max_llm_calls_per_hour = ${fields.maxLlmCallsPerHour ?? null}`)
  }
  // Cast, and keep the value a string the whole way down. Never Number() it — PORTING.md A1.
  if ('budgetUsd' in fields) sets.push(sql`budget_usd = ${fields.budgetUsd ?? null}::numeric`)
  if ('params' in fields) sets.push(sql`params = ${toJson(fields.params)}::jsonb`)
  // NOTE: `soul` is NOT set here — it is agent-only, written through writeSoul() in the ledger.
  // Life goals are not ours to store at all: they are the game's aspiration system, which the Sim
  // steers by calling set_aspiration during reflection. A human configures the model, budget and
  // tempo; the Sim authors who it is, and the game tracks what it is working towards.

  // Persisted, never trusted: whether this caller MAY own the Sim is lib/auth.ts's decision, and
  // it has already been made by the time we get here.
  if ('userId' in fields) sets.push(sql`user_id = ${fields.userId ?? null}`)

  if (sets.length === 0) return registerSim(db, scope)

  /**
   * The promotion is expressed against the model the row will HAVE, not the one it has.
   * `CASE WHEN model IS NOT NULL` inside an UPDATE reads the OLD column value, so it would fail to
   * promote on the one call that matters — the one where the model arrives. When `model` is not
   * part of this change the old column *is* the effective value, so the bare reference is right.
   *
   * The `::text` is required, not decorative: Postgres cannot infer a type for a bare parameter
   * whose only use is `$n IS NOT NULL`, and rejects the statement with 42P18.
   */
  const effectiveModel = 'model' in fields ? sql`${fields.model ?? null}::text` : sql`model`
  const update = sql`
    UPDATE sim.config
    SET ${sql.join(sets, sql`, `)},
        status = CASE WHEN status = 'unconfigured' AND ${effectiveModel} IS NOT NULL
                      THEN 'paused' ELSE status END,
        updated_at = now()
    WHERE player_id = ${scope.playerId} AND sim_id = ${scope.simId}
    RETURNING ${COLUMNS}`

  const updated = firstConfig(await db.execute(update))
  if (updated !== null) return updated

  // Cold path only: the UI is configuring a Sim the game has never sent an event for. Register it
  // and replay the change. Two extra statements, but this is not the event path.
  await registerSim(db, scope)
  const retried = firstConfig(await db.execute(update))
  if (retried === null) throw new Error(`configureSim could not create ${scope.playerId}`)
  return retried
}

/**
 * Start or stop a Sim. This is what replaced `ai.start` / `ai.stop`.
 *
 * Returns null when nothing was updated: either the Sim does not exist, or the caller asked to
 * start one with no model. Refusing in the WHERE clause rather than reporting success is the
 * point — a Sim that looks started in the UI and then fails silently on every event is worse than
 * a visible refusal.
 */
export async function setSimStatus(
  db: Db,
  scope: SimScope,
  status: SimStatus,
): Promise<SimConfig | null> {
  const rows = await db.execute(
    status === ENABLED
      ? sql`
        UPDATE sim.config SET status = ${ENABLED}, updated_at = now()
        WHERE player_id = ${scope.playerId} AND sim_id = ${scope.simId} AND model IS NOT NULL
        RETURNING ${COLUMNS}`
      : sql`
        UPDATE sim.config SET status = ${status}, updated_at = now()
        WHERE player_id = ${scope.playerId} AND sim_id = ${scope.simId}
        RETURNING ${COLUMNS}`,
  )
  return firstConfig(rows)
}

/** Configured enough to actually run: a model has been chosen. */
export function isPlayable(c: SimConfig): boolean {
  return Boolean(c.model)
}

export function isEnabled(c: SimConfig): boolean {
  return c.status === ENABLED
}

/* ─── row mapping ──────────────────────────────────────────────────────────── */

interface ConfigRow {
  user_id: string | null
  player_id: string
  sim_id: string
  sim_name: string | null
  household_id: string | null
  household_name: string | null
  status: string
  provider: string | null
  model: string | null
  autonomy: string
  max_llm_calls_per_hour: number | null
  min_response_interval_s: number | null
  heartbeat_interval_s: number | null
  budget_usd: string | number | null
  params: unknown
  soul: string | null
  soul_week: number | null
  memory_stage: number | null
  stage_start_ticks: number | null
  aspiration_set: boolean
}

/** `db.execute` is typed as anonymous records; the column list is fixed by `COLUMNS` above. */
const asRows = (rows: unknown): ConfigRow[] => rows as ConfigRow[]

function firstConfig(rows: unknown): SimConfig | null {
  const row = asRows(rows)[0]
  return row === undefined ? null : toConfig(row)
}

/**
 * `NaN`/`Infinity` are valid JS and invalid JSON, and Postgres rejects them from `jsonb` —
 * PORTING.md B4. One non-finite number in `params` would abort the whole UPDATE.
 */
function toJson(value: unknown): string {
  return (
    JSON.stringify(value ?? {}, (_k, x: unknown) =>
      typeof x === 'number' && !Number.isFinite(x) ? null : x,
    ) ?? '{}'
  )
}

function toConfig(row: ConfigRow): SimConfig {
  // postgres.js hands back jsonb already parsed, but a driver or a manual insert can leave it a
  // string. Tolerate both rather than throwing on the event path.
  let params = row.params
  if (typeof params === 'string') {
    try {
      params = JSON.parse(params)
    } catch {
      params = {}
    }
  }

  return {
    userId: row.user_id,
    playerId: row.player_id,
    simId: row.sim_id,
    simName: row.sim_name,
    householdId: row.household_id,
    householdName: row.household_name,
    status: row.status as SimStatus,
    provider: row.provider,
    model: row.model,
    autonomy: row.autonomy,
    maxLlmCallsPerHour: row.max_llm_calls_per_hour == null
      ? null
      : Number(row.max_llm_calls_per_hour),
    minResponseIntervalS: row.min_response_interval_s == null
      ? null
      : Number(row.min_response_interval_s),
    heartbeatIntervalS: row.heartbeat_interval_s == null
      ? null
      : Number(row.heartbeat_interval_s),
    // String(), never parseFloat() — PORTING.md A1. numeric(12,4) holds more precision than a
    // double does, and the error compounds across thousands of calls.
    budgetUsd: row.budget_usd == null ? null : String(row.budget_usd),
    soulWeek: row.soul_week == null ? null : Number(row.soul_week),
    memoryStage: row.memory_stage == null ? null : Number(row.memory_stage),
    stageStartTicks: row.stage_start_ticks == null ? null : Number(row.stage_start_ticks),
    aspirationSet: row.aspiration_set === true,
    soul: (row.soul as string | null) ?? null,
    params: (params ?? {}) as Record<string, unknown>,
  }
}

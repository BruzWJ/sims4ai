/**
 * The control plane: per-Sim configuration, owned by the UI and read by the server.
 *
 * A Sim is registered only by the household roster sync. It arrives
 * **`unconfigured`** and stays inert until a human picks a model and presses start. That default
 * is the load-bearing one — ARCHITECTURE.md §9: a Sim nobody configured must never spend a token, and
 * a new Sim appearing in a household must not silently start costing money. This is what replaced
 * the old in-game `ai.start` / `ai.stop` cheats.
 *
 *     (roster sync)  unconfigured ──configure──► paused ──start──► enabled
 *                                                   ▲               │
 *                                                   └─────stop──────┘
 *
 * `enabled` is the only state in which the server makes decisions. Stopping is just a row update:
 * nothing is pushed to the game, because the mod asks on every event (ARCHITECTURE.md §1-§2 — the mod is
 * always the client) and the answer simply becomes "disabled" from then on.
 *
 * Written in hand-rolled SQL rather than the query builder, for the same reason db/ledger.ts is:
 * `registerSim` runs on the roster path and depends on the exact
 * `INSERT … ON CONFLICT DO UPDATE … RETURNING` shape (ARCHITECTURE.md §7). A builder that splits it
 * into a read and a write turns two events for one new Sim into two racing registrations.
 */
import { sql, type SQL } from 'drizzle-orm'

// Type-only: db/client.ts throws at import time when DATABASE_URL is unset, and this module
// must stay importable by callers that bring their own connection (tests, scripts, workers).
import type { Db, SimStatus } from '../../../packages/db/index'
export type { SimStatus } from '../../../packages/db/index'

/** Only a Sim in this state acts. Everything else is inert by construction. */
const ENABLED: SimStatus = 'enabled'

export interface SimScope {
  playerId: string
  simId: string
}

export interface SimConfig {
  /** The owning tenant, resolved from the verified API key. */
  userId: string
  playerId: string
  simId: string
  simName: string | null
  householdId: string | null
  householdName: string | null
  status: SimStatus
  provider: string | null
  model: string | null
  maxLlmCallsPerHour: number | null
  minResponseIntervalS: number | null
  memoryFlushIntervalDays: number
  soulReflectionIntervalDays: number
  /** Decimal STRING, never a float — ARCHITECTURE.md §7. Money does not survive binary rounding. */
  budgetUsd: string | null
  /** The agent-written "soul" — the Sim's understanding of itself. Read-only to humans. */
  soul: string | null
  memoryFlushPeriod: number | null
  soulReflectionPeriod: number | null
  memoryWindowStartTicks: number | null
  memoryCursorId: number
  soulReflectionAtTicks: number | null
  memoryStage: number | null
  stageStartTicks: number | null
  aspirationSet: boolean
  params: Record<string, unknown>
}

/**
 * NO in-process cache, deliberately. The UI route that writes
 * `status = 'paused'` and the event route that reads it can execute in different workers or
 * instances, so the write that matters could not invalidate the reader's copy. The failure mode is
 * exactly the one this module exists to prevent — a Sim a human just stopped keeps spending for
 * the length of the TTL. `registerSim` is a single indexed upsert on the primary key; pay for it.
 */

const COLUMNS = sql`user_id, player_id, sim_id, sim_name, household_id, household_name, status, provider, model,
                    max_llm_calls_per_hour, min_response_interval_s, budget_usd, params, soul,
                    memory_flush_interval_days, soul_reflection_interval_days,
                    memory_flush_period, soul_reflection_period,
                    memory_window_start_ticks, memory_cursor_id, soul_reflection_at_ticks,
                    memory_stage, stage_start_ticks, aspiration_set`

/**
 * Resolve this household-roster member's config, creating an `unconfigured` row on first sight.
 *
 * ONE statement on the roster path. Not a read-then-write: every statement is an `await`, a
 * genuine yield point, so overlapping roster syncs would otherwise both observe "absent" and both
 * insert (ARCHITECTURE.md §7).
 */
export async function registerSim(
  db: Pick<Db, 'execute'>,
  userId: string,
  scope: SimScope,
  opts?: {
    simName?: string | null
    householdId?: string | null
    householdName?: string | null
  },
): Promise<SimConfig> {
  const rows = await db.execute(sql`
    INSERT INTO sim.config (player_id, sim_id, sim_name, user_id, household_id, household_name)
    VALUES (${scope.playerId}, ${scope.simId}, ${opts?.simName ?? null}, ${userId},
            ${opts?.householdId ?? null}, ${opts?.householdName ?? null})
    ON CONFLICT (player_id, sim_id) DO UPDATE
      SET last_seen = now(),
          -- The game omits sim_name on most events; an absent name must not erase a known one.
          sim_name = COALESCE(EXCLUDED.sim_name, sim.config.sim_name),
          -- Same rule, but these DO change legitimately — a Sim marries out, a household is
          -- renamed — so a supplied value wins and only an absent one preserves.
          household_id = COALESCE(EXCLUDED.household_id, sim.config.household_id),
          household_name = COALESCE(EXCLUDED.household_name, sim.config.household_name),
          user_id = sim.config.user_id
      WHERE sim.config.user_id = EXCLUDED.user_id
    RETURNING ${COLUMNS}`)
  // DO UPDATE (unlike DO NOTHING) never suppresses RETURNING, so there is always a row.
  const config = firstConfig(rows)
  if (config === null) {
    throw new Error(`registerSim owner mismatch for ${scope.playerId}/${scope.simId}`)
  }
  return config
}

/** Every row visible to one verified tenant. There is no unscoped storage API. */
export async function listSims(db: Db, userId: string): Promise<SimConfig[]> {
  const rows = await db.execute(sql`
    SELECT ${COLUMNS} FROM sim.config WHERE user_id = ${userId} ORDER BY last_seen DESC`)
  return asRows(rows).map(toConfig)
}

/** Event/chat paths are lookup-only: only `/v1/household` may create roster rows. */
export async function getSim(db: Db, userId: string, scope: SimScope): Promise<SimConfig | null> {
  return firstConfig(await db.execute(sql`
    SELECT ${COLUMNS} FROM sim.config
    WHERE user_id = ${userId} AND player_id = ${scope.playerId} AND sim_id = ${scope.simId}
    LIMIT 1`))
}

export type SimConfigChanges = Partial<Omit<
  SimConfig,
  | 'userId' | 'playerId' | 'simId' | 'status' | 'memoryFlushPeriod'
  | 'soulReflectionPeriod' | 'memoryWindowStartTicks' | 'memoryCursorId'
  | 'soulReflectionAtTicks' | 'memoryStage' | 'stageStartTicks' | 'aspirationSet' | 'soul'
>>

/**
 * Apply a settings change from the UI.
 *
 * Choosing a model promotes `unconfigured` → `paused` in the same statement, so the UI does not
 * have to model that transition itself. A Sim already `enabled` stays enabled.
 *
 * `status` is NOT writable here even though it is part of `SimConfig`: routing it through this
 * function would let `{status: 'enabled'}` start a Sim with no model, walking straight around the
 * refusal in `setSimStatus` and defeating ARCHITECTURE.md §9. `playerId`/`simId` are not writable
 * either — they are the primary key, and setting them moves the row rather than editing it.
 */
export async function configureSim(
  db: Db,
  userId: string,
  scope: SimScope,
  fields: SimConfigChanges,
): Promise<SimConfig> {
  const sets: SQL[] = []
  if ('simName' in fields) sets.push(sql`sim_name = ${fields.simName ?? null}`)
  if ('provider' in fields) sets.push(sql`provider = ${fields.provider ?? null}`)
  if ('model' in fields) sets.push(sql`model = ${fields.model ?? null}`)
  if ('minResponseIntervalS' in fields) {
    sets.push(sql`min_response_interval_s = ${fields.minResponseIntervalS ?? null}`)
  }
  if ('memoryFlushIntervalDays' in fields) {
    sets.push(sql`memory_flush_interval_days = ${fields.memoryFlushIntervalDays ?? 7}`)
  }
  if ('soulReflectionIntervalDays' in fields) {
    sets.push(sql`soul_reflection_interval_days = ${fields.soulReflectionIntervalDays ?? 7}`)
  }
  if ('maxLlmCallsPerHour' in fields) {
    sets.push(sql`max_llm_calls_per_hour = ${fields.maxLlmCallsPerHour ?? null}`)
  }
  // Cast, and keep the value a string the whole way down. Never Number() it — ARCHITECTURE.md §7.
  if ('budgetUsd' in fields) sets.push(sql`budget_usd = ${fields.budgetUsd ?? null}::numeric`)
  if ('params' in fields) sets.push(sql`params = ${toJson(fields.params)}::jsonb`)
  // NOTE: `soul` is NOT set here — scheduled reflection commits it atomically in the ledger.
  // Life goals are not ours to store at all: they are the game's aspiration system, which the Sim
  // steers by calling set_aspiration during reflection. A human configures the model, budget and
  // tempo; the Sim authors who it is, and the game tracks what it is working towards.

  if (sets.length === 0) {
    const existing = await getSim(db, userId, scope)
    if (existing === null) throw new Error(`configureSim: unknown Sim ${scope.playerId}/${scope.simId}`)
    return existing
  }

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
    WHERE user_id = ${userId} AND player_id = ${scope.playerId} AND sim_id = ${scope.simId}
    RETURNING ${COLUMNS}`

  const updated = firstConfig(await db.execute(update))
  if (updated !== null) return updated

  throw new Error(`configureSim: unknown Sim ${scope.playerId}/${scope.simId}`)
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
  userId: string,
  scope: SimScope,
  status: SimStatus,
): Promise<SimConfig | null> {
  const rows = await db.execute(
    status === ENABLED
      ? sql`
        UPDATE sim.config SET status = ${ENABLED}, updated_at = now()
        WHERE user_id = ${userId} AND player_id = ${scope.playerId}
          AND sim_id = ${scope.simId} AND model IS NOT NULL
        RETURNING ${COLUMNS}`
      : sql`
        UPDATE sim.config SET status = ${status}, updated_at = now()
        WHERE user_id = ${userId} AND player_id = ${scope.playerId} AND sim_id = ${scope.simId}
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
  user_id: string
  player_id: string
  sim_id: string
  sim_name: string | null
  household_id: string | null
  household_name: string | null
  status: string
  provider: string | null
  model: string | null
  max_llm_calls_per_hour: number | null
  min_response_interval_s: number | null
  memory_flush_interval_days: number
  soul_reflection_interval_days: number
  budget_usd: string | null
  params: Record<string, unknown>
  soul: string | null
  memory_flush_period: number | null
  soul_reflection_period: number | null
  memory_window_start_ticks: number | null
  memory_cursor_id: number
  soul_reflection_at_ticks: number | null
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
 * ARCHITECTURE.md §7. One non-finite number in `params` would abort the whole UPDATE.
 */
function toJson(value: unknown): string {
  return (
    JSON.stringify(value ?? {}, (_k, x: unknown) =>
      typeof x === 'number' && !Number.isFinite(x) ? null : x,
    ) ?? '{}'
  )
}

function toConfig(row: ConfigRow): SimConfig {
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
    maxLlmCallsPerHour: row.max_llm_calls_per_hour == null
      ? null
      : Number(row.max_llm_calls_per_hour),
    minResponseIntervalS: row.min_response_interval_s == null
      ? null
      : Number(row.min_response_interval_s),
    memoryFlushIntervalDays: Number(row.memory_flush_interval_days),
    soulReflectionIntervalDays: Number(row.soul_reflection_interval_days),
    // String(), never parseFloat() — ARCHITECTURE.md §7. numeric(12,4) holds more precision than a
    // double does, and the error compounds across thousands of calls.
    budgetUsd: row.budget_usd,
    memoryFlushPeriod: row.memory_flush_period == null ? null : Number(row.memory_flush_period),
    soulReflectionPeriod: row.soul_reflection_period == null ? null : Number(row.soul_reflection_period),
    memoryWindowStartTicks: row.memory_window_start_ticks == null
      ? null
      : Number(row.memory_window_start_ticks),
    memoryCursorId: Number(row.memory_cursor_id),
    soulReflectionAtTicks: row.soul_reflection_at_ticks == null
      ? null
      : Number(row.soul_reflection_at_ticks),
    memoryStage: row.memory_stage == null ? null : Number(row.memory_stage),
    stageStartTicks: row.stage_start_ticks == null ? null : Number(row.stage_start_ticks),
    aspirationSet: row.aspiration_set === true,
    soul: (row.soul as string | null) ?? null,
    params: row.params,
  }
}

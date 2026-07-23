/** Per-Sim control: roster sync creates inert rows; only explicitly enabled Sims act. */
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
  controlEpoch: number
  admittedCaptureSessionId: string | null
  admittedCaptureSequence: string | null
  admittedRequestId: string | null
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
  params: Record<string, unknown>
}

/** Never cache control state across workers; a stop must take effect on the next event. */

const COLUMNS = sql`user_id, player_id, sim_id, sim_name, household_id, household_name, status, control_epoch,
                    admitted_capture_session_id, admitted_capture_sequence, admitted_request_id,
                    provider, model,
                    max_llm_calls_per_hour, min_response_interval_s, budget_usd, params, soul,
                    memory_flush_interval_days, soul_reflection_interval_days,
                    memory_flush_period, soul_reflection_period,
                    memory_window_start_ticks, memory_cursor_id, soul_reflection_at_ticks,
                    memory_stage, stage_start_ticks`

/** Atomically upsert a roster member as unconfigured and return its current config. */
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

export class InactiveCaptureSessionError extends Error {
  constructor() {
    super('capture session was already superseded')
    this.name = 'InactiveCaptureSessionError'
  }
}

/**
 * Activate one exact zone session and revoke every older zone execution for this player.
 * Historical session rows remain as permanent causal tombstones.
 */
export async function registerCaptureSession(
  db: Db,
  userId: string,
  playerId: string,
  captureSessionId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const lockKey = `capture-session:${userId}:${playerId}`
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`)
    const rows = await tx.execute(sql`
      SELECT user_id, player_id, active
      FROM sim.capture_session
      WHERE session_id = ${captureSessionId}::uuid
      FOR UPDATE`) as {
      user_id: string
      player_id: string
      active: boolean
    }[]
    const existing = rows[0]
    if (existing !== undefined) {
      if (existing.user_id !== userId || existing.player_id !== playerId) {
        throw new InactiveCaptureSessionError()
      }
      if (!existing.active) throw new InactiveCaptureSessionError()
      return
    }

    await tx.execute(sql`
      UPDATE sim.capture_session SET active = false
      WHERE user_id = ${userId} AND player_id = ${playerId} AND active`)
    const inserted = await tx.execute(sql`
      INSERT INTO sim.capture_session (session_id, user_id, player_id, active)
      VALUES (${captureSessionId}::uuid, ${userId}, ${playerId}, true)
      ON CONFLICT (session_id) DO NOTHING
      RETURNING 1`)
    if (inserted.length !== 1) throw new InactiveCaptureSessionError()

    await tx.execute(sql`
      SELECT sim_id
      FROM sim.config
      WHERE user_id = ${userId} AND player_id = ${playerId}
      ORDER BY sim_id
      FOR UPDATE`)
    await tx.execute(sql`
      UPDATE sim.config SET
        admitted_capture_session_id = NULL,
        admitted_capture_sequence = NULL,
        admitted_request_id = NULL,
        updated_at = now()
      WHERE user_id = ${userId} AND player_id = ${playerId}`)
    await tx.execute(sql`
      DELETE FROM sim.ingress_receipt
      WHERE user_id = ${userId} AND player_id = ${playerId}`)
    await tx.execute(sql`
      DELETE FROM sim.pending
      WHERE user_id = ${userId} AND player_id = ${playerId}`)
    await tx.execute(sql`
      DELETE FROM sim.dedupe
      WHERE scope IN (
        SELECT player_id || chr(31) || sim_id
        FROM sim.config
        WHERE user_id = ${userId} AND player_id = ${playerId}
      )`)
    await tx.execute(sql`
      DELETE FROM sim.lease
      WHERE scope IN (
        SELECT player_id || chr(31) || sim_id
        FROM sim.config
        WHERE user_id = ${userId} AND player_id = ${playerId}
      )`)
    await tx.execute(sql`
      DELETE FROM sim.mod_health
      WHERE player_id = ${playerId}
        AND scope IN (
          SELECT player_id || chr(31) || sim_id
          FROM sim.config
          WHERE user_id = ${userId} AND player_id = ${playerId}
        )`)
    await tx.execute(sql`
      UPDATE sim.scheduled_work SET
        claim_token = NULL, claim_owner = NULL, claim_control_epoch = NULL,
        claim_capture_session_id = NULL, claim_capture_sequence = NULL,
        claim_expires_at = NULL, updated_at = now()
      WHERE player_id = ${playerId} AND state = 'pending'`)
  })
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

export type SimConfigChanges = Partial<Pick<
  SimConfig,
  | 'simName' | 'provider' | 'model' | 'maxLlmCallsPerHour' | 'minResponseIntervalS'
  | 'memoryFlushIntervalDays' | 'soulReflectionIntervalDays' | 'budgetUsd' | 'params'
>>

/** Apply settings; model selection promotes unconfigured to paused, never directly to enabled. */
export async function configureSim(
  db: Db,
  userId: string,
  scope: SimScope,
  fields: SimConfigChanges,
): Promise<SimConfig | null> {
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
  // Soul is committed by reflection; aspirations remain game-owned.

  // Test the effective model (new parameter or old column); ::text gives the IS NOT NULL parameter
  // an inferable PostgreSQL type.
  const effectiveModel = 'model' in fields ? sql`${fields.model ?? null}::text` : sql`model`
  const clearGate = 'model' in fields && fields.model === null
    ? sql`AND status <> ${ENABLED}`
    : sql``
  const update = sql`
    UPDATE sim.config
    SET ${sql.join(sets, sql`, `)},
        status = CASE WHEN status = 'unconfigured' AND ${effectiveModel} IS NOT NULL
                      THEN 'paused' ELSE status END,
        updated_at = now()
    WHERE user_id = ${userId} AND player_id = ${scope.playerId} AND sim_id = ${scope.simId}
      ${clearGate}
    RETURNING ${COLUMNS}`

  return firstConfig(await db.execute(update))
}

/** Start or stop; each accepted transition atomically revokes the preceding execution epoch. */
export async function setSimStatus(
  db: Db,
  userId: string,
  scope: SimScope,
  status: 'enabled' | 'paused',
): Promise<SimConfig | null> {
  return db.transaction(async (tx) => {
    const locked = await tx.execute(sql`
      SELECT ${COLUMNS} FROM sim.config
      WHERE user_id = ${userId}
        AND player_id = ${scope.playerId} AND sim_id = ${scope.simId}
      FOR UPDATE`)
    const current = firstConfig(locked)
    if (current === null || (status === ENABLED && current.model === null)) return null
    if (current.status === status) return current

    const key = `${scope.playerId}\u001F${scope.simId}`
    await tx.execute(sql`DELETE FROM sim.dedupe WHERE scope = ${key}`)
    await tx.execute(sql`DELETE FROM sim.lease WHERE scope = ${key}`)
    await tx.execute(sql`
      DELETE FROM sim.ingress_receipt
      WHERE user_id = ${userId}
        AND player_id = ${scope.playerId} AND sim_id = ${scope.simId}`)
    await tx.execute(sql`
      DELETE FROM sim.pending
      WHERE user_id = ${userId}
        AND player_id = ${scope.playerId} AND sim_id = ${scope.simId}`)
    await tx.execute(sql`
      UPDATE sim.scheduled_work SET
        claim_token = NULL, claim_owner = NULL, claim_control_epoch = NULL,
        claim_capture_session_id = NULL, claim_capture_sequence = NULL,
        claim_expires_at = NULL, updated_at = now()
      WHERE player_id = ${scope.playerId} AND sim_id = ${scope.simId}
        AND state = 'pending'`)

    return firstConfig(await tx.execute(sql`
      UPDATE sim.config SET
        control_epoch = control_epoch + 1,
        admitted_capture_session_id = NULL,
        admitted_capture_sequence = NULL,
        admitted_request_id = NULL,
        status = ${status},
        updated_at = now()
      WHERE user_id = ${userId}
        AND player_id = ${scope.playerId} AND sim_id = ${scope.simId}
      RETURNING ${COLUMNS}`))
  })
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
  control_epoch: number
  admitted_capture_session_id: string | null
  admitted_capture_sequence: string | null
  admitted_request_id: string | null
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
}

/** `db.execute` is typed as anonymous records; the column list is fixed by `COLUMNS` above. */
const asRows = (rows: unknown): ConfigRow[] => rows as ConfigRow[]

function firstConfig(rows: unknown): SimConfig | null {
  const row = asRows(rows)[0]
  return row === undefined ? null : toConfig(row)
}

/** Normalize non-finite values before writing jsonb. */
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
    controlEpoch: Number(row.control_epoch),
    admittedCaptureSessionId: row.admitted_capture_session_id,
    admittedCaptureSequence: row.admitted_capture_sequence,
    admittedRequestId: row.admitted_request_id,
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
    soul: (row.soul as string | null) ?? null,
    params: row.params,
  }
}

/**
 * Every statement the request path runs.
 *
 * There is no second writer. The event, the decision it produced, the model calls it paid for and
 * the receipt that settles the HTTP response all commit in ONE transaction per turn, so the record
 * can never disagree with what the Sim actually did. See ARCHITECTURE.md §7.
 *
 * Claim and admission transitions must stay atomic: splitting one into a read and a write lets
 * concurrent workers both observe "free" and both act.
 *
 * Every instant is `timestamptz` and every TTL is `now() - interval …` evaluated by Postgres, so
 * the gates are authoritative on the database clock rather than on whichever app process happened
 * to compute one. The game's own clock — `abs_ticks`/`sim_day`/`sim_hour` — moves BACKWARD on a
 * save reload and never orders anything.
 */
import { randomUUID } from 'node:crypto'
import { SIM_DAY_TICKS } from './clock'
import { MEMORY_STAGES } from './life-stage'

import { sql, type SQL } from 'drizzle-orm'

import type { Db } from './client'
import { jsonSafe } from './encoding'
import type { RunIdentity } from './run'
import { DECISION_OUTCOMES, type DecisionOutcome } from './schema'

/* ─── the outcomes a clock may read ────────────────────────────────────────── */

/**
 * The server's own refusals.
 *
 * They get a decision row so the record survives them, but the Sim did not live them: they are our
 * bookkeeping, not its life.
 */
export const REFUSAL_OUTCOMES = ['budget', 'no_lease', 'capacity', 'deadline'] as const
type RefusalOutcome = (typeof REFUSAL_OUTCOMES)[number]
type LivedOutcome = Exclude<DecisionOutcome, RefusalOutcome>

/**
 * Everything else: the outcomes that mean the Sim actually lived a beat.
 *
 * The tempo gate, the loop guard, the novelty damper and the memory cursor read these and nothing
 * else. The rule used to be invisible — encoded in WHICH code path called the writer, so a refusal
 * left no row at all — and it is now one predicate, declared once.
 */
export const LIVED_OUTCOMES: readonly LivedOutcome[] = DECISION_OUTCOMES.filter(
  (outcome): outcome is LivedOutcome => !(REFUSAL_OUTCOMES as readonly string[]).includes(outcome),
)

/** That predicate. Every clock below carries it; nothing else may. */
const lived = sql`outcome IN (${sql.join(LIVED_OUTCOMES.map((o) => sql`${o}`), sql`, `)})`

/* ─── identity and the execution fence ─────────────────────────────────────── */

export type Scope = readonly [playerId: string, simId: string]

/** One admitted execution of one Sim. Positive mutations must prove this epoch is still current. */
export interface ExecutionFence {
  scope: Scope
  controlEpoch: number
  captureSessionId: string
  captureSequence: string
  requestId: string
}

type ClaimResult = 'ok' | 'same_request' | 'duplicate' | 'revoked'

export class ExecutionRevokedError extends Error {
  constructor() {
    super('execution epoch is no longer current')
    this.name = 'ExecutionRevokedError'
  }
}

const currentExecution = (fence: ExecutionFence) => sql`
  SELECT 1
  FROM sim
  WHERE player_id = ${fence.scope[0]} AND sim_id = ${fence.scope[1]}
    AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
    AND admitted_capture_session_id = ${fence.captureSessionId}::uuid
    AND admitted_capture_sequence = ${fence.captureSequence}::bigint
    AND admitted_request_id = ${fence.requestId}`

async function lockExecutionForUpdate(
  executor: SqlExecutor,
  fence: ExecutionFence,
): Promise<void> {
  const rows = await executor.execute(sql`${currentExecution(fence)} FOR UPDATE`)
  if (rows.length === 0) throw new ExecutionRevokedError()
}

type SqlExecutor = Pick<Db, 'execute'>

/** One `jsonb` bind. Everything goes through `jsonSafe`: a non-finite float would abort the turn. */
const jsonbText = (value: unknown): string => JSON.stringify(jsonSafe(value))

/* ─── the run ──────────────────────────────────────────────────────────────── */

/**
 * Resolve the immutable run this Sim is currently living, creating it on first use.
 *
 * A run row is immutable once created, so the same `(sim, model, config_digest)` always returns the
 * same id — including after a human switches model away and back, which is correct: the same
 * configuration is the same experimental condition. There is no open/close lifecycle to write.
 */
/**
 * `stage` text -> its ordinal, generated from the one ordered list rather than restated in SQL.
 * An unknown stage is -1, which no comparison against a real ordinal can satisfy.
 */
const stageOrdinalSql = sql.join([
  sql`CASE stage`,
  ...MEMORY_STAGES.map((stage, ordinal) => sql`WHEN ${stage} THEN ${ordinal}`),
  sql`ELSE -1 END`,
], sql` `)

export async function resolveRun(
  db: Db,
  scope: Scope,
  identity: RunIdentity,
): Promise<string> {
  if (identity.model === '') throw new TypeError('run identity has no model')
  const existing = sql`
    SELECT run_id::text AS run_id FROM run
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND model = ${identity.model} AND config_digest = ${identity.configDigest}`
  const rows = await db.execute(sql`
    WITH inserted AS (
      INSERT INTO run (player_id, sim_id, provider, model, params, code_version, config_digest)
      VALUES (${scope[0]}, ${scope[1]}, ${identity.provider}, ${identity.model},
              ${jsonbText(identity.params)}::jsonb, ${identity.codeVersion},
              ${identity.configDigest})
      ON CONFLICT (player_id, sim_id, model, config_digest) DO NOTHING
      RETURNING run_id::text AS run_id
    )
    SELECT run_id FROM inserted
    UNION ALL
    ${existing}
    LIMIT 1`) as { run_id: string }[]
  if (rows[0] !== undefined) return rows[0].run_id
  // The conflicting insert committed after this statement's snapshot was taken, so neither branch
  // above could see it. A fresh snapshot always can.
  const settled = await db.execute(existing) as { run_id: string }[]
  if (settled[0] === undefined) throw new Error('failed to resolve the run identity')
  return settled[0].run_id
}

/* ─── ingress: the exactly-once transport receipt ───────────────────────────── */

export interface IngressClaim {
  kind: 'event' | 'chat'
  userId: string
  playerId: string
  simId: string
  requestId: string
  requestHash: string
  captureSessionId: string
  captureSequence: string
  controlEpoch: number
  token: string
}

export type IngressRequestIdentity = Omit<IngressClaim, 'token'>

export interface IngressResponse {
  responseText: string
  status: number
  provider: string | null
}

export interface IngressSettlement {
  claim: IngressClaim
  response: IngressResponse
}

export type IngressClaimResult =
  | { kind: 'claimed'; claim: IngressClaim }
  | { kind: 'replay'; response: IngressResponse }
  | { kind: 'busy' | 'conflict' | 'revoked' | 'superseded' }

const INGRESS_CLAIM_TTL_SECONDS = 60

export function ingressExecutionFence(claim: IngressClaim): ExecutionFence {
  return {
    scope: [claim.playerId, claim.simId],
    controlEpoch: claim.controlEpoch,
    captureSessionId: claim.captureSessionId,
    captureSequence: claim.captureSequence,
    requestId: claim.requestId,
  }
}

function compareCapture(
  leftOrdinal: string,
  leftSequence: string,
  rightOrdinal: string,
  rightSequence: string,
): number {
  const leftSession = BigInt(leftOrdinal)
  const rightSession = BigInt(rightOrdinal)
  if (leftSession !== rightSession) return leftSession < rightSession ? -1 : 1
  const leftPosition = BigInt(leftSequence)
  const rightPosition = BigInt(rightSequence)
  return leftPosition === rightPosition ? 0 : leftPosition < rightPosition ? -1 : 1
}

/** Claim one immutable ingress body, or replay its exact committed response. */
export async function claimIngress(
  db: Db,
  identity: IngressRequestIdentity,
): Promise<IngressClaimResult> {
  return db.transaction(async (tx) => {
    const sessionLockKey = `capture-session:${identity.userId}:${identity.playerId}`
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${sessionLockKey}, 0))`)
    // Ownership is proved once here, on `sim.user_id`, which a composite foreign key holds equal to
    // the player's own claim. No table below this line carries a second copy of it.
    const controls = await tx.execute(sql`
      SELECT driven.status, driven.control_epoch, driven.admitted_request_id,
             incoming.ordinal::text AS incoming_ordinal,
             admitted.ordinal::text AS admitted_ordinal,
             driven.admitted_capture_sequence::text AS admitted_sequence
      FROM sim AS driven
      JOIN capture_session AS incoming
        ON incoming.session_id = ${identity.captureSessionId}::uuid
        AND incoming.player_id = ${identity.playerId}
        AND incoming.active
      LEFT JOIN capture_session AS admitted
        ON admitted.session_id = driven.admitted_capture_session_id
      WHERE driven.user_id = ${identity.userId}
        AND driven.player_id = ${identity.playerId} AND driven.sim_id = ${identity.simId}
      FOR UPDATE OF driven`) as {
      status: string
      control_epoch: number | string
      admitted_request_id: string | null
      incoming_ordinal: string
      admitted_ordinal: string | null
      admitted_sequence: string | null
    }[]
    const control = controls[0]
    if (control === undefined
        || control.status !== 'enabled'
        || Number(control.control_epoch) !== identity.controlEpoch) {
      return { kind: 'revoked' as const }
    }
    const order = control.admitted_ordinal === null || control.admitted_sequence === null
      ? null
      : compareCapture(
        control.incoming_ordinal,
        identity.captureSequence,
        control.admitted_ordinal,
        control.admitted_sequence,
      )
    const rows = await tx.execute(sql`
      SELECT kind, request_hash, capture_session_id::text, capture_sequence::text,
             control_epoch, response_json, http_status, provider
      FROM mod_request
      WHERE player_id = ${identity.playerId} AND sim_id = ${identity.simId}
        AND request_id = ${identity.requestId}
      FOR UPDATE`) as {
      kind: string
      request_hash: string
      capture_session_id: string
      capture_sequence: string
      control_epoch: number | string
      response_json: string | null
      http_status: number | null
      provider: string | null
    }[]
    const row = rows[0]
    if (row !== undefined) {
      if (row.kind !== identity.kind
          || row.request_hash !== identity.requestHash
          || row.capture_session_id !== identity.captureSessionId
          || row.capture_sequence !== identity.captureSequence) {
        return { kind: 'conflict' as const }
      }
      if (Number(row.control_epoch) !== identity.controlEpoch) return { kind: 'revoked' as const }
      if (order !== 0 || control.admitted_request_id !== identity.requestId) {
        return order !== null && order < 0
          ? { kind: 'superseded' as const }
          : { kind: 'conflict' as const }
      }
      if (row.response_json !== null) {
        if (row.http_status === null) {
          throw new Error('completed ingress receipt has no HTTP status')
        }
        return {
          kind: 'replay' as const,
          response: {
            responseText: row.response_json,
            status: row.http_status,
            provider: row.provider,
          },
        }
      }
      const token = randomUUID()
      const reclaimed = await tx.execute(sql`
        UPDATE mod_request
        SET claim_token = ${token}::uuid,
            claim_expires_at = now() + make_interval(secs => ${INGRESS_CLAIM_TTL_SECONDS})
        WHERE player_id = ${identity.playerId} AND sim_id = ${identity.simId}
          AND request_id = ${identity.requestId} AND request_hash = ${identity.requestHash}
          AND kind = ${identity.kind}
          AND control_epoch = ${identity.controlEpoch}
          AND response_json IS NULL
          AND (claim_token IS NULL OR claim_expires_at <= now())
        RETURNING 1`)
      if (reclaimed.length === 1) {
        return { kind: 'claimed' as const, claim: { ...identity, token } }
      }
      return { kind: 'busy' as const }
    }
    if (order !== null && order < 0) return { kind: 'superseded' as const }
    if (order === 0 || control.admitted_request_id === identity.requestId) {
      return { kind: 'conflict' as const }
    }

    const token = randomUUID()
    const inserted = await tx.execute(sql`
      INSERT INTO mod_request
        (kind, player_id, sim_id, request_id, request_hash,
         capture_session_id, capture_sequence, control_epoch,
         claim_token, claim_expires_at)
      VALUES (${identity.kind}, ${identity.playerId}, ${identity.simId},
              ${identity.requestId}, ${identity.requestHash},
              ${identity.captureSessionId}::uuid, ${identity.captureSequence}::bigint,
              ${identity.controlEpoch}, ${token}::uuid,
              now() + make_interval(secs => ${INGRESS_CLAIM_TTL_SECONDS}))
      ON CONFLICT DO NOTHING
      RETURNING 1`)
    if (inserted.length !== 1) return { kind: 'conflict' as const }

    // Only now: `sim.admitted_request_id` references the receipt this statement just wrote.
    await tx.execute(sql`
      UPDATE sim SET
        admitted_capture_session_id = ${identity.captureSessionId}::uuid,
        admitted_capture_sequence = ${identity.captureSequence}::bigint,
        admitted_request_id = ${identity.requestId}
      WHERE user_id = ${identity.userId}
        AND player_id = ${identity.playerId} AND sim_id = ${identity.simId}`)
    await tx.execute(sql`
      DELETE FROM decision_lease
      WHERE player_id = ${identity.playerId} AND sim_id = ${identity.simId}
        AND request_id <> ${identity.requestId}`)
    await tx.execute(sql`
      UPDATE reflection_job SET
        claim_token = NULL, claim_owner = NULL, claim_control_epoch = NULL,
        claim_capture_session_id = NULL, claim_capture_sequence = NULL,
        claim_expires_at = NULL
      WHERE player_id = ${identity.playerId} AND sim_id = ${identity.simId}
        AND phase NOT IN ('completed', 'canceled') AND claim_owner IS NOT NULL
        AND claim_owner <> ${identity.requestId}`)
    return { kind: 'claimed' as const, claim: { ...identity, token } }
  })
}

/** Complete a claimed receipt. Existing byte-identical completion is an idempotent success. */
export async function completeIngress(
  db: SqlExecutor,
  claim: IngressClaim,
  response: IngressResponse,
): Promise<boolean> {
  const rows = await db.execute(sql`
    WITH current AS MATERIALIZED (
      SELECT 1 FROM sim
      WHERE user_id = ${claim.userId}
        AND player_id = ${claim.playerId} AND sim_id = ${claim.simId}
        AND status = 'enabled' AND control_epoch = ${claim.controlEpoch}
        AND admitted_capture_session_id = ${claim.captureSessionId}::uuid
        AND admitted_capture_sequence = ${claim.captureSequence}::bigint
        AND admitted_request_id = ${claim.requestId}
      FOR SHARE
    ), updated AS (
      UPDATE mod_request SET
        response_json = ${response.responseText}, http_status = ${response.status},
        provider = ${response.provider},
        claim_token = NULL, claim_expires_at = NULL
      WHERE kind = ${claim.kind}
        AND player_id = ${claim.playerId} AND sim_id = ${claim.simId}
        AND request_id = ${claim.requestId} AND request_hash = ${claim.requestHash}
        AND capture_session_id = ${claim.captureSessionId}::uuid
        AND capture_sequence = ${claim.captureSequence}::bigint
        AND control_epoch = ${claim.controlEpoch}
        AND claim_token = ${claim.token}::uuid AND response_json IS NULL
        AND EXISTS (SELECT 1 FROM current)
      RETURNING response_json, http_status, provider
    )
    SELECT response_json, http_status, provider FROM updated
    UNION ALL
    SELECT receipt.response_json, receipt.http_status, receipt.provider
    FROM mod_request AS receipt
    WHERE receipt.kind = ${claim.kind}
      AND receipt.player_id = ${claim.playerId} AND receipt.sim_id = ${claim.simId}
      AND receipt.request_id = ${claim.requestId}
      AND receipt.request_hash = ${claim.requestHash}
      AND receipt.capture_session_id = ${claim.captureSessionId}::uuid
      AND receipt.capture_sequence = ${claim.captureSequence}::bigint
      AND receipt.control_epoch = ${claim.controlEpoch}
      AND receipt.response_json IS NOT NULL
      AND EXISTS (SELECT 1 FROM current)
      AND NOT EXISTS (SELECT 1 FROM updated)
    LIMIT 1`) as {
      response_json: string | null
      http_status: number | null
      provider: string | null
    }[]
  const row = rows[0]
  return row?.response_json === response.responseText
    && row.http_status === response.status
    && row.provider === response.provider
}

export async function releaseIngressClaim(db: SqlExecutor, claim: IngressClaim): Promise<void> {
  await db.execute(sql`
    UPDATE mod_request SET claim_token = NULL, claim_expires_at = NULL
    WHERE kind = ${claim.kind}
      AND player_id = ${claim.playerId} AND sim_id = ${claim.simId}
      AND request_id = ${claim.requestId} AND request_hash = ${claim.requestHash}
      AND capture_session_id = ${claim.captureSessionId}::uuid
      AND capture_sequence = ${claim.captureSequence}::bigint
      AND control_epoch = ${claim.controlEpoch}
      AND claim_token = ${claim.token}::uuid AND response_json IS NULL`)
}

/* ─── mod health ───────────────────────────────────────────────────────────── */

/**
 * Upsert the latest generation-fenced runtime-health snapshot, and invalidate the run in the same
 * statement when the mod reports itself unhealthy — the one fact the old append-only history was
 * ever read for, now applied at the moment the report lands.
 */
export async function recordModHealth(
  db: Db,
  fence: ExecutionFence,
  runId: string,
  snapshot: Record<string, unknown>,
  healthy: boolean,
): Promise<boolean> {
  const zone = snapshot['zone_generation']
  if (typeof zone !== 'number' || !Number.isInteger(zone) || zone < 0) {
    throw new Error('mod health has no current integer zone_generation')
  }
  const rows = await db.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), written AS (
      INSERT INTO mod_health
        (player_id, sim_id, run_id, zone_generation, healthy, snapshot, updated_at)
      SELECT ${fence.scope[0]}, ${fence.scope[1]}, ${runId}::uuid,
             ${zone}, ${healthy}, ${jsonbText(snapshot)}::jsonb, now()
      FROM current
      ON CONFLICT (player_id, sim_id) DO UPDATE SET
        run_id = EXCLUDED.run_id,
        zone_generation = EXCLUDED.zone_generation,
        healthy = EXCLUDED.healthy,
        snapshot = EXCLUDED.snapshot,
        updated_at = EXCLUDED.updated_at
      RETURNING 1
    ), invalidated AS (
      UPDATE run SET
        valid = false,
        invalid_reason = coalesce(invalid_reason, 'required_mod_runtime_unhealthy')
      WHERE run_id = ${runId}::uuid AND NOT ${healthy}::boolean
        AND EXISTS (SELECT 1 FROM written)
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM written) AS writes FROM current`)
  return rows.length > 0
}

/* ─── dedupe and the per-Sim decision lease ────────────────────────────────── */

/**
 * Claim a (Sim, dedupeKey) unless it was claimed within the TTL.
 *
 * `DO NOTHING` would be WRONG here: it never refreshes `claimed_at`, so an expired key would keep
 * colliding and the Sim would be deduped forever. A TTL of 0 still means "never dedupe", because
 * an existing row's `claimed_at` is always at or before `now()`.
 */
export async function claim(
  db: Db,
  dedupeKey: string,
  fence: ExecutionFence,
  ttlSeconds = 90,
): Promise<ClaimResult> {
  const rows = await db.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), claimed AS (
      INSERT INTO event_dedupe (player_id, sim_id, dedupe_key, event_id, control_epoch, claimed_at)
      SELECT ${fence.scope[0]}, ${fence.scope[1]}, ${dedupeKey}, ${fence.requestId},
             ${fence.controlEpoch}, now()
      FROM current
      ON CONFLICT (player_id, sim_id, dedupe_key) DO UPDATE
        SET event_id = EXCLUDED.event_id,
            control_epoch = EXCLUDED.control_epoch,
            claimed_at = CASE
              WHEN event_dedupe.control_epoch = EXCLUDED.control_epoch
                AND event_dedupe.event_id = EXCLUDED.event_id
                THEN event_dedupe.claimed_at
              ELSE EXCLUDED.claimed_at
            END
        WHERE event_dedupe.event_id = EXCLUDED.event_id
           OR event_dedupe.claimed_at
              <= EXCLUDED.claimed_at - make_interval(secs => ${ttlSeconds})
      RETURNING old.event_id AS previous_event_id,
                old.control_epoch AS previous_control_epoch
    )
    SELECT true AS claimed, previous_event_id, previous_control_epoch FROM claimed
    UNION ALL
    SELECT false, NULL::text, NULL::bigint FROM current
    WHERE NOT EXISTS (SELECT 1 FROM claimed)`) as {
      claimed: boolean
      previous_event_id: string | null
      previous_control_epoch: number | string | null
    }[]
  const row = rows[0]
  if (row === undefined) return 'revoked'
  if (!row.claimed) return 'duplicate'
  return row.previous_event_id === fence.requestId
      && Number(row.previous_control_epoch) === fence.controlEpoch
    ? 'same_request'
    : 'ok'
}

/**
 * Grant a lease unless a live one is held by a DIFFERENT request.
 *
 * Single statement for the same reason as `claim`. This is also the guarantee a file-local SQLite
 * lease could never provide: it was invisible to a second process, so two servers would each
 * believe they held it.
 */
export async function acquireLease(
  db: Db, fence: ExecutionFence, ttlSeconds = 120,
): Promise<boolean> {
  const rows = await db.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), acquired AS (
      INSERT INTO decision_lease (player_id, sim_id, request_id, control_epoch, expires_at)
      SELECT ${fence.scope[0]}, ${fence.scope[1]}, ${fence.requestId},
             ${fence.controlEpoch}, now() + make_interval(secs => ${ttlSeconds})
      FROM current
      ON CONFLICT (player_id, sim_id) DO UPDATE
        SET request_id = EXCLUDED.request_id,
            control_epoch = EXCLUDED.control_epoch,
            expires_at = EXCLUDED.expires_at
        WHERE decision_lease.expires_at <= now()
           OR decision_lease.request_id = EXCLUDED.request_id
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM acquired) AS acquired FROM current`) as { acquired: boolean }[]
  if (rows[0] === undefined) throw new ExecutionRevokedError()
  return rows[0].acquired
}

export async function releaseLease(
  db: Db, fence: ExecutionFence,
): Promise<void> {
  await db.execute(sql`
    DELETE FROM decision_lease
    WHERE player_id = ${fence.scope[0]} AND sim_id = ${fence.scope[1]}
      AND request_id = ${fence.requestId} AND control_epoch = ${fence.controlEpoch}`)
}

export async function renewLease(
  db: Db, fence: ExecutionFence, ttlSeconds = 120,
): Promise<boolean> {
  const rows = await db.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), renewed AS (
      UPDATE decision_lease SET expires_at = now() + make_interval(secs => ${ttlSeconds})
      WHERE player_id = ${fence.scope[0]} AND sim_id = ${fence.scope[1]}
        AND request_id = ${fence.requestId}
        AND control_epoch = ${fence.controlEpoch} AND expires_at > now()
        AND EXISTS (SELECT 1 FROM current)
      RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM renewed) AS renewed FROM current`) as { renewed: boolean }[]
  if (rows[0] === undefined) throw new ExecutionRevokedError()
  return rows[0].renewed
}

/* ─── the turn: one event, its decisions, and the calls they paid for ──────── */

/** The complete replay input for one admitted event. */
export interface EventRecord {
  /** The mod's own id. A retry REUSES it, so it is an identifier, never a key. */
  eventId?: string | null
  type: string
  dedupeKey?: string | null
  onLot?: boolean
  gameSpeed?: number
  urgent: boolean
  payload?: Record<string, unknown> | null
  /** The action space the game offered, verbatim — the one replay input nothing can reconstruct. */
  actionMenu?: unknown
  actionsHealth?: Record<string, unknown> | null
  /** The slow half of who the Sim is, already serialized. */
  characterSheet?: string | null
  /** The volatile half: needs, mood, money, location, stored whole. */
  simContext?: unknown
  absTicks?: number | null
  simDay?: number | null
  simHour?: number | null
}

/** One entry in the Sim's timeline. Written once, complete, at settlement. */
export interface DecisionRecord {
  outcome: DecisionOutcome
  dispatchId?: string | null
  /** Event-scoped identity for entries that must survive a request retry exactly once. */
  idempotencyKey?: string | null
  actionId?: string | null
  /** Humanised affordance label — what the render falls back to for an act with no reason. */
  actionLabel?: string | null
  /** The agent's own first-person line. Null for autopilot acts, which read as the bare label. */
  description?: string | null
  causedBy?: string | null
  /** What the game reported back about the dispatch, once it does. */
  status?: string | null
  /** Whole request, not just the model call. */
  latencyMs?: number
  error?: string | null
  absTicks?: number | null
  simDay?: number | null
  simHour?: number | null
}

/** Everything one turn adds to the record, committed together or not at all. */
export interface TurnRecord {
  runId: string
  /** Absent for a resumed or scheduled turn: there is no fresh event to record. */
  event?: EventRecord | undefined
  /** Usually one. Witnessed autonomy adds a second entry for the same event. */
  decisions: readonly DecisionRecord[]
  /** Ids returned by `beginLlmCall` for this turn's physical attempts. */
  attemptIds?: readonly string[] | undefined
}

/** Record the admitted event and return its id, or throw if the epoch has moved on. */
export async function insertGameEvent(
  executor: SqlExecutor,
  fence: ExecutionFence,
  runId: string,
  event: EventRecord,
): Promise<number> {
  const rows = await executor.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), inserted AS (
      INSERT INTO game_event
      (run_id, player_id, sim_id, event_id, type, dedupe_key, on_lot, game_speed, urgent,
       payload, action_menu, actions_health, character_sheet, sim_context,
       abs_ticks, sim_day, sim_hour)
      SELECT ${runId}::uuid, ${fence.scope[0]}, ${fence.scope[1]},
             ${event.eventId ?? null}, ${event.type}, ${event.dedupeKey ?? null},
             ${event.onLot ?? true}, ${event.gameSpeed ?? 0}, ${event.urgent},
             ${jsonbText(event.payload ?? {})}::jsonb,
             ${jsonbText(event.actionMenu ?? {})}::jsonb,
             ${jsonbText(event.actionsHealth ?? {})}::jsonb,
             ${event.characterSheet ?? null},
             ${jsonbText(event.simContext ?? {})}::jsonb,
             ${event.absTicks ?? null}, ${event.simDay ?? null}, ${event.simHour ?? null}
      FROM current
      RETURNING id
    )
    SELECT id::text AS id FROM inserted`) as { id: string }[]
  if (rows[0] === undefined) throw new ExecutionRevokedError()
  return Number(rows[0].id)
}

/**
 * Insert one complete decision.
 *
 * Returns its id, or `null` when an idempotency key had already claimed the slot — a retry, which
 * is a success. Throws when the epoch has moved on. The row is never opened early and settled
 * later: an unsettled row would advance the memory cursor and then settle below it, never to be
 * compressed or shown.
 */
export async function insertDecision(
  executor: SqlExecutor,
  fence: ExecutionFence,
  runId: string,
  opts: DecisionRecord,
  eventId: number | null = null,
): Promise<number | null> {
  const rows = await executor.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), inserted AS (
      INSERT INTO decision
      (player_id, sim_id, run_id, event_id, request_id, dispatch_id, idempotency_key, outcome,
       caused_by, description, action_id, action_label, status, latency_ms, error,
       abs_ticks, sim_day, sim_hour)
      SELECT ${fence.scope[0]}, ${fence.scope[1]}, ${runId}::uuid, ${eventId}::bigint,
             ${fence.requestId}, ${opts.dispatchId ?? null}::uuid, ${opts.idempotencyKey ?? null},
             ${opts.outcome}, ${opts.causedBy ?? null}, ${opts.description ?? null},
             ${opts.actionId ?? null}, ${opts.actionLabel ?? null}, ${opts.status ?? null},
             ${opts.latencyMs ?? 0}, ${opts.error ?? null},
             ${opts.absTicks ?? null}, ${opts.simDay ?? null}, ${opts.simHour ?? null}
      FROM current
      ON CONFLICT (player_id, sim_id, idempotency_key) WHERE idempotency_key IS NOT NULL
        DO NOTHING
      RETURNING id
    )
    SELECT (SELECT id::text FROM inserted) AS id FROM current`) as { id: string | null }[]
  const row = rows[0]
  if (row === undefined) throw new ExecutionRevokedError()
  return row.id === null ? null : Number(row.id)
}

/**
 * Attribute this turn's physical attempts to the decision they produced.
 *
 * The rate claim necessarily precedes the decision by the whole turn, so this is the one statement
 * that can join them. It is never load-bearing: the budget gate sums over the Sim and needs no
 * join, and a call whose turn ended in a refusal keeps a NULL decision, which is meaningful.
 */
async function attributeLlmCalls(
  executor: SqlExecutor,
  scope: Scope,
  decisionId: number,
  attemptIds: readonly string[],
): Promise<void> {
  await executor.execute(sql`
    UPDATE llm_call SET decision_id = ${decisionId}
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND decision_id IS NULL
      AND id IN (${sql.join(attemptIds.map((id) => sql`${id}::bigint`), sql`, `)})`)
}

/** Everything one turn records, on a transaction the caller already owns. */
export async function recordTurnInTransaction(
  tx: SqlExecutor,
  fence: ExecutionFence,
  turn: TurnRecord,
): Promise<number | null> {
  const eventId = turn.event === undefined
    ? null
    : await insertGameEvent(tx, fence, turn.runId, turn.event)
  let settled: number | null = null
  for (const decision of turn.decisions) {
    const id = await insertDecision(tx, fence, turn.runId, decision, eventId)
    // The turn's own outcome is recorded last; anything before it is a companion entry, and a
    // retry that inserted nothing leaves the first attempt's attribution standing.
    if (id !== null) settled = id
  }
  if (settled !== null && turn.attemptIds !== undefined && turn.attemptIds.length > 0) {
    await attributeLlmCalls(tx, fence.scope, settled, turn.attemptIds)
  }
  return settled
}

/**
 * Record one whole turn: the event, its decisions, the calls they paid for, and — when the request
 * ends here — the receipt that settles its HTTP response.
 *
 * One transaction, so a crash can never leave a settled request with no narration. That is the one
 * property the record cannot reconstruct: the mod's replay returns the committed response and
 * never asks again.
 */
export async function recordTurn(
  db: Db,
  fence: ExecutionFence,
  turn: TurnRecord,
  ingress?: IngressSettlement,
): Promise<void> {
  await db.transaction(async (tx) => {
    await recordTurnInTransaction(tx, fence, turn)
    if (ingress !== undefined
        && !await completeIngress(tx, ingress.claim, ingress.response)) {
      throw new Error('ingress receipt settlement was not acknowledged')
    }
  })
}

/* ─── the clocks that read it ──────────────────────────────────────────────── */

/**
 * Decisions in the recent window.
 *
 * WINDOWED deliberately: counting every decision ever recorded — with nothing pruning the table —
 * would grow without bound and mean less every day.
 */
export async function decisionsThisSession(
  db: Db, scope: Scope, windowSeconds = 86_400,
): Promise<number> {
  const rows = await db.execute(sql`
    SELECT count(*)::int AS n FROM decision
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND ${lived}
      AND ts >= now() - make_interval(secs => ${windowSeconds})`)
  return Number((rows[0] as { n: number } | undefined)?.n ?? 0)
}

export async function consecutiveSameAction(
  db: Db, scope: Scope, actionId: string,
): Promise<number> {
  const rows = await db.execute(sql`
    SELECT action_id FROM decision
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND action_id IS NOT NULL AND ${lived}
    ORDER BY id DESC LIMIT 50`) as { action_id: string }[]
  let n = 0
  for (const r of rows) {
    if (r.action_id !== actionId) break
    n += 1
  }
  return n
}

export async function recentActionIds(db: Db, scope: Scope, n = 3): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT action_id FROM decision
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND action_id IS NOT NULL AND ${lived}
    ORDER BY id DESC LIMIT ${n}`) as { action_id: string }[]
  return rows.map((r) => r.action_id)
}

/**
 * Game-tick delta between `nowTicks` and this Sim's last response to a RAW world event. NEGATIVE
 * means the clock rewound (save reload) — the caller treats that as elapsed. NULL means no
 * paceable history.
 *
 * Two filters, one rule: what the Sim LIVED, and what the WORLD actually threw at it. A Sim
 * refused for six hours has not been living, and pacing it by our own bookkeeping would throttle
 * it further. And only rows that settled a real event pace anything (`event_id IS NOT NULL`) —
 * **an act chain is paced from the event it answered, never from the act it ends on**: every hop
 * after the first carries no event of its own, the finally dispatched act included, and none of
 * them re-arm this clock. Anchoring on the committed act instead would let the length of our own
 * tool loop set how often the world may interrupt the Sim, so a model that deliberates longer
 * would live in a quieter world than one that answers at once — a bias, not a pace.
 *
 * Sim time, not wall time: tempo paces the life, and the life's only clock is the game's.
 */
export async function ticksSinceLastDecision(
  db: Db,
  scope: Scope,
  nowTicks: number
): Promise<number | null> {
  const rows = await db.execute(sql`
    SELECT ${nowTicks}::bigint - max(abs_ticks) AS delta FROM decision
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND event_id IS NOT NULL AND abs_ticks IS NOT NULL AND ${lived}`)
  const delta = (rows[0] as { delta: number | string | null } | undefined)?.delta
  if (delta === null || delta === undefined) return null
  return Number(delta)
}

/* ─── model calls: the per-hour cap and the lifetime spend ─────────────────── */

/** What is known before the provider is called. */
export interface LlmCallRequest {
  runId: string
  provider: string
  requestedModel: string
  /** The exact generation input, verbatim. */
  promptText?: string | null
  /** Set instead of a decision when the call belongs to a scheduled reflection. */
  jobId?: string | null
}

/** What is known once it answers. */
export interface LlmCallResult {
  /** The model ACTUALLY served, which can differ from the one requested. */
  servedModel: string
  generationId: string | null
  finishReason: string | null
  latencyMs: number
  promptTokens: number
  completionTokens: number
  /** ⊂ completionTokens. Never add it to the total. */
  reasoningTokens: number
  /** ⊂ promptTokens. */
  cachedPromptTokens: number
  totalTokens: number
  /** Exact decimal string, priced by whatever model actually answered. Never a float. */
  costUsd: string | null
  rawUsage: Record<string, unknown> | null
  /** The model's full reply, verbatim. ARCHITECTURE.md §9. */
  responseText: string | null
  reasoningText: string | null
}

export type LlmCallSettlement =
  | { outcome: 'ok'; result: LlmCallResult }
  | { outcome: 'error'; error: string }

/**
 * Admit one model call against the per-hour cap, BEFORE the response is known.
 *
 * The Sim row is the one per-Sim rate mutex: its post-lock READ COMMITTED snapshot both fences the
 * epoch and makes concurrent attempts observe the preceding committed count. The window is
 * evaluated by Postgres, so the gate is exact rather than as exact as each app process's clock.
 *
 * Must be called for EVERY model call including the resume inside the tool loop — an LLM-driven
 * action costs two calls and ARCHITECTURE.md §6/§7 requires both to count.
 */
export async function beginLlmCall(
  db: Db,
  fence: ExecutionFence,
  limit: number,
  request: LlmCallRequest,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    await lockExecutionForUpdate(tx, fence)
    const rows = await tx.execute(sql`
      INSERT INTO llm_call
        (player_id, sim_id, run_id, job_id, provider, requested_model, prompt_text)
      SELECT ${fence.scope[0]}, ${fence.scope[1]}, ${request.runId}::uuid,
             ${request.jobId ?? null}::uuid, ${request.provider}, ${request.requestedModel},
             ${request.promptText ?? null}
      WHERE (SELECT count(*) FROM llm_call
             WHERE player_id = ${fence.scope[0]} AND sim_id = ${fence.scope[1]}
               AND started_at >= now() - interval '1 hour') < ${Math.max(0, limit)}
      RETURNING id::text AS id`) as { id: string }[]
    return rows[0]?.id ?? null
  })
}

/** Settle the exact admitted attempt before its result can influence another generation. */
export async function finishLlmCall(
  db: Db,
  scope: Scope,
  attemptId: string,
  settlement: LlmCallSettlement,
): Promise<boolean> {
  if (!/^[1-9]\d*$/.test(attemptId)) throw new TypeError('invalid model attempt id')
  const detail = settlement.outcome === 'error' ? settlement.error.slice(0, 300) : null
  if (settlement.outcome === 'error' && detail === '') {
    throw new TypeError('provider error detail is required')
  }
  const call = settlement.outcome === 'ok' ? settlement.result : null
  const rows = await db.execute(sql`
    UPDATE llm_call SET
      outcome = ${settlement.outcome},
      error = ${detail},
      served_model = ${call?.servedModel ?? null},
      generation_id = ${call?.generationId ?? null},
      finish_reason = ${call?.finishReason ?? null},
      latency_ms = ${call?.latencyMs ?? 0},
      prompt_tokens = ${call?.promptTokens ?? 0},
      completion_tokens = ${call?.completionTokens ?? 0},
      total_tokens = ${call?.totalTokens ?? 0},
      reasoning_tokens = ${call?.reasoningTokens ?? 0},
      cached_prompt_tokens = ${call?.cachedPromptTokens ?? 0},
      cost_usd = ${call?.costUsd ?? null}::numeric,
      raw_usage = ${call?.rawUsage == null ? null : jsonbText(call.rawUsage)}::jsonb,
      response_text = ${call?.responseText ?? null},
      reasoning_text = ${call?.reasoningText ?? null},
      completed_at = now()
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND id = ${attemptId}::bigint AND outcome = 'pending'
    RETURNING 1`)
  return rows.length > 0
}

export async function llmCallsLastHour(db: Db, scope: Scope): Promise<number> {
  const rows = await db.execute(sql`
    SELECT count(*)::int AS n FROM llm_call
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND started_at >= now() - interval '1 hour'`)
  return Number((rows[0] as { n: number } | undefined)?.n ?? 0)
}

/**
 * Exact lifetime spend for one Sim, across every run it has ever lived.
 *
 * One row per physical attempt, one table, no compensation: the same rows that make the per-hour
 * cap exact make the USD budget exact. Cost is whatever the provider reported for that generation,
 * so a mid-life model switch is priced correctly per call with no price table anywhere.
 */
export async function lifetimeSpend(db: Db, scope: Scope): Promise<string> {
  const rows = await db.execute(sql`
    SELECT coalesce(sum(cost_usd), 0)::text AS total FROM llm_call
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}`)
  return (rows[0] as { total: string } | undefined)?.total ?? '0'
}

interface DecimalParts {
  units: bigint
  scale: number
}

export class InvalidBudgetDecimalError extends Error {
  constructor(field: 'spent' | 'budget') {
    super(`invalid ${field} accounting decimal`)
    this.name = 'InvalidBudgetDecimalError'
  }
}

function decimalParts(value: string, field: 'spent' | 'budget'): DecimalParts {
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value)
  if (match === null || (field === 'budget' && match[1] === '-')) {
    throw new InvalidBudgetDecimalError(field)
  }
  const fraction = match[3] ?? ''
  const magnitude = BigInt(`${match[2]}${fraction}`)
  return {
    units: match[1] === '-' ? -magnitude : magnitude,
    scale: fraction.length,
  }
}

/** Compare exact accounting decimals without floating-point rounding. */
export function exceedsBudget(
  persistedSpend: string,
  budget: string,
): boolean {
  const spent = decimalParts(persistedSpend, 'spent')
  const b = decimalParts(budget, 'budget')
  const scale = Math.max(b.scale, spent.scale)
  const aligned = (value: DecimalParts): bigint =>
    value.units * BigInt(10) ** BigInt(scale - value.scale)
  return aligned(spent) >= aligned(b)
}

/* ─── independent memory and soul schedules ───────────────────────────────── */

export interface ScheduleState {
  memoryPeriod: number
  memoryWindowStartTicks: number
  memoryCursorId: number
  soulPeriod: number
  soulReflectionAtTicks: number
}


type ScheduleLane = 'memory' | 'soul' | 'stage'
type SchedulePhase = 'generate' | 'await_memory' | 'stage_summary'

export interface ScheduleReservation {
  jobId: string
  claimToken: string
  fence: ExecutionFence
  lane: ScheduleLane
  phase: SchedulePhase
  windowStartTicks: number
  windowEndTicks: number
  inputStartTicks: number
  inputStartDecisionId: number
  inputEndDecisionId: number
  period: number | null
  fromStage: number | null
  toStage: number | null
  stageStartedTicks: number | null
  transitionTicks: number | null
  dependsOnJobId: string | null
  attemptCount: number
}

export interface SoulWorkCommit {
  reservation: ScheduleReservation
  soul: { stage: string; body: string }
}

export interface ReservedSchedules {
  memory: ScheduleReservation | null
  soul: ScheduleReservation | null
  stage: ScheduleReservation | null
}

interface ScheduleJobRow {
  job_id: string
  player_id: string
  sim_id: string
  claim_token: string | null
  claim_owner: string | null
  claim_control_epoch: number | string | null
  claim_capture_session_id: string | null
  claim_capture_sequence: string | null
  lane: string
  phase: string
  window_start_ticks: number | string
  window_end_ticks: number | string
  input_start_ticks: number | string
  input_start_decision_id: number | string
  input_end_decision_id: number | string
  period: number | null
  from_stage: number | null
  to_stage: number | null
  stage_started_ticks: number | string | null
  transition_ticks: number | string | null
  depends_on_job_id: string | null
  attempt_count: number
}

function scheduleReservation(row: ScheduleJobRow): ScheduleReservation {
  if (row.claim_token === null || row.claim_owner === null
      || row.claim_control_epoch === null || row.claim_capture_session_id === null
      || row.claim_capture_sequence === null) {
    throw new Error('reflection job was returned without an execution claim')
  }
  return {
    jobId: row.job_id,
    claimToken: row.claim_token,
    fence: {
      scope: [row.player_id, row.sim_id],
      controlEpoch: Number(row.claim_control_epoch),
      captureSessionId: row.claim_capture_session_id,
      captureSequence: row.claim_capture_sequence,
      requestId: row.claim_owner,
    },
    lane: row.lane as ScheduleLane,
    phase: row.phase as SchedulePhase,
    windowStartTicks: Number(row.window_start_ticks),
    windowEndTicks: Number(row.window_end_ticks),
    inputStartTicks: Number(row.input_start_ticks),
    inputStartDecisionId: Number(row.input_start_decision_id),
    inputEndDecisionId: Number(row.input_end_decision_id),
    period: row.period === null ? null : Number(row.period),
    fromStage: row.from_stage === null ? null : Number(row.from_stage),
    toStage: row.to_stage === null ? null : Number(row.to_stage),
    stageStartedTicks: row.stage_started_ticks === null ? null : Number(row.stage_started_ticks),
    transitionTicks: row.transition_ticks === null ? null : Number(row.transition_ticks),
    dependsOnJobId: row.depends_on_job_id,
    attemptCount: Number(row.attempt_count),
  }
}

const scheduleColumns = sql.raw(`
  job_id, player_id, sim_id, claim_token, claim_owner, claim_control_epoch,
  claim_capture_session_id, claim_capture_sequence, lane, phase,
  window_start_ticks, window_end_ticks, input_start_ticks,
  input_start_decision_id, input_end_decision_id, period, from_stage, to_stage,
  stage_started_ticks, transition_ticks, depends_on_job_id, attempt_count
`)

/** `completed` and `canceled` are terminal; everything else is a job still owed. */
const jobIsLive = sql.raw(`phase NOT IN ('completed', 'canceled')`)

/** Move one live job forward without touching its claim, and return its exact new row. */
async function advanceJob(
  tx: SqlExecutor,
  jobId: string,
  set: SQL,
): Promise<ScheduleJobRow | undefined> {
  const rows = await tx.execute(sql`
    UPDATE reflection_job SET ${set}
    WHERE job_id = ${jobId}::uuid AND ${jobIsLive}
    RETURNING ${scheduleColumns}`) as unknown as ScheduleJobRow[]
  return rows[0]
}

/** The exact operational-journal watermark. `0` legitimately means "before the first decision". */
const decisionWatermark = (scope: Scope) => sql`
  SELECT coalesce(max(id), 0)::bigint AS cursor FROM decision
  WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND ${lived}`

/** Seed both committed clocks at first sight and rebase branch-local cutoffs after a rewind. */
export async function prepareSchedules(
  db: Db,
  fence: ExecutionFence,
  nowTicks: number,
  observedStage: number | null,
): Promise<ScheduleState | null> {
  const { scope } = fence
  return db.transaction(async (tx) => {
    const prior = await tx.execute(sql`
      SELECT schedule_observed_at_ticks
      FROM sim
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
        AND admitted_capture_session_id = ${fence.captureSessionId}::uuid
        AND admitted_capture_sequence = ${fence.captureSequence}::bigint
        AND admitted_request_id = ${fence.requestId}
      FOR UPDATE`) as {
      schedule_observed_at_ticks: number | string | null
    }[]
    if (prior[0] === undefined) throw new ExecutionRevokedError()
    const rewound = prior[0].schedule_observed_at_ticks !== null
      && Number(prior[0].schedule_observed_at_ticks) > nowTicks
    const cursorRows = await tx.execute(decisionWatermark(scope)) as {
      cursor: number | string
    }[]
    const currentCursor = Number(cursorRows[0]?.cursor ?? 0)
    // A rewind retires every live job plus completed work at or after the replacement boundary.
    // Away from a rewind, only live work strictly beyond the observed clock is stale.
    await tx.execute(sql`
      UPDATE reflection_job SET
        phase = 'canceled', claim_token = NULL, claim_owner = NULL,
        claim_control_epoch = NULL, claim_capture_session_id = NULL,
        claim_capture_sequence = NULL, claim_expires_at = NULL
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND phase <> 'canceled'
        AND ((${rewound} AND ${jobIsLive})
          OR (${rewound} AND phase = 'completed'
            AND greatest(window_end_ticks, coalesce(transition_ticks, window_end_ticks))
              >= ${nowTicks})
          OR (NOT ${rewound} AND ${jobIsLive}
            AND greatest(window_end_ticks, coalesce(transition_ticks, window_end_ticks))
              > ${nowTicks})
          OR (${rewound} AND ${observedStage}::integer IS NOT NULL
            AND ((lane = 'stage' AND to_stage > ${observedStage})
              OR (lane = 'soul' AND depends_on_job_id IN (
                SELECT stage.job_id FROM reflection_job AS stage
                WHERE stage.player_id = ${scope[0]} AND stage.sim_id = ${scope[1]}
                  AND stage.lane = 'stage' AND stage.to_stage > ${observedStage}
              )))))`)

    if (rewound) {
      // The soul is restored by the same invalidation: the newest valid soul row is once again the
      // one that was current before the discarded future.
      await tx.execute(sql`
        UPDATE memory SET valid = false
        WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND valid = true
          AND (abs_ticks >= ${nowTicks}
            OR (${observedStage}::integer IS NOT NULL AND kind = 'stage' AND
              ${stageOrdinalSql} >= ${observedStage})
            -- A soul/aspiration row slips past both tests above: it is kind='soul', and its write
            -- tick can predate the boundary, yet the job that wrote it was just canceled with the
            -- discarded future (a soul depends_on a stage the rewind undid). The soul the Sim keeps
            -- must be one a SURVIVING job wrote, so retire every row whose writer this same rewind
            -- retired — the invalidation just above cancels those jobs first.
            OR written_by_job_id IN (
              SELECT job_id FROM reflection_job
              WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND phase = 'canceled'
            ))`)
    }

    const rows = await tx.execute(sql`
      UPDATE sim SET
        memory_flush_period = coalesce(memory_flush_period, 0),
        soul_reflection_period = coalesce(soul_reflection_period, 0),
        memory_window_start_ticks = CASE
          WHEN memory_window_start_ticks IS NULL
            OR schedule_observed_at_ticks IS NULL OR ${rewound}
            THEN ${nowTicks}
          ELSE memory_window_start_ticks
        END,
        memory_cursor_id = CASE
          WHEN schedule_observed_at_ticks IS NULL OR ${rewound}
            THEN nullif(${currentCursor}::bigint, 0)
          ELSE memory_cursor_id
        END,
        soul_reflection_at_ticks = CASE
          WHEN soul_reflection_at_ticks IS NULL
            OR schedule_observed_at_ticks IS NULL OR ${rewound}
            THEN ${nowTicks}
          ELSE soul_reflection_at_ticks
        END,
        memory_stage = CASE
          WHEN ${rewound} AND ${observedStage}::integer IS NOT NULL THEN ${observedStage}
          ELSE memory_stage
        END,
        stage_start_ticks = CASE
          WHEN ${rewound} AND ${observedStage}::integer IS NOT NULL THEN ${nowTicks}
          ELSE stage_start_ticks
        END,
        schedule_observed_at_ticks = ${nowTicks}
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
        AND admitted_capture_session_id = ${fence.captureSessionId}::uuid
        AND admitted_capture_sequence = ${fence.captureSequence}::bigint
        AND admitted_request_id = ${fence.requestId}
      RETURNING memory_flush_period, memory_window_start_ticks,
                coalesce(memory_cursor_id, 0)::bigint AS memory_cursor_id,
                soul_reflection_period, soul_reflection_at_ticks`) as {
      memory_flush_period: number
      memory_window_start_ticks: number
      memory_cursor_id: number | string
      soul_reflection_period: number
      soul_reflection_at_ticks: number
    }[]
    const row = rows[0]
    if (row === undefined) throw new ExecutionRevokedError()

    return {
      memoryPeriod: Number(row.memory_flush_period),
      memoryWindowStartTicks: Number(row.memory_window_start_ticks),
      memoryCursorId: Number(row.memory_cursor_id),
      soulPeriod: Number(row.soul_reflection_period),
      soulReflectionAtTicks: Number(row.soul_reflection_at_ticks),
    }
  })
}

interface ReserveScheduleOptions {
  memoryIntervalTicks: number
  soulIntervalTicks: number
  observedStage: number | null
  claimTtlSeconds?: number
  aspirationStage: number
}

/**
 * Reserve all due schedule lanes from one committed snapshot.
 *
 * Reservations never move the Sim row. A released or expired claim reuses the same job, period and
 * exact tick window. The locked Sim makes stage/memory coordination one serial decision while
 * still allowing the returned memory and soul calls to run concurrently.
 *
 * A stage transition owns no memory window of its own: when the stage it is leaving has unflushed
 * life in it, the stage job SPAWNS an ordinary memory job and waits on it, which is exactly what
 * `depends_on_job_id` already models.
 */
export async function reserveScheduledWork(
  db: Db,
  fence: ExecutionFence,
  nowTicks: number,
  options: ReserveScheduleOptions,
): Promise<ReservedSchedules> {
  const { scope } = fence
  const claimTtl = Math.max(1, options.claimTtlSeconds ?? 180)
  const memoryInterval = Math.max(1, options.memoryIntervalTicks)
  const soulInterval = Math.max(1, options.soulIntervalTicks)

  return db.transaction(async (tx) => {
    const configs = await tx.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks,
             soul_reflection_period, soul_reflection_at_ticks,
             memory_stage, stage_start_ticks,
             coalesce(memory_cursor_id, 0)::bigint AS memory_cursor_id
      FROM sim
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
        AND admitted_capture_session_id = ${fence.captureSessionId}::uuid
        AND admitted_capture_sequence = ${fence.captureSequence}::bigint
        AND admitted_request_id = ${fence.requestId}
      FOR UPDATE`) as {
      memory_flush_period: number
      memory_window_start_ticks: number | string
      soul_reflection_period: number
      soul_reflection_at_ticks: number | string
      memory_stage: number | null
      stage_start_ticks: number | string | null
      memory_cursor_id: number | string
    }[]
    const config = configs[0]
    if (config === undefined) throw new ExecutionRevokedError()
    const cursorRows = await tx.execute(decisionWatermark(scope)) as {
      cursor: number | string
    }[]
    const inputEndDecisionId = Number(cursorRows[0]?.cursor ?? 0)

    if (config.memory_stage === null && options.observedStage !== null) {
      await tx.execute(sql`
        UPDATE sim SET memory_stage = ${options.observedStage}, stage_start_ticks = ${nowTicks}
        WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND memory_stage IS NULL`)
      config.memory_stage = options.observedStage
      config.stage_start_ticks = nowTicks
    }

    const loadLive = async (): Promise<ScheduleJobRow[]> => {
      const rows = await tx.execute(sql`
        SELECT ${scheduleColumns} FROM reflection_job
        WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND ${jobIsLive}
        ORDER BY created_at
        FOR UPDATE`)
      return rows as unknown as ScheduleJobRow[]
    }

    const claimRow = async (row: ScheduleJobRow): Promise<ScheduleReservation | null> => {
      const claimed = await tx.execute(sql`
        UPDATE reflection_job SET
          claim_token = gen_random_uuid(), claim_owner = ${fence.requestId},
          claim_control_epoch = ${fence.controlEpoch},
          claim_capture_session_id = ${fence.captureSessionId}::uuid,
          claim_capture_sequence = ${fence.captureSequence}::bigint,
          claim_expires_at = now() + make_interval(secs => ${claimTtl}),
          attempt_count = attempt_count + 1
        WHERE job_id = ${row.job_id}::uuid AND ${jobIsLive}
          AND (claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= now())
        RETURNING ${scheduleColumns}`) as unknown as ScheduleJobRow[]
      return claimed[0] === undefined ? null : scheduleReservation(claimed[0])
    }

    const insertClaimed = async (values: {
      lane: ScheduleLane
      phase: SchedulePhase
      windowStartTicks: number
      windowEndTicks: number
      inputStartTicks?: number
      inputEndDecisionId?: number
      period?: number | null
      fromStage?: number | null
      toStage?: number | null
      stageStartedTicks?: number | null
      transitionTicks?: number | null
      dependsOnJobId?: string | null
    }): Promise<ScheduleReservation> => {
      const inserted = await tx.execute(sql`
        INSERT INTO reflection_job
          (player_id, sim_id, lane, phase,
           window_start_ticks, window_end_ticks, input_start_ticks,
           input_start_decision_id, input_end_decision_id, period, from_stage, to_stage,
           stage_started_ticks, transition_ticks, depends_on_job_id,
           claim_token, claim_owner, claim_control_epoch,
           claim_capture_session_id, claim_capture_sequence, claim_expires_at, attempt_count)
        VALUES
          (${scope[0]}, ${scope[1]}, ${values.lane}, ${values.phase},
           ${values.windowStartTicks}, ${values.windowEndTicks},
           ${values.inputStartTicks ?? values.windowStartTicks},
           ${Number(config.memory_cursor_id)},
           ${values.inputEndDecisionId ?? inputEndDecisionId}, ${values.period ?? null},
           ${values.fromStage ?? null}, ${values.toStage ?? null},
           ${values.stageStartedTicks ?? null}, ${values.transitionTicks ?? null},
           ${values.dependsOnJobId ?? null}::uuid, gen_random_uuid(), ${fence.requestId},
           ${fence.controlEpoch}, ${fence.captureSessionId}::uuid,
           ${fence.captureSequence}::bigint,
           now() + make_interval(secs => ${claimTtl}), 1)
        RETURNING ${scheduleColumns}`) as unknown as ScheduleJobRow[]
      const row = inserted[0]
      if (row === undefined) throw new Error('failed to reserve reflection job')
      return scheduleReservation(row)
    }

    /** The period a stage transition still owes, as an ordinary memory job it can wait on. */
    const spawnFinalPeriod = (endTicks: number, endDecisionId: number) => insertClaimed({
      lane: 'memory',
      phase: 'generate',
      windowStartTicks: Number(config.memory_window_start_ticks),
      windowEndTicks: endTicks,
      inputEndDecisionId: endDecisionId,
      period: Number(config.memory_flush_period) + 1,
    })

    const live = await loadLive()
    const activeMemory = live.find((row) => row.lane === 'memory')
    let activeStage = live.find((row) => row.lane === 'stage')
    let memory: ScheduleReservation | null = null
    let stage: ScheduleReservation | null = null

    if (activeStage !== undefined && activeStage.phase === 'await_memory') {
      const dependencies = await tx.execute(sql`
        SELECT phase FROM reflection_job
        WHERE job_id = ${activeStage.depends_on_job_id}::uuid`) as { phase: string }[]
      if (dependencies[0]?.phase === 'completed') {
        const transition = Number(activeStage.transition_ticks)
        const transitionCursor = Number(activeStage.input_end_decision_id)
        // The dependency may have closed a window that ended before the transition did.
        if (Number(config.memory_cursor_id) < transitionCursor) {
          let dependency = activeMemory?.job_id
          if (dependency === undefined) {
            memory = await spawnFinalPeriod(transition, transitionCursor)
            dependency = memory.jobId
          }
          activeStage = await advanceJob(tx, activeStage.job_id, sql`
            depends_on_job_id = ${dependency}::uuid`)
        } else {
          activeStage = await advanceJob(tx, activeStage.job_id, sql`phase = 'stage_summary'`)
        }
      }
    }

    let hasStageJob = activeStage !== undefined
    if (activeStage !== undefined) {
      stage = await claimRow(activeStage)
    } else if (options.observedStage !== null
      && config.memory_stage !== null
      && options.observedStage > Number(config.memory_stage)) {
      if (config.stage_start_ticks === null) {
        throw new Error('current memory stage has no start tick')
      }
      const stageStarted = Number(config.stage_start_ticks)
      const duration = nowTicks - stageStarted
      const needsFinalPeriod = duration > SIM_DAY_TICKS && duration >= memoryInterval
        && Number(config.memory_window_start_ticks) < nowTicks
      let dependency = needsFinalPeriod ? activeMemory?.job_id ?? null : null
      if (needsFinalPeriod && dependency === null) {
        memory = await spawnFinalPeriod(nowTicks, inputEndDecisionId)
        dependency = memory.jobId
      }
      stage = await insertClaimed({
        lane: 'stage',
        phase: dependency === null ? 'stage_summary' : 'await_memory',
        windowStartTicks: stageStarted,
        windowEndTicks: nowTicks,
        inputStartTicks: Number(config.memory_window_start_ticks),
        fromStage: Number(config.memory_stage),
        toStage: options.observedStage,
        stageStartedTicks: stageStarted,
        transitionTicks: nowTicks,
        dependsOnJobId: dependency,
      })
      hasStageJob = true
    }

    if (memory === null && activeMemory !== undefined) {
      // A stage waiting on this exact memory window must own both claims in the same attempt.
      if (!hasStageJob || stage?.phase === 'await_memory') memory = await claimRow(activeMemory)
    } else if (memory === null && !hasStageJob
      && Number(config.memory_window_start_ticks) + memoryInterval <= nowTicks) {
      memory = await insertClaimed({
        lane: 'memory',
        phase: 'generate',
        windowStartTicks: Number(config.memory_window_start_ticks),
        windowEndTicks: nowTicks,
        period: Number(config.memory_flush_period) + 1,
      })
    }

    const activeSoul = live.find((row) => row.lane === 'soul')
    const stages = await tx.execute(sql`
        SELECT stage.job_id
        FROM reflection_job AS stage
        WHERE ${options.observedStage}::integer = ${options.aspirationStage}
          AND stage.player_id = ${scope[0]} AND stage.sim_id = ${scope[1]}
          AND stage.lane = 'stage' AND stage.phase = 'completed'
          AND stage.to_stage = ${options.aspirationStage}
          AND NOT EXISTS (
            SELECT 1 FROM reflection_job AS soul
            WHERE soul.depends_on_job_id = stage.job_id
              AND soul.lane = 'soul' AND soul.phase <> 'canceled'
          )
        ORDER BY stage.created_at DESC
        LIMIT 1
        FOR UPDATE OF stage`) as { job_id: string }[]
    const aspirationStageJobId = stages[0]?.job_id ?? null
    let soul: ScheduleReservation | null = null
    if (activeSoul !== undefined) {
      soul = await claimRow(activeSoul)
    } else if (aspirationStageJobId !== null
      || Number(config.soul_reflection_at_ticks) + soulInterval <= nowTicks) {
      soul = await insertClaimed({
        lane: 'soul',
        phase: 'generate',
        windowStartTicks: Number(config.soul_reflection_at_ticks),
        windowEndTicks: nowTicks,
        inputStartTicks: Number(config.memory_window_start_ticks),
        period: Number(config.soul_reflection_period) + 1,
        dependsOnJobId: aspirationStageJobId,
      })
    }

    return { memory, soul, stage }
  })
}

/** Release one failed/blank/rate-denied attempt without changing its exact durable job. */
export async function releaseScheduledWork(
  db: Db,
  reservation: ScheduleReservation,
): Promise<void> {
  const fence = reservation.fence
  await db.execute(sql`
    UPDATE reflection_job SET
      claim_token = NULL, claim_owner = NULL, claim_control_epoch = NULL,
      claim_capture_session_id = NULL, claim_capture_sequence = NULL,
      claim_expires_at = NULL
    WHERE job_id = ${reservation.jobId}::uuid AND claim_token = ${reservation.claimToken}::uuid
      AND claim_owner = ${fence.requestId} AND claim_control_epoch = ${fence.controlEpoch}
      AND claim_capture_session_id = ${fence.captureSessionId}::uuid
      AND claim_capture_sequence = ${fence.captureSequence}::bigint
      AND ${jobIsLive}`)
}

/** Complete a claimed job, releasing its claim in the same statement. */
const completeJob = (reservation: ScheduleReservation) => sql`
  UPDATE reflection_job SET
    phase = 'completed', claim_token = NULL, claim_owner = NULL, claim_control_epoch = NULL,
    claim_capture_session_id = NULL, claim_capture_sequence = NULL, claim_expires_at = NULL
  WHERE job_id = ${reservation.jobId}::uuid AND claim_token = ${reservation.claimToken}::uuid
    AND claim_control_epoch = ${reservation.fence.controlEpoch}`

/** Atomically write a period memory and make its boundary visible. */
export async function commitMemoryWork(
  db: Db,
  reservation: ScheduleReservation,
  memory: { stage: string; body: string },
): Promise<boolean> {
  if (reservation.lane !== 'memory' || reservation.period === null || memory.body === '') {
    return false
  }
  const fence = reservation.fence
  const scope = fence.scope
  const period = reservation.period
  return db.transaction(async (tx) => {
    await lockExecutionForUpdate(tx, fence)
    const jobs = await tx.execute(sql`
      SELECT 1 FROM reflection_job
      WHERE job_id = ${reservation.jobId}::uuid AND claim_token = ${reservation.claimToken}::uuid
        AND claim_control_epoch = ${fence.controlEpoch}
        AND claim_capture_session_id = ${fence.captureSessionId}::uuid
        AND claim_capture_sequence = ${fence.captureSequence}::bigint
        AND lane = 'memory' AND phase = 'generate'
      FOR UPDATE`) as unknown[]
    if (jobs.length === 0) return false
    const configs = await tx.execute(sql`
      UPDATE sim SET
        memory_flush_period = ${period},
        memory_window_start_ticks = ${reservation.windowEndTicks},
        memory_cursor_id = nullif(${reservation.inputEndDecisionId}::bigint, 0)
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
        AND coalesce(memory_flush_period, 0) = ${period - 1}
        AND memory_window_start_ticks IS NOT DISTINCT FROM ${reservation.windowStartTicks}
        AND coalesce(memory_cursor_id, 0) = ${reservation.inputStartDecisionId}
      RETURNING 1`) as unknown[]
    if (configs.length === 0) return false
    await tx.execute(sql`
      INSERT INTO memory
        (player_id, sim_id, written_by_job_id, kind, stage, body, period, abs_ticks)
      VALUES (${scope[0]}, ${scope[1]}, ${reservation.jobId}::uuid, 'period',
              ${memory.stage}, ${memory.body}, ${period}, ${reservation.windowEndTicks})
      ON CONFLICT DO NOTHING`)
    await tx.execute(completeJob(reservation))
    return true
  })
}

/**
 * Amend the soul and complete its exact reservation on the caller's transaction.
 *
 * This primitive is shared with the parked-turn transaction so a reflected aspiration cannot
 * become committed schedule state before its game dispatch is durable.
 *
 * The soul is a `memory` row like any other, so it is versioned, it is restored by the same rewind
 * invalidation that retires a discarded future, and the Sim config physically cannot hold one.
 */
export async function commitSoulWorkInTransaction(
  db: SqlExecutor,
  reservation: ScheduleReservation,
  soul: { stage: string; body: string },
): Promise<boolean> {
  if (reservation.lane !== 'soul' || reservation.phase !== 'generate'
      || reservation.period === null || soul.body === '') return false
  const fence = reservation.fence
  const scope = fence.scope
  const period = reservation.period
  await lockExecutionForUpdate(db, fence)
  const jobs = await db.execute(sql`
    SELECT job.phase, job.claim_token, job.claim_owner, job.claim_control_epoch,
      job.claim_expires_at,
      driven.soul_reflection_period AS committed_period,
      driven.soul_reflection_at_ticks AS committed_at_ticks,
      EXISTS (
        SELECT 1 FROM memory
        WHERE memory.written_by_job_id = job.job_id AND memory.kind = 'soul'
          AND memory.body = ${soul.body}
      ) AS soul_written
    FROM reflection_job AS job
    JOIN sim AS driven
      ON driven.player_id = job.player_id AND driven.sim_id = job.sim_id
    LEFT JOIN reflection_job AS stage ON stage.job_id = job.depends_on_job_id
    WHERE job.job_id = ${reservation.jobId}::uuid
      AND job.player_id = ${scope[0]} AND job.sim_id = ${scope[1]}
      AND job.lane = 'soul' AND job.phase IN ('generate', 'completed')
      AND driven.status = 'enabled' AND driven.control_epoch = ${fence.controlEpoch}
      AND (job.phase = 'completed'
        OR (job.claim_owner = ${fence.requestId}
          AND job.claim_control_epoch = ${fence.controlEpoch}
          AND job.claim_capture_session_id = ${fence.captureSessionId}::uuid
          AND job.claim_capture_sequence = ${fence.captureSequence}::bigint))
      AND job.window_start_ticks = ${reservation.windowStartTicks}
      AND job.window_end_ticks = ${reservation.windowEndTicks}
      AND job.input_start_ticks = ${reservation.inputStartTicks}
      AND job.input_start_decision_id = ${reservation.inputStartDecisionId}
      AND job.input_end_decision_id = ${reservation.inputEndDecisionId}
      AND job.period = ${period}
      AND job.from_stage IS NOT DISTINCT FROM ${reservation.fromStage}
      AND job.to_stage IS NOT DISTINCT FROM ${reservation.toStage}
      AND job.stage_started_ticks IS NOT DISTINCT FROM ${reservation.stageStartedTicks}
      AND job.transition_ticks IS NOT DISTINCT FROM ${reservation.transitionTicks}
      AND job.depends_on_job_id IS NOT DISTINCT FROM ${reservation.dependsOnJobId}::uuid
      AND job.attempt_count = ${reservation.attemptCount}
      AND (job.depends_on_job_id IS NULL
        OR (stage.player_id = job.player_id AND stage.sim_id = job.sim_id
          AND stage.lane = 'stage' AND stage.phase = 'completed'))
    FOR UPDATE OF job`) as {
      phase: string
      claim_token: string | null
      claim_owner: string | null
      claim_control_epoch: number | string | null
      claim_expires_at: Date | null
      committed_period: number | null
      committed_at_ticks: number | string
      soul_written: boolean
    }[]
  const job = jobs[0]
  if (job === undefined) return false
  if (job.phase === 'completed') {
    return job.claim_token === null && job.claim_owner === null
      && job.claim_control_epoch === null && job.claim_expires_at === null
      && job.soul_written
      && job.committed_period === period
      && Number(job.committed_at_ticks) === reservation.windowEndTicks
  }
  if (job.claim_token !== reservation.claimToken) return false
  const configs = await db.execute(sql`
    UPDATE sim SET soul_reflection_period = ${period},
      soul_reflection_at_ticks = ${reservation.windowEndTicks}
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
      AND coalesce(soul_reflection_period, 0) = ${period - 1}
      AND soul_reflection_at_ticks IS NOT DISTINCT FROM ${reservation.windowStartTicks}
    RETURNING 1`) as unknown[]
  if (configs.length === 0) return false
  await db.execute(sql`
    INSERT INTO memory (player_id, sim_id, written_by_job_id, kind, stage, body, abs_ticks)
    VALUES (${scope[0]}, ${scope[1]}, ${reservation.jobId}::uuid, 'soul',
            ${soul.stage}, ${soul.body}, ${reservation.windowEndTicks})`)
  await db.execute(completeJob(reservation))
  return true
}

/** Atomically amend the soul and make only this reflection's committed boundary visible. */
export async function commitSoulWork(
  db: Db,
  reservation: ScheduleReservation,
  soul: { stage: string; body: string },
): Promise<boolean> {
  return db.transaction((tx) => commitSoulWorkInTransaction(tx, reservation, soul))
}

/**
 * Move a stage job past the memory window it spawned, once that dependency commits.
 *
 * Returns `null` when the dependency closed a window that still ends before the transition: the
 * remainder is another memory job, and the next reservation pass spawns it.
 */
export async function advanceStageAfterMemory(
  db: Db,
  reservation: ScheduleReservation,
): Promise<ScheduleReservation | null> {
  if (reservation.lane !== 'stage' || reservation.phase !== 'await_memory'
      || reservation.dependsOnJobId === null) return null
  const fence = reservation.fence
  const scope = fence.scope
  return db.transaction(async (tx) => {
    await lockExecutionForUpdate(tx, fence)
    const jobs = await tx.execute(sql`
      SELECT 1 FROM reflection_job AS job
      JOIN reflection_job AS dependency ON dependency.job_id = job.depends_on_job_id
      WHERE job.job_id = ${reservation.jobId}::uuid
        AND job.claim_token = ${reservation.claimToken}::uuid
        AND job.claim_control_epoch = ${fence.controlEpoch}
        AND job.phase = 'await_memory' AND dependency.phase = 'completed'
      FOR UPDATE OF job`) as unknown[]
    if (jobs.length === 0) return null
    const configs = await tx.execute(sql`
      SELECT coalesce(memory_cursor_id, 0)::bigint AS memory_cursor_id FROM sim
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}`) as {
      memory_cursor_id: number | string
    }[]
    const config = configs[0]
    if (config === undefined) return null
    if (Number(config.memory_cursor_id) < reservation.inputEndDecisionId) return null
    const advanced = await tx.execute(sql`
      UPDATE reflection_job SET phase = 'stage_summary'
      WHERE job_id = ${reservation.jobId}::uuid AND claim_token = ${reservation.claimToken}::uuid
        AND claim_control_epoch = ${fence.controlEpoch}
      RETURNING ${scheduleColumns}`) as unknown as ScheduleJobRow[]
    return advanced[0] === undefined ? null : scheduleReservation(advanced[0])
  })
}

/** Atomically write an optional stage summary and commit the observed life-stage boundary. */
export async function commitStageWork(
  db: Db,
  reservation: ScheduleReservation,
  summary: { stage: string; body: string } | null,
): Promise<boolean> {
  if (reservation.lane !== 'stage' || reservation.phase !== 'stage_summary'
      || reservation.fromStage === null || reservation.toStage === null
      || reservation.transitionTicks === null) return false
  const fence = reservation.fence
  const scope = fence.scope
  return db.transaction(async (tx) => {
    await lockExecutionForUpdate(tx, fence)
    const jobs = await tx.execute(sql`
      SELECT 1 FROM reflection_job
      WHERE job_id = ${reservation.jobId}::uuid AND claim_token = ${reservation.claimToken}::uuid
        AND claim_control_epoch = ${fence.controlEpoch}
        AND phase = 'stage_summary'
      FOR UPDATE`) as unknown[]
    if (jobs.length === 0) return false
    const configs = await tx.execute(sql`
      UPDATE sim SET memory_stage = ${reservation.toStage},
        stage_start_ticks = ${reservation.transitionTicks},
        memory_window_start_ticks = ${reservation.transitionTicks},
        memory_cursor_id = nullif(
          greatest(coalesce(memory_cursor_id, 0), ${reservation.inputEndDecisionId}::bigint), 0)
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
        AND memory_stage = ${reservation.fromStage}
        AND stage_start_ticks IS NOT DISTINCT FROM ${reservation.stageStartedTicks}
      RETURNING 1`) as unknown[]
    if (configs.length === 0) return false
    if (summary !== null && summary.body !== '') {
      await tx.execute(sql`
        INSERT INTO memory (player_id, sim_id, written_by_job_id, kind, stage, body, abs_ticks)
        VALUES (${scope[0]}, ${scope[1]}, ${reservation.jobId}::uuid, 'stage',
                ${summary.stage}, ${summary.body}, ${reservation.transitionTicks})`)
    }
    await tx.execute(completeJob(reservation))
    return true
  })
}

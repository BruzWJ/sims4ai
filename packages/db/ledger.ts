/**
 * Synchronous operational state for ingress, dedupe, leases, model attempts, decisions, and
 * schedules. These correctness primitives never depend on droppable research telemetry.
 *
 * Claim and admission transitions must stay atomic: splitting one into a read and write lets
 * concurrent workers both observe "free" and both act.
 */
import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'

import type { Db } from './client'

export type Scope = readonly [playerId: string, simId: string]

/** One admitted execution of one Sim. Positive mutations must prove this epoch is still current. */
export interface ExecutionFence {
  scope: Scope
  controlEpoch: number
  captureSessionId: string
  captureSequence: string
  requestId: string
}

export interface CaptureIdentity {
  captureSessionId: string
  captureSequence: string
}

/** NUL is the only byte Postgres text cannot store; a pipe in a player_id would collide. */
export const scopeKey = (s: Scope): string => `${s[0]}\u001F${s[1]}`

export const nowSeconds = (): number => Date.now() / 1000

type ClaimResult = 'ok' | 'same_request' | 'duplicate' | 'revoked'

export class ExecutionRevokedError extends Error {
  constructor() {
    super('execution epoch is no longer current')
    this.name = 'ExecutionRevokedError'
  }
}

const currentExecution = (fence: ExecutionFence) => sql`
  SELECT 1
  FROM sim.config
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

type SqlExecutor = Pick<Db, 'execute'>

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
    const controls = await tx.execute(sql`
      SELECT config.status, config.control_epoch, config.admitted_request_id,
             incoming.ordinal::text AS incoming_ordinal,
             admitted.ordinal::text AS admitted_ordinal,
             config.admitted_capture_sequence::text AS admitted_sequence
      FROM sim.config AS config
      JOIN sim.capture_session AS incoming
        ON incoming.session_id = ${identity.captureSessionId}::uuid
        AND incoming.user_id = ${identity.userId}
        AND incoming.player_id = ${identity.playerId}
        AND incoming.active
      LEFT JOIN sim.capture_session AS admitted
        ON admitted.session_id = config.admitted_capture_session_id
      WHERE config.user_id = ${identity.userId}
        AND config.player_id = ${identity.playerId} AND config.sim_id = ${identity.simId}
      FOR UPDATE OF config`) as {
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
             control_epoch, claim_token, response_json, http_status, provider
      FROM sim.ingress_receipt
      WHERE user_id = ${identity.userId}
        AND player_id = ${identity.playerId} AND sim_id = ${identity.simId}
        AND request_id = ${identity.requestId}
      FOR UPDATE`) as {
      kind: string
      request_hash: string
      capture_session_id: string
      capture_sequence: string
      control_epoch: number | string
      claim_token: string | null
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
      if (row.claim_token === null) {
        const token = randomUUID()
        const reclaimed = await tx.execute(sql`
          UPDATE sim.ingress_receipt
          SET claim_token = ${token}::uuid
          WHERE user_id = ${identity.userId}
            AND player_id = ${identity.playerId} AND sim_id = ${identity.simId}
            AND request_id = ${identity.requestId} AND request_hash = ${identity.requestHash}
            AND kind = ${identity.kind}
            AND control_epoch = ${identity.controlEpoch}
            AND claim_token IS NULL AND response_json IS NULL
          RETURNING 1`)
        if (reclaimed.length !== 1) {
          throw new Error('released ingress claim could not be reacquired')
        }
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
      INSERT INTO sim.ingress_receipt
        (kind, user_id, player_id, sim_id, request_id, request_hash,
         capture_session_id, capture_sequence, control_epoch, claim_token)
      VALUES (${identity.kind}, ${identity.userId}, ${identity.playerId}, ${identity.simId},
              ${identity.requestId}, ${identity.requestHash},
              ${identity.captureSessionId}::uuid, ${identity.captureSequence}::bigint,
              ${identity.controlEpoch}, ${token}::uuid)
      ON CONFLICT DO NOTHING
      RETURNING 1`)
    if (inserted.length !== 1) return { kind: 'conflict' as const }

    await tx.execute(sql`
      UPDATE sim.config SET
        admitted_capture_session_id = ${identity.captureSessionId}::uuid,
        admitted_capture_sequence = ${identity.captureSequence}::bigint,
        admitted_request_id = ${identity.requestId}
      WHERE user_id = ${identity.userId}
        AND player_id = ${identity.playerId} AND sim_id = ${identity.simId}`)
    const scope: Scope = [identity.playerId, identity.simId]
    await tx.execute(sql`
      DELETE FROM sim.lease
      WHERE scope = ${scopeKey(scope)} AND request_id <> ${identity.requestId}`)
    await tx.execute(sql`
      UPDATE sim.scheduled_work SET
        claim_token = NULL, claim_owner = NULL, claim_control_epoch = NULL,
        claim_capture_session_id = NULL, claim_capture_sequence = NULL,
        claim_expires_at = NULL, updated_at = now()
      WHERE player_id = ${identity.playerId} AND sim_id = ${identity.simId}
        AND state = 'pending' AND claim_owner IS NOT NULL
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
      SELECT 1 FROM sim.config
      WHERE user_id = ${claim.userId}
        AND player_id = ${claim.playerId} AND sim_id = ${claim.simId}
        AND status = 'enabled' AND control_epoch = ${claim.controlEpoch}
        AND admitted_capture_session_id = ${claim.captureSessionId}::uuid
        AND admitted_capture_sequence = ${claim.captureSequence}::bigint
        AND admitted_request_id = ${claim.requestId}
      FOR SHARE
    ), updated AS (
      UPDATE sim.ingress_receipt SET
        response_json = ${response.responseText}, http_status = ${response.status},
        provider = ${response.provider}, claim_token = NULL
      WHERE kind = ${claim.kind} AND user_id = ${claim.userId}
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
    FROM sim.ingress_receipt AS receipt
    WHERE receipt.kind = ${claim.kind} AND receipt.user_id = ${claim.userId}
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
    UPDATE sim.ingress_receipt SET claim_token = NULL
    WHERE kind = ${claim.kind} AND user_id = ${claim.userId}
      AND player_id = ${claim.playerId} AND sim_id = ${claim.simId}
      AND request_id = ${claim.requestId} AND request_hash = ${claim.requestHash}
      AND capture_session_id = ${claim.captureSessionId}::uuid
      AND capture_sequence = ${claim.captureSequence}::bigint
      AND control_epoch = ${claim.controlEpoch}
      AND claim_token = ${claim.token}::uuid AND response_json IS NULL`)
}

/** Persist the latest generation-fenced runtime-health snapshot on the synchronous path. */
export async function recordModHealth(
  db: Db,
  fence: ExecutionFence,
  snapshot: Record<string, unknown>,
  healthy: boolean,
  absTicks: number | null,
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
      INSERT INTO sim.mod_health
      (scope, player_id, sim_id, event_id, zone_generation, healthy, snapshot, abs_ticks,
       updated_at)
      SELECT ${scopeKey(fence.scope)}, ${fence.scope[0]}, ${fence.scope[1]}, ${fence.requestId},
             ${zone}, ${healthy}, ${JSON.stringify(snapshot)}::jsonb, ${absTicks}, now()
      FROM current
      ON CONFLICT (scope) DO UPDATE SET
        event_id = EXCLUDED.event_id,
        zone_generation = EXCLUDED.zone_generation,
        healthy = EXCLUDED.healthy,
        snapshot = EXCLUDED.snapshot,
        abs_ticks = EXCLUDED.abs_ticks,
        updated_at = EXCLUDED.updated_at
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM written) AS writes FROM current`)
  return rows.length > 0
}

/**
 * Claim a (scope, dedupeKey) unless it was claimed within the TTL.
 *
 * `DO NOTHING` would be WRONG here: it never refreshes `claimed_at`, so an expired key would
 * keep colliding and the Sim would be deduped forever. `now` is computed by the caller, not by
 * the database, so a TTL of 0 still means "never dedupe".
 */
export async function claim(
  db: Db,
  dedupeKey: string,
  fence: ExecutionFence,
  ttlSeconds = 90,
): Promise<ClaimResult> {
  const now = nowSeconds()
  const rows = await db.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), claimed AS (
      INSERT INTO sim.dedupe (scope, dedupe_key, event_id, control_epoch, claimed_at)
      SELECT ${scopeKey(fence.scope)}, ${dedupeKey}, ${fence.requestId},
             ${fence.controlEpoch}, ${now}
      FROM current
      ON CONFLICT (scope, dedupe_key) DO UPDATE
        SET event_id = EXCLUDED.event_id,
            control_epoch = EXCLUDED.control_epoch,
            claimed_at = CASE
              WHEN sim.dedupe.control_epoch = EXCLUDED.control_epoch
                AND sim.dedupe.event_id = EXCLUDED.event_id
                THEN sim.dedupe.claimed_at
              ELSE EXCLUDED.claimed_at
            END
        WHERE sim.dedupe.event_id = EXCLUDED.event_id
           OR sim.dedupe.claimed_at <= EXCLUDED.claimed_at - ${ttlSeconds}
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
 * Single statement for the same reason as `claim`. This is also the guarantee a file-local
 * SQLite lease could never provide: it was invisible to a second process, so two servers would
 * each believe they held it.
 */
export async function acquireLease(
  db: Db, fence: ExecutionFence, ttlSeconds = 120,
): Promise<boolean> {
  const now = nowSeconds()
  const rows = await db.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), acquired AS (
      INSERT INTO sim.lease (scope, request_id, control_epoch, expires_at)
      SELECT ${scopeKey(fence.scope)}, ${fence.requestId},
             ${fence.controlEpoch}, ${now + ttlSeconds}
      FROM current
      ON CONFLICT (scope) DO UPDATE
        SET request_id = EXCLUDED.request_id,
            control_epoch = EXCLUDED.control_epoch,
            expires_at = EXCLUDED.expires_at
        WHERE sim.lease.expires_at <= ${now}
           OR sim.lease.request_id = EXCLUDED.request_id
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
    DELETE FROM sim.lease
    WHERE scope = ${scopeKey(fence.scope)} AND request_id = ${fence.requestId}
      AND control_epoch = ${fence.controlEpoch}`)
}

export async function renewLease(
  db: Db, fence: ExecutionFence, ttlSeconds = 120,
): Promise<boolean> {
  const now = nowSeconds()
  const rows = await db.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), renewed AS (
      UPDATE sim.lease SET expires_at = ${now + ttlSeconds}
      WHERE scope = ${scopeKey(fence.scope)} AND request_id = ${fence.requestId}
        AND control_epoch = ${fence.controlEpoch} AND expires_at > ${now}
        AND EXISTS (SELECT 1 FROM current)
      RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM renewed) AS renewed FROM current`) as { renewed: boolean }[]
  if (rows[0] === undefined) throw new ExecutionRevokedError()
  return rows[0].renewed
}

/* ─── decision log: counter, loop guard, novelty damping ───────────────────── */

export interface DecisionRecord {
  eventId?: string | null
  dispatchId?: string | null
  source?: string | null
  idempotencyKey?: string | null
  trigger?: string | null
  actionId?: string | null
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

export async function insertDecision(
  executor: SqlExecutor,
  fence: ExecutionFence,
  opts: DecisionRecord = {},
  ts = nowSeconds(),
): Promise<boolean> {
  const rows = await executor.execute(sql`
    WITH current AS MATERIALIZED (
      ${currentExecution(fence)}
      FOR SHARE
    ), inserted AS (
      INSERT INTO sim.decision_log
      (scope, event_id, dispatch_id, source, idempotency_key, trigger, action_id, action_label,
       description, used_llm, caused_by, abs_ticks, sim_day, sim_hour, ts)
      SELECT ${scopeKey(fence.scope)}, ${opts.eventId ?? null}, ${opts.dispatchId ?? null},
             ${opts.source ?? null}, ${opts.idempotencyKey ?? null}, ${opts.trigger ?? null},
             ${opts.actionId ?? null}, ${opts.actionLabel ?? null}, ${opts.description ?? null},
             ${opts.usedLlm ?? null}, ${opts.causedBy ?? null}, ${opts.absTicks ?? null},
             ${opts.simDay ?? null}, ${opts.simHour ?? null}, ${ts}
      FROM current
      ON CONFLICT (scope, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM inserted) AS writes FROM current`)
  return rows.length > 0
}

export async function noteDecision(
  db: Db,
  fence: ExecutionFence,
  opts: DecisionRecord = {},
  ingress?: IngressSettlement,
): Promise<void> {
  if (ingress === undefined) {
    if (!await insertDecision(db, fence, opts)) throw new ExecutionRevokedError()
    return
  }
  await db.transaction(async (tx) => {
    if (!await insertDecision(tx, fence, opts)) throw new ExecutionRevokedError()
    if (!await completeIngress(tx, ingress.claim, ingress.response)) {
      throw new Error('ingress receipt settlement was not acknowledged')
    }
  })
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
  db: Db, scope: Scope, actionId: string,
): Promise<number> {
  const rows = await db.execute(sql`
    SELECT action_id FROM sim.decision_log
    WHERE scope = ${scopeKey(scope)} AND action_id IS NOT NULL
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
    SELECT action_id FROM sim.decision_log
    WHERE scope = ${scopeKey(scope)} AND action_id IS NOT NULL
    ORDER BY id DESC LIMIT ${n}`) as { action_id: string }[]
  return rows.map((r) => r.action_id)
}

/* ─── rate accounting ──────────────────────────────────────────────────────── */

export interface ProviderAttemptIdentity {
  provider: string
  model: string
  providerConfigDigest: string
  runConfigDigest: string
  retryOrdinal: number
}

export type ProviderAttemptSettlement =
  | { outcome: 'ok' }
  | {
      outcome: 'error'
      error: string
    }

/**
 * Count one model call against the per-hour budget, BEFORE the response is known.
 *
 * Must be called for EVERY model call including the resume inside the tool loop — an
 * LLM-driven action costs two calls; ARCHITECTURE.md §6/§7 requires both attempts to count.
 */
export async function tryBeginLlmAttempt(
  db: Db,
  fence: ExecutionFence,
  limit: number,
  attempt: ProviderAttemptIdentity,
): Promise<string | null> {
  const key = scopeKey(fence.scope)
  const now = nowSeconds()
  return db.transaction(async (tx) => {
    // The control row is also the one per-Sim rate mutex. Its post-lock READ COMMITTED snapshot
    // both fences the epoch and makes concurrent attempts observe the preceding committed count.
    await lockExecutionForUpdate(tx, fence)
    const rows = await tx.execute(sql`
      INSERT INTO sim.llm_call (scope, ts)
      SELECT ${key}, ${now}
      WHERE (SELECT count(*) FROM sim.llm_call
             WHERE scope = ${key} AND ts >= ${now - 3600}) < ${Math.max(0, limit)}
      RETURNING id::text AS id`) as { id: string }[]
    const attemptId = rows[0]?.id
    if (attemptId === undefined) return null
    await tx.execute(sql`
      INSERT INTO sim.provider_attempt
        (scope, attempt_id, provider, requested_model, provider_config_digest,
         run_config_digest, outcome, error, ts, completed_at)
      VALUES
        (${key}, ${attemptId}::bigint, ${attempt.provider}, ${attempt.model},
         ${attempt.providerConfigDigest}, ${attempt.runConfigDigest},
         'pending', NULL, ${now}, NULL)
      ON CONFLICT (scope) DO UPDATE SET
        attempt_id = EXCLUDED.attempt_id,
        provider = EXCLUDED.provider,
        requested_model = EXCLUDED.requested_model,
        provider_config_digest = EXCLUDED.provider_config_digest,
        run_config_digest = EXCLUDED.run_config_digest,
        outcome = 'pending',
        error = NULL,
        ts = EXCLUDED.ts,
        completed_at = NULL`)
    return attemptId
  })
}

/** Settle the exact admitted attempt before its result can influence another generation. */
export async function finishLlmAttempt(
  db: Db,
  scope: Scope,
  attemptId: string,
  settlement: ProviderAttemptSettlement,
): Promise<boolean> {
  if (!/^[1-9]\d*$/.test(attemptId)) throw new TypeError('invalid provider attempt id')
  const detail = settlement.outcome === 'error' ? settlement.error.slice(0, 300) : null
  if (settlement.outcome === 'error' && detail === '') {
    throw new TypeError('provider error detail is required')
  }
  const now = nowSeconds()
  const rows = await db.execute(sql`
    UPDATE sim.provider_attempt SET
      outcome = ${settlement.outcome},
      error = ${detail},
      completed_at = ${now}
    WHERE scope = ${scopeKey(scope)} AND attempt_id = ${attemptId}::bigint
      AND outcome = 'pending'
    RETURNING 1`)
  if (rows.length > 0) return true
  const current = await db.execute(sql`
    SELECT attempt_id::text AS attempt_id, outcome
    FROM sim.provider_attempt
    WHERE scope = ${scopeKey(scope)}`) as { attempt_id: string; outcome: string }[]
  if (current[0]?.attempt_id === attemptId) return false
  const admitted = await db.execute(sql`
    SELECT 1 FROM sim.llm_call
    WHERE scope = ${scopeKey(scope)} AND id = ${attemptId}::bigint`)
  return admitted.length > 0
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

export type UnflushedLlmCosts = Readonly<Record<string, string>>

const DECISION_UID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Research-backed lifetime spend, exact-added to successful calls not yet flushed by this turn. */
export async function lifetimeSpend(
  db: Db,
  scope: Scope,
  unflushed: UnflushedLlmCosts,
): Promise<string> {
  const local = Object.entries(unflushed)
  for (const [decisionUid, cost] of local) {
    if (!DECISION_UID.test(decisionUid)) throw new TypeError('invalid decision uid')
    decimalParts(cost, 'spent')
  }
  const exclusion = local.length === 0
    ? sql``
    : sql`AND (call.decision_uid IS NULL OR call.decision_uid NOT IN (${
        sql.join(local.map(([decisionUid]) => sql`${decisionUid}::uuid`), sql`, `)
      }))`
  const rows = await db.execute(sql`
    SELECT coalesce(sum(call.cost_usd), 0)::text AS total
    FROM research.llm_call AS call
    JOIN research.sim AS seen ON seen.sim_uid = call.sim_uid
    WHERE seen.player_id = ${scope[0]} AND seen.sim_id = ${scope[1]}
      ${exclusion}`)
  const row = rows[0] as { total: string } | undefined
  return sumAccountingDecimals([row?.total ?? '0', ...local.map(([, cost]) => cost)])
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

function sumAccountingDecimals(values: readonly string[]): string {
  const parts = values.map((value) => decimalParts(value, 'spent'))
  const scale = Math.max(0, ...parts.map((value) => value.scale))
  const total = parts.reduce(
    (sum, value) => sum + value.units * BigInt(10) ** BigInt(scale - value.scale),
    BigInt(0),
  )
  const negative = total < BigInt(0)
  const digits = (negative ? -total : total).toString().padStart(scale + 1, '0')
  if (scale === 0) return `${negative ? '-' : ''}${digits}`
  const integer = digits.slice(0, -scale)
  const fraction = digits.slice(-scale).replace(/0+$/, '')
  return `${negative ? '-' : ''}${integer}${fraction === '' ? '' : `.${fraction}`}`
}

/** Sum and compare exact accounting decimals without floating-point rounding. */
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
  soul: string | null
}

const SIM_DAY_TICKS = 2_160_000

export type ScheduleLane = 'memory' | 'soul' | 'stage'
export type ScheduleKind = 'memory_period' | 'soul_reflection' | 'stage_transition'
export type SchedulePhase = 'generate' | 'await_memory' | 'final_period' | 'stage_summary'

export interface ScheduleReservation {
  workId: string
  claimToken: string
  fence: ExecutionFence
  lane: ScheduleLane
  kind: ScheduleKind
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
  finalPeriodStartTicks: number | null
  finalPeriodEndTicks: number | null
  finalPeriodStartDecisionId: number | null
  finalPeriodEndDecisionId: number | null
  dependsOnWorkId: string | null
  attemptCount: number
}

export interface SoulWorkCommit {
  reservation: ScheduleReservation
  soul: string
}

export interface ReservedSchedules {
  memory: ScheduleReservation | null
  soul: ScheduleReservation | null
  stage: ScheduleReservation | null
}

interface ScheduleWorkRow {
  work_id: string
  player_id: string
  sim_id: string
  claim_token: string | null
  claim_owner: string | null
  claim_control_epoch: number | string | null
  claim_capture_session_id: string | null
  claim_capture_sequence: string | null
  claim_expires_at: number | string | null
  lane: string
  kind: string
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
  final_period_start_ticks: number | string | null
  final_period_end_ticks: number | string | null
  final_period_start_decision_id: number | string | null
  final_period_end_decision_id: number | string | null
  depends_on_work_id: string | null
  attempt_count: number
}

function scheduleReservation(row: ScheduleWorkRow): ScheduleReservation {
  if (row.claim_token === null || row.claim_owner === null
      || row.claim_control_epoch === null || row.claim_capture_session_id === null
      || row.claim_capture_sequence === null) {
    throw new Error('scheduled work was returned without an execution claim')
  }
  return {
    workId: row.work_id,
    claimToken: row.claim_token,
    fence: {
      scope: [row.player_id, row.sim_id],
      controlEpoch: Number(row.claim_control_epoch),
      captureSessionId: row.claim_capture_session_id,
      captureSequence: row.claim_capture_sequence,
      requestId: row.claim_owner,
    },
    lane: row.lane as ScheduleLane,
    kind: row.kind as ScheduleKind,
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
    finalPeriodStartTicks:
      row.final_period_start_ticks === null ? null : Number(row.final_period_start_ticks),
    finalPeriodEndTicks:
      row.final_period_end_ticks === null ? null : Number(row.final_period_end_ticks),
    finalPeriodStartDecisionId: row.final_period_start_decision_id === null
      ? null
      : Number(row.final_period_start_decision_id),
    finalPeriodEndDecisionId: row.final_period_end_decision_id === null
      ? null
      : Number(row.final_period_end_decision_id),
    dependsOnWorkId: row.depends_on_work_id,
    attemptCount: Number(row.attempt_count),
  }
}

const scheduleColumns = sql.raw(`
  work_id, player_id, sim_id, claim_token, claim_owner, claim_control_epoch,
  claim_capture_session_id, claim_capture_sequence, claim_expires_at, lane, kind, phase,
  window_start_ticks, window_end_ticks, input_start_ticks,
  input_start_decision_id, input_end_decision_id, period, from_stage, to_stage,
  stage_started_ticks, transition_ticks, final_period_start_ticks,
  final_period_end_ticks, final_period_start_decision_id, final_period_end_decision_id,
  depends_on_work_id, attempt_count
`)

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
      FROM sim.config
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
    const cursorRows = await tx.execute(sql`
      SELECT coalesce(max(id), 0)::bigint AS cursor
      FROM sim.decision_log WHERE scope = ${scopeKey(scope)}`) as {
      cursor: number | string
    }[]
    const currentCursor = Number(cursorRows[0]?.cursor ?? 0)
    // A rewind retires every pending job plus completed work at or after the replacement boundary.
    // Away from a rewind, only pending work strictly beyond the observed clock is stale.
    await tx.execute(sql`
      UPDATE sim.scheduled_work SET
        state = 'canceled', claim_token = NULL, claim_owner = NULL,
        claim_control_epoch = NULL, claim_capture_session_id = NULL,
        claim_capture_sequence = NULL, claim_expires_at = NULL, updated_at = now()
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND state IN ('pending', 'completed')
        AND ((${rewound} AND state = 'pending')
          OR (${rewound} AND state = 'completed'
            AND greatest(window_end_ticks, coalesce(transition_ticks, window_end_ticks),
              coalesce(final_period_end_ticks, window_end_ticks)) >= ${nowTicks})
          OR (NOT ${rewound} AND state = 'pending'
            AND greatest(window_end_ticks, coalesce(transition_ticks, window_end_ticks),
              coalesce(final_period_end_ticks, window_end_ticks)) > ${nowTicks})
          OR (${rewound} AND ${observedStage}::integer IS NOT NULL
            AND ((kind = 'stage_transition' AND to_stage > ${observedStage})
              OR (kind = 'soul_reflection' AND depends_on_work_id IN (
                SELECT stage.work_id FROM sim.scheduled_work AS stage
                WHERE stage.player_id = ${scope[0]} AND stage.sim_id = ${scope[1]}
                  AND stage.kind = 'stage_transition' AND stage.to_stage > ${observedStage}
              )))))`)

    if (rewound) {
      await tx.execute(sql`
        UPDATE sim.memory SET valid = false, invalidated_at = now()
        WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND valid = true
          AND (abs_ticks >= ${nowTicks}
            OR (${observedStage}::integer IS NOT NULL AND kind = 'stage' AND
              CASE stage
                WHEN 'infant' THEN 0 WHEN 'toddler' THEN 1 WHEN 'child' THEN 2
                WHEN 'teen' THEN 3 WHEN 'youngadult' THEN 4 WHEN 'adult' THEN 5
                WHEN 'elder' THEN 6 ELSE -1
              END >= ${observedStage}))`)
    }

    const rows = await tx.execute(sql`
      UPDATE sim.config SET
        memory_flush_period = coalesce(memory_flush_period, 0),
        soul_reflection_period = coalesce(soul_reflection_period, 0),
        memory_window_start_ticks = CASE
          WHEN memory_window_start_ticks IS NULL
            OR schedule_observed_at_ticks IS NULL OR ${rewound}
            THEN ${nowTicks}
          ELSE memory_window_start_ticks
        END,
        memory_cursor_id = CASE
          WHEN schedule_observed_at_ticks IS NULL OR ${rewound} THEN ${currentCursor}
          ELSE memory_cursor_id
        END,
        soul_reflection_at_ticks = CASE
          WHEN soul_reflection_at_ticks IS NULL
            OR schedule_observed_at_ticks IS NULL OR ${rewound}
            THEN ${nowTicks}
          ELSE soul_reflection_at_ticks
        END,
        soul = CASE WHEN ${rewound} THEN (
          SELECT work.reflected_soul
          FROM sim.scheduled_work AS work
          WHERE work.player_id = ${scope[0]} AND work.sim_id = ${scope[1]}
            AND work.lane = 'soul' AND work.kind = 'soul_reflection'
            AND work.state = 'completed'
          ORDER BY work.period DESC, work.created_at DESC
          LIMIT 1
        ) ELSE soul END,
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
      RETURNING memory_flush_period, memory_window_start_ticks, memory_cursor_id,
                soul_reflection_period, soul_reflection_at_ticks, soul`) as {
      memory_flush_period: number
      memory_window_start_ticks: number
      memory_cursor_id: number | string
      soul_reflection_period: number
      soul_reflection_at_ticks: number
      soul: string | null
    }[]
    const row = rows[0]
    if (row === undefined) throw new ExecutionRevokedError()

    return {
      memoryPeriod: Number(row.memory_flush_period),
      memoryWindowStartTicks: Number(row.memory_window_start_ticks),
      memoryCursorId: Number(row.memory_cursor_id),
      soulPeriod: Number(row.soul_reflection_period),
      soulReflectionAtTicks: Number(row.soul_reflection_at_ticks),
      soul: row.soul,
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
 * Reservations never move `sim.config`. A released or expired claim reuses the same row, work id,
 * period, and exact tick window. The locked Sim config makes stage/memory coordination one
 * serial decision while still allowing the returned memory and soul calls to run concurrently.
 */
export async function reserveScheduledWork(
  db: Db,
  fence: ExecutionFence,
  nowTicks: number,
  options: ReserveScheduleOptions,
): Promise<ReservedSchedules> {
  const { scope } = fence
  const now = nowSeconds()
  const expiresAt = now + Math.max(1, options.claimTtlSeconds ?? 180)
  const memoryInterval = Math.max(1, options.memoryIntervalTicks)
  const soulInterval = Math.max(1, options.soulIntervalTicks)

  return db.transaction(async (tx) => {
    const configs = await tx.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks,
             soul_reflection_period, soul_reflection_at_ticks,
             memory_stage, stage_start_ticks, memory_cursor_id
      FROM sim.config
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
    const cursorRows = await tx.execute(sql`
      SELECT coalesce(max(id), 0)::bigint AS cursor
      FROM sim.decision_log WHERE scope = ${scopeKey(scope)}`) as {
      cursor: number | string
    }[]
    const inputEndDecisionId = Number(cursorRows[0]?.cursor ?? 0)

    if (config.memory_stage === null && options.observedStage !== null) {
      await tx.execute(sql`
        UPDATE sim.config SET memory_stage = ${options.observedStage}, stage_start_ticks = ${nowTicks}
        WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND memory_stage IS NULL`)
      config.memory_stage = options.observedStage
      config.stage_start_ticks = nowTicks
    }

    const loadPending = async (): Promise<ScheduleWorkRow[]> => {
      const rows = await tx.execute(sql`
        SELECT ${scheduleColumns} FROM sim.scheduled_work
        WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} AND state = 'pending'
        ORDER BY created_at
        FOR UPDATE`)
      return rows as unknown as ScheduleWorkRow[]
    }

    const claimRow = async (row: ScheduleWorkRow): Promise<ScheduleReservation | null> => {
      if (row.claim_token !== null
          && Number(row.claim_expires_at ?? 0) > now) return null
      const claimed = await tx.execute(sql`
        UPDATE sim.scheduled_work SET
          claim_token = gen_random_uuid(), claim_owner = ${fence.requestId},
          claim_control_epoch = ${fence.controlEpoch},
          claim_capture_session_id = ${fence.captureSessionId}::uuid,
          claim_capture_sequence = ${fence.captureSequence}::bigint,
          claim_expires_at = ${expiresAt},
          attempt_count = attempt_count + 1,
          last_attempt_at = ${now}, updated_at = now()
        WHERE work_id = ${row.work_id} AND state = 'pending'
          AND (claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= ${now})
        RETURNING ${scheduleColumns}`) as unknown as ScheduleWorkRow[]
      return claimed[0] === undefined ? null : scheduleReservation(claimed[0])
    }

    const insertClaimed = async (values: {
      lane: ScheduleLane
      kind: ScheduleKind
      phase: SchedulePhase
      windowStartTicks: number
      windowEndTicks: number
      inputStartTicks?: number
      inputStartDecisionId?: number
      inputEndDecisionId?: number
      period?: number | null
      fromStage?: number | null
      toStage?: number | null
      stageStartedTicks?: number | null
      transitionTicks?: number | null
      finalPeriodStartTicks?: number | null
      finalPeriodEndTicks?: number | null
      finalPeriodStartDecisionId?: number | null
      finalPeriodEndDecisionId?: number | null
      dependsOnWorkId?: string | null
    }): Promise<ScheduleReservation> => {
      const inserted = await tx.execute(sql`
        INSERT INTO sim.scheduled_work
          (player_id, sim_id, lane, kind, phase, state,
           window_start_ticks, window_end_ticks, input_start_ticks,
           input_start_decision_id, input_end_decision_id, period, from_stage, to_stage,
           stage_started_ticks, transition_ticks, final_period_start_ticks,
           final_period_end_ticks, final_period_start_decision_id,
           final_period_end_decision_id, depends_on_work_id,
           claim_token, claim_owner, claim_control_epoch,
           claim_capture_session_id, claim_capture_sequence, claim_expires_at,
           attempt_count, last_attempt_at)
        VALUES
          (${scope[0]}, ${scope[1]}, ${values.lane}, ${values.kind}, ${values.phase}, 'pending',
           ${values.windowStartTicks}, ${values.windowEndTicks},
           ${values.inputStartTicks ?? values.windowStartTicks},
           ${values.inputStartDecisionId ?? Number(config.memory_cursor_id)},
           ${values.inputEndDecisionId ?? inputEndDecisionId}, ${values.period ?? null},
           ${values.fromStage ?? null}, ${values.toStage ?? null},
           ${values.stageStartedTicks ?? null}, ${values.transitionTicks ?? null},
           ${values.finalPeriodStartTicks ?? null}, ${values.finalPeriodEndTicks ?? null},
           ${values.finalPeriodStartDecisionId ?? null},
           ${values.finalPeriodEndDecisionId ?? null},
           ${values.dependsOnWorkId ?? null}, gen_random_uuid(), ${fence.requestId},
           ${fence.controlEpoch}, ${fence.captureSessionId}::uuid,
           ${fence.captureSequence}::bigint, ${expiresAt}, 1, ${now})
        RETURNING ${scheduleColumns}`) as unknown as ScheduleWorkRow[]
      const row = inserted[0]
      if (row === undefined) throw new Error('failed to reserve scheduled work')
      return scheduleReservation(row)
    }

    let pending = await loadPending()
    let activeMemory = pending.find((row) => row.lane === 'memory')
    let activeStage = pending.find((row) => row.lane === 'stage')
    let stage: ScheduleReservation | null = null

    if (activeStage !== undefined && activeStage.phase === 'await_memory') {
      const dependencies = await tx.execute(sql`
        SELECT state FROM sim.scheduled_work WHERE work_id = ${activeStage.depends_on_work_id}`) as {
        state: string
      }[]
      if (dependencies[0]?.state === 'completed') {
        const committedStart = Number(config.memory_window_start_ticks)
        const committedCursor = Number(config.memory_cursor_id)
        const transition = Number(activeStage.transition_ticks)
        const transitionCursor = Number(activeStage.input_end_decision_id)
        const needsRemainder = committedCursor < transitionCursor
        const advanced = await tx.execute(sql`
          UPDATE sim.scheduled_work SET
            phase = ${needsRemainder ? 'final_period' : 'stage_summary'},
            period = ${needsRemainder ? Number(config.memory_flush_period) + 1 : null},
            final_period_start_ticks = ${needsRemainder ? committedStart : null},
            final_period_end_ticks = ${needsRemainder ? transition : null},
            final_period_start_decision_id = ${needsRemainder ? committedCursor : null},
            final_period_end_decision_id = ${needsRemainder ? transitionCursor : null},
            updated_at = now()
          WHERE work_id = ${activeStage.work_id} AND state = 'pending'
          RETURNING ${scheduleColumns}`) as unknown as ScheduleWorkRow[]
        activeStage = advanced[0]
      }
    }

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
      const dependency = needsFinalPeriod ? activeMemory : undefined
      stage = await insertClaimed({
        lane: 'stage',
        kind: 'stage_transition',
        phase: dependency !== undefined
          ? 'await_memory'
          : needsFinalPeriod ? 'final_period' : 'stage_summary',
        windowStartTicks: stageStarted,
        windowEndTicks: nowTicks,
        inputStartTicks: Number(config.memory_window_start_ticks),
        period: needsFinalPeriod && dependency === undefined
          ? Number(config.memory_flush_period) + 1
          : null,
        fromStage: Number(config.memory_stage),
        toStage: options.observedStage,
        stageStartedTicks: stageStarted,
        transitionTicks: nowTicks,
        finalPeriodStartTicks: needsFinalPeriod && dependency === undefined
          ? Number(config.memory_window_start_ticks)
          : null,
        finalPeriodEndTicks: needsFinalPeriod && dependency === undefined ? nowTicks : null,
        finalPeriodStartDecisionId: needsFinalPeriod && dependency === undefined
          ? Number(config.memory_cursor_id)
          : null,
        finalPeriodEndDecisionId: needsFinalPeriod && dependency === undefined
          ? inputEndDecisionId
          : null,
        dependsOnWorkId: dependency?.work_id ?? null,
      })
      pending = await loadPending()
      activeMemory = pending.find((row) => row.lane === 'memory')
      activeStage = pending.find((row) => row.lane === 'stage')
    }

    let memory: ScheduleReservation | null = null
    if (activeMemory !== undefined) {
      // A stage waiting on this exact memory window must own both claims in the same attempt.
      if (activeStage === undefined || (stage !== null && stage.phase === 'await_memory')) {
        memory = await claimRow(activeMemory)
      }
    } else if (activeStage === undefined
      && Number(config.memory_window_start_ticks) + memoryInterval <= nowTicks) {
      memory = await insertClaimed({
        lane: 'memory',
        kind: 'memory_period',
        phase: 'generate',
        windowStartTicks: Number(config.memory_window_start_ticks),
        windowEndTicks: nowTicks,
        inputStartTicks: Number(config.memory_window_start_ticks),
        period: Number(config.memory_flush_period) + 1,
      })
    }

    pending = await loadPending()
    const activeSoul = pending.find((row) => row.lane === 'soul')
    const stages = await tx.execute(sql`
        SELECT stage.work_id
        FROM sim.scheduled_work AS stage
        WHERE ${options.observedStage}::integer = ${options.aspirationStage}
          AND stage.player_id = ${scope[0]} AND stage.sim_id = ${scope[1]}
          AND stage.kind = 'stage_transition' AND stage.state = 'completed'
          AND stage.to_stage = ${options.aspirationStage}
          AND NOT EXISTS (
            SELECT 1 FROM sim.scheduled_work AS soul
            WHERE soul.depends_on_work_id = stage.work_id
              AND soul.kind = 'soul_reflection' AND soul.state IN ('pending', 'completed')
          )
        ORDER BY stage.created_at DESC
        LIMIT 1
        FOR UPDATE OF stage`) as { work_id: string }[]
    const aspirationStageWorkId = stages[0]?.work_id ?? null
    let soul: ScheduleReservation | null = null
    if (activeSoul !== undefined) {
      soul = await claimRow(activeSoul)
    } else if (aspirationStageWorkId !== null
      || Number(config.soul_reflection_at_ticks) + soulInterval <= nowTicks) {
      soul = await insertClaimed({
        lane: 'soul',
        kind: 'soul_reflection',
        phase: 'generate',
        windowStartTicks: Number(config.soul_reflection_at_ticks),
        windowEndTicks: nowTicks,
        inputStartTicks: Number(config.memory_window_start_ticks),
        period: Number(config.soul_reflection_period) + 1,
        dependsOnWorkId: aspirationStageWorkId,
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
    UPDATE sim.scheduled_work SET
      claim_token = NULL, claim_owner = NULL, claim_control_epoch = NULL,
      claim_capture_session_id = NULL, claim_capture_sequence = NULL,
      claim_expires_at = NULL, updated_at = now()
    WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
      AND claim_owner = ${fence.requestId} AND claim_control_epoch = ${fence.controlEpoch}
      AND claim_capture_session_id = ${fence.captureSessionId}::uuid
      AND claim_capture_sequence = ${fence.captureSequence}::bigint
      AND state = 'pending'`)
}

/** Atomically write a period memory and make its boundary visible. */
export async function commitMemoryWork(
  db: Db,
  reservation: ScheduleReservation,
  memory: { stage: string; body: string },
): Promise<boolean> {
  if (reservation.kind !== 'memory_period' || reservation.period === null || memory.body === '') {
    return false
  }
  const fence = reservation.fence
  const scope = fence.scope
  const period = reservation.period
  return db.transaction(async (tx) => {
    await lockExecutionForUpdate(tx, fence)
    const jobs = await tx.execute(sql`
      SELECT phase FROM sim.scheduled_work
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND claim_control_epoch = ${fence.controlEpoch}
        AND claim_capture_session_id = ${fence.captureSessionId}::uuid
        AND claim_capture_sequence = ${fence.captureSequence}::bigint
        AND state = 'pending' AND kind = 'memory_period'
      FOR UPDATE`) as { phase: string }[]
    if (jobs[0]?.phase !== 'generate') return false
    const configs = await tx.execute(sql`
      UPDATE sim.config SET
        memory_flush_period = ${period},
        memory_window_start_ticks = ${reservation.windowEndTicks},
        memory_cursor_id = ${reservation.inputEndDecisionId}
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
        AND coalesce(memory_flush_period, 0) = ${period - 1}
        AND memory_window_start_ticks IS NOT DISTINCT FROM ${reservation.windowStartTicks}
        AND memory_cursor_id = ${reservation.inputStartDecisionId}
      RETURNING 1`) as unknown[]
    if (configs.length === 0) return false
    await tx.execute(sql`
      INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
      VALUES (${scope[0]}, ${scope[1]}, 'period', ${memory.stage}, ${memory.body},
              ${period}, ${reservation.windowEndTicks})
      ON CONFLICT DO NOTHING`)
    await tx.execute(sql`
      UPDATE sim.scheduled_work SET state = 'completed', claim_token = NULL,
        claim_owner = NULL, claim_control_epoch = NULL, claim_capture_session_id = NULL,
        claim_capture_sequence = NULL, claim_expires_at = NULL, updated_at = now()
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND claim_control_epoch = ${fence.controlEpoch}`)
    return true
  })
}

/**
 * Amend the soul and complete its exact reservation on the caller's transaction.
 *
 * This primitive is shared with the pending-turn transaction so a reflected aspiration cannot
 * become committed schedule state before its game dispatch is durable.
 */
export async function commitSoulWorkInTransaction(
  db: SqlExecutor,
  reservation: ScheduleReservation,
  soul: string,
): Promise<boolean> {
  if (reservation.lane !== 'soul' || reservation.kind !== 'soul_reflection'
      || reservation.phase !== 'generate' || reservation.period === null || soul === '') return false
  const fence = reservation.fence
  const scope = fence.scope
  const period = reservation.period
  await lockExecutionForUpdate(db, fence)
  const jobs = await db.execute(sql`
    SELECT soul.state, soul.claim_token, soul.claim_owner, soul.claim_control_epoch,
      soul.claim_expires_at,
      soul.reflected_soul, config.soul AS config_soul,
      config.soul_reflection_period AS config_period,
      config.soul_reflection_at_ticks AS config_at_ticks
    FROM sim.scheduled_work AS soul
    JOIN sim.config AS config
      ON config.player_id = soul.player_id AND config.sim_id = soul.sim_id
    LEFT JOIN sim.scheduled_work AS stage ON stage.work_id = soul.depends_on_work_id
    WHERE soul.work_id = ${reservation.workId}
      AND soul.player_id = ${scope[0]} AND soul.sim_id = ${scope[1]}
      AND soul.lane = 'soul' AND soul.kind = 'soul_reflection' AND soul.phase = 'generate'
      AND config.status = 'enabled' AND config.control_epoch = ${fence.controlEpoch}
      AND (soul.state = 'completed'
        OR (soul.claim_owner = ${fence.requestId}
          AND soul.claim_control_epoch = ${fence.controlEpoch}
          AND soul.claim_capture_session_id = ${fence.captureSessionId}::uuid
          AND soul.claim_capture_sequence = ${fence.captureSequence}::bigint))
      AND soul.window_start_ticks = ${reservation.windowStartTicks}
      AND soul.window_end_ticks = ${reservation.windowEndTicks}
      AND soul.input_start_ticks = ${reservation.inputStartTicks}
      AND soul.input_start_decision_id = ${reservation.inputStartDecisionId}
      AND soul.input_end_decision_id = ${reservation.inputEndDecisionId}
      AND soul.period = ${period}
      AND soul.from_stage IS NOT DISTINCT FROM ${reservation.fromStage}
      AND soul.to_stage IS NOT DISTINCT FROM ${reservation.toStage}
      AND soul.stage_started_ticks IS NOT DISTINCT FROM ${reservation.stageStartedTicks}
      AND soul.transition_ticks IS NOT DISTINCT FROM ${reservation.transitionTicks}
      AND soul.final_period_start_ticks IS NOT DISTINCT FROM ${reservation.finalPeriodStartTicks}
      AND soul.final_period_end_ticks IS NOT DISTINCT FROM ${reservation.finalPeriodEndTicks}
      AND soul.final_period_start_decision_id IS NOT DISTINCT FROM ${reservation.finalPeriodStartDecisionId}
      AND soul.final_period_end_decision_id IS NOT DISTINCT FROM ${reservation.finalPeriodEndDecisionId}
      AND soul.depends_on_work_id IS NOT DISTINCT FROM ${reservation.dependsOnWorkId}::uuid
      AND soul.attempt_count = ${reservation.attemptCount}
      AND (soul.depends_on_work_id IS NULL OR (stage.player_id = soul.player_id
        AND stage.sim_id = soul.sim_id AND stage.kind = 'stage_transition' AND stage.state = 'completed'))
    FOR UPDATE OF soul`) as {
      state: string
      claim_token: string | null
      claim_owner: string | null
      claim_control_epoch: number | string | null
      claim_expires_at: number | null
      reflected_soul: string | null
      config_soul: string | null
      config_period: number | null
      config_at_ticks: number | string
    }[]
  const job = jobs[0]
  if (job === undefined) return false
  if (job.state === 'completed') {
    return job.claim_token === null && job.claim_owner === null
      && job.claim_control_epoch === null && job.claim_expires_at === null
      && job.reflected_soul === soul && job.config_soul === soul
      && job.config_period === period && Number(job.config_at_ticks) === reservation.windowEndTicks
  }
  if (job.state !== 'pending' || job.claim_token !== reservation.claimToken) return false
  const configs = await db.execute(sql`
    UPDATE sim.config SET soul = ${soul}, soul_reflection_period = ${period},
      soul_reflection_at_ticks = ${reservation.windowEndTicks}, updated_at = now()
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
      AND coalesce(soul_reflection_period, 0) = ${period - 1}
      AND soul_reflection_at_ticks IS NOT DISTINCT FROM ${reservation.windowStartTicks}
    RETURNING 1`) as unknown[]
  if (configs.length === 0) return false
  await db.execute(sql`
    UPDATE sim.scheduled_work SET state = 'completed', reflected_soul = ${soul}, claim_token = NULL,
      claim_owner = NULL, claim_control_epoch = NULL, claim_capture_session_id = NULL,
      claim_capture_sequence = NULL, claim_expires_at = NULL, updated_at = now()
    WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
      AND claim_control_epoch = ${fence.controlEpoch}`)
  return true
}

/** Atomically amend the soul and make only this reflection's committed boundary visible. */
export async function commitSoulWork(
  db: Db,
  reservation: ScheduleReservation,
  soul: string,
): Promise<boolean> {
  return db.transaction((tx) => commitSoulWorkInTransaction(tx, reservation, soul))
}

/** Commit the final period of a stage, leaving the same durable job retryable at stage_summary. */
export async function commitStageFinalPeriod(
  db: Db,
  reservation: ScheduleReservation,
  memory: { stage: string; body: string },
): Promise<ScheduleReservation | null> {
  const start = reservation.finalPeriodStartTicks
  const end = reservation.finalPeriodEndTicks
  const startDecisionId = reservation.finalPeriodStartDecisionId
  const endDecisionId = reservation.finalPeriodEndDecisionId
  if (reservation.kind !== 'stage_transition' || reservation.phase !== 'final_period'
      || reservation.period === null || start === null || end === null
      || startDecisionId === null || endDecisionId === null || memory.body === '') {
    return null
  }
  const fence = reservation.fence
  const scope = fence.scope
  const period = reservation.period
  return db.transaction(async (tx) => {
    await lockExecutionForUpdate(tx, fence)
    const jobs = await tx.execute(sql`
      SELECT ${scheduleColumns} FROM sim.scheduled_work
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND claim_control_epoch = ${fence.controlEpoch}
        AND state = 'pending' AND phase = 'final_period'
      FOR UPDATE`) as unknown as ScheduleWorkRow[]
    if (jobs[0] === undefined) return null
    const configs = await tx.execute(sql`
      UPDATE sim.config SET memory_flush_period = ${period},
        memory_window_start_ticks = ${end}, memory_cursor_id = ${endDecisionId}
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
        AND coalesce(memory_flush_period, 0) = ${period - 1}
        AND memory_window_start_ticks IS NOT DISTINCT FROM ${start}
        AND memory_cursor_id = ${startDecisionId}
      RETURNING 1`) as unknown[]
    if (configs.length === 0) return null
    await tx.execute(sql`
      INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
      VALUES (${scope[0]}, ${scope[1]}, 'period', ${memory.stage}, ${memory.body},
              ${period}, ${end})
      ON CONFLICT DO NOTHING`)
    const advanced = await tx.execute(sql`
      UPDATE sim.scheduled_work SET phase = 'stage_summary', updated_at = now()
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND claim_control_epoch = ${fence.controlEpoch}
      RETURNING ${scheduleColumns}`) as unknown as ScheduleWorkRow[]
    return advanced[0] === undefined ? null : scheduleReservation(advanced[0])
  })
}

/** Move a stage job past a separately reserved memory window after that dependency commits. */
export async function advanceStageAfterMemory(
  db: Db,
  reservation: ScheduleReservation,
): Promise<ScheduleReservation | null> {
  if (reservation.kind !== 'stage_transition' || reservation.phase !== 'await_memory'
      || reservation.dependsOnWorkId === null || reservation.transitionTicks === null) return null
  const fence = reservation.fence
  const scope = fence.scope
  const transitionTicks = reservation.transitionTicks
  return db.transaction(async (tx) => {
    await lockExecutionForUpdate(tx, fence)
    const jobs = await tx.execute(sql`
      SELECT 1 FROM sim.scheduled_work s
      JOIN sim.scheduled_work d ON d.work_id = s.depends_on_work_id
      WHERE s.work_id = ${reservation.workId} AND s.claim_token = ${reservation.claimToken}
        AND s.claim_control_epoch = ${fence.controlEpoch}
        AND s.state = 'pending' AND s.phase = 'await_memory' AND d.state = 'completed'
      FOR UPDATE OF s`) as unknown[]
    if (jobs.length === 0) return null
    const configs = await tx.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks, memory_cursor_id FROM sim.config
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}`) as {
      memory_flush_period: number
      memory_window_start_ticks: number | string
      memory_cursor_id: number | string
    }[]
    const config = configs[0]
    if (config === undefined) return null
    const start = Number(config.memory_window_start_ticks)
    const startDecisionId = Number(config.memory_cursor_id)
    const needsFinal = startDecisionId < reservation.inputEndDecisionId
    const advanced = await tx.execute(sql`
      UPDATE sim.scheduled_work SET
        phase = ${needsFinal ? 'final_period' : 'stage_summary'},
        period = ${needsFinal ? Number(config.memory_flush_period) + 1 : null},
        final_period_start_ticks = ${needsFinal ? start : null},
        final_period_end_ticks = ${needsFinal ? transitionTicks : null},
        final_period_start_decision_id = ${needsFinal ? startDecisionId : null},
        final_period_end_decision_id = ${needsFinal ? reservation.inputEndDecisionId : null},
        updated_at = now()
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND claim_control_epoch = ${fence.controlEpoch}
      RETURNING ${scheduleColumns}`) as unknown as ScheduleWorkRow[]
    return advanced[0] === undefined ? null : scheduleReservation(advanced[0])
  })
}

/** Atomically write an optional stage summary and commit the observed life-stage boundary. */
export async function commitStageWork(
  db: Db,
  reservation: ScheduleReservation,
  summary: { stage: string; body: string } | null,
): Promise<boolean> {
  if (reservation.kind !== 'stage_transition' || reservation.phase !== 'stage_summary'
      || reservation.fromStage === null || reservation.toStage === null
      || reservation.transitionTicks === null) return false
  const fence = reservation.fence
  const scope = fence.scope
  return db.transaction(async (tx) => {
    await lockExecutionForUpdate(tx, fence)
    const jobs = await tx.execute(sql`
      SELECT 1 FROM sim.scheduled_work
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND claim_control_epoch = ${fence.controlEpoch}
        AND state = 'pending' AND phase = 'stage_summary'
      FOR UPDATE`) as unknown[]
    if (jobs.length === 0) return false
    const configs = await tx.execute(sql`
      UPDATE sim.config SET memory_stage = ${reservation.toStage},
        stage_start_ticks = ${reservation.transitionTicks},
        memory_window_start_ticks = ${reservation.transitionTicks},
        memory_cursor_id = greatest(memory_cursor_id, ${reservation.inputEndDecisionId})
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${fence.controlEpoch}
        AND memory_stage = ${reservation.fromStage}
        AND stage_start_ticks IS NOT DISTINCT FROM ${reservation.stageStartedTicks}
      RETURNING 1`) as unknown[]
    if (configs.length === 0) return false
    if (summary !== null && summary.body !== '') {
      await tx.execute(sql`
        INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, abs_ticks)
        VALUES (${scope[0]}, ${scope[1]}, 'stage', ${summary.stage}, ${summary.body},
                ${reservation.transitionTicks})`)
    }
    await tx.execute(sql`
      UPDATE sim.scheduled_work SET state = 'completed', claim_token = NULL,
        claim_owner = NULL, claim_control_epoch = NULL, claim_capture_session_id = NULL,
        claim_capture_sequence = NULL, claim_expires_at = NULL, updated_at = now()
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND claim_control_epoch = ${fence.controlEpoch}`)
    return true
  })
}

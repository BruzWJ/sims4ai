/**
 * The decision ledger: dedupe, lease, and the per-hour call counter.
 *
 * These are **correctness primitives**, not telemetry. Read docs/ARCHITECTURE.md §5/§7 before
 * changing anything here.
 *
 * The one rule that matters: `claim` and `acquireLease` are SINGLE statements. In the original
 * Python they were a SELECT followed by an INSERT, which was safe only by accident — the code
 * was synchronous, so nothing could interleave between the two. Every statement here is an
 * `await`, a genuine yield point, so two events sharing a dedupe key would both observe "free"
 * and both act. Do not express these through the query builder if it splits them.
 */
import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'

import type { Db } from './client'

export type Scope = readonly [playerId: string, simId: string]

/** NUL is the only byte Postgres text cannot store; a pipe in a player_id would collide. */
export const scopeKey = (s: Scope): string => `${s[0]}\u001F${s[1]}`

export const nowSeconds = (): number => Date.now() / 1000

export type ClaimResult = 'ok' | 'same_request' | 'duplicate'

export interface IngressClaim {
  kind: 'event' | 'chat'
  userId: string
  playerId: string
  simId: string
  requestId: string
  requestHash: string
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
  | { kind: 'busy' | 'conflict' }

export type SqlExecutor = Pick<Db, 'execute'>
const INGRESS_RECEIPT_RETENTION_SECONDS = 900

/** Claim one immutable ingress body, or replay its exact committed response. */
export async function claimIngress(
  db: Db,
  identity: IngressRequestIdentity,
  claimTtlSeconds = 30,
): Promise<IngressClaimResult> {
  const key = `ingress:${identity.kind}:${identity.userId}:${identity.playerId}:${identity.simId}:${identity.requestId}`
  const now = nowSeconds()
  const result: IngressClaimResult = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`)
    const rows = await tx.execute(sql`
      SELECT request_hash, claim_token, claimed_at,
             response_json, http_status, provider
      FROM sim.ingress_receipt
      WHERE kind = ${identity.kind} AND user_id = ${identity.userId}
        AND player_id = ${identity.playerId} AND sim_id = ${identity.simId}
        AND request_id = ${identity.requestId}
      FOR UPDATE`) as {
      request_hash: string
      claim_token: string | null
      claimed_at: number | string
      response_json: string | null
      http_status: number | null
      provider: string | null
    }[]
    const row = rows[0]
    if (row !== undefined) {
      if (row.request_hash !== identity.requestHash) return { kind: 'conflict' as const }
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
      if (Number(row.claimed_at) > now - claimTtlSeconds) return { kind: 'busy' as const }
      const token = randomUUID()
      await tx.execute(sql`
        UPDATE sim.ingress_receipt
        SET claim_token = ${token}::uuid, claimed_at = ${now}
        WHERE kind = ${identity.kind} AND user_id = ${identity.userId}
          AND player_id = ${identity.playerId} AND sim_id = ${identity.simId}
          AND request_id = ${identity.requestId}`)
      return {
        kind: 'claimed' as const,
        claim: { ...identity, token },
      }
    }
    const token = randomUUID()
    await tx.execute(sql`
      INSERT INTO sim.ingress_receipt
        (kind, user_id, player_id, sim_id, request_id, request_hash,
         claim_token, claimed_at)
      VALUES (${identity.kind}, ${identity.userId}, ${identity.playerId}, ${identity.simId},
              ${identity.requestId}, ${identity.requestHash}, ${token}::uuid, ${now})`)
    return { kind: 'claimed' as const, claim: { ...identity, token } }
  })
  try {
    await db.execute(sql`
      DELETE FROM sim.ingress_receipt
      WHERE completed_at IS NOT NULL
        AND completed_at < ${now - INGRESS_RECEIPT_RETENTION_SECONDS}`)
  } catch (error) {
    console.warn('[ledger] failed to collect expired ingress receipts', error)
  }
  return result
}

/** Complete a claimed receipt. Existing byte-identical completion is an idempotent success. */
export async function completeIngress(
  db: SqlExecutor,
  claim: IngressClaim,
  response: IngressResponse,
): Promise<boolean> {
  const now = nowSeconds()
  const rows = await db.execute(sql`
    UPDATE sim.ingress_receipt SET
      response_json = ${response.responseText}, http_status = ${response.status},
      provider = ${response.provider}, completed_at = ${now}, claim_token = NULL
    WHERE kind = ${claim.kind} AND user_id = ${claim.userId}
      AND player_id = ${claim.playerId} AND sim_id = ${claim.simId}
      AND request_id = ${claim.requestId} AND request_hash = ${claim.requestHash}
      AND claim_token = ${claim.token}::uuid AND response_json IS NULL
    RETURNING 1`)
  if (rows.length > 0) return true
  const existing = await db.execute(sql`
    SELECT response_json, http_status, provider
    FROM sim.ingress_receipt
    WHERE kind = ${claim.kind} AND user_id = ${claim.userId}
      AND player_id = ${claim.playerId} AND sim_id = ${claim.simId}
      AND request_id = ${claim.requestId} AND request_hash = ${claim.requestHash}
    LIMIT 1`) as { response_json: string | null; http_status: number | null; provider: string | null }[]
  const row = existing[0]
  return row?.response_json === response.responseText
    && row.http_status === response.status
    && row.provider === response.provider
}

export async function releaseIngressClaim(db: SqlExecutor, claim: IngressClaim): Promise<void> {
  await db.execute(sql`
    UPDATE sim.ingress_receipt SET claim_token = NULL, claimed_at = 0
    WHERE kind = ${claim.kind} AND user_id = ${claim.userId}
      AND player_id = ${claim.playerId} AND sim_id = ${claim.simId}
      AND request_id = ${claim.requestId} AND request_hash = ${claim.requestHash}
      AND claim_token = ${claim.token}::uuid AND response_json IS NULL`)
}

/** Persist the latest generation-fenced runtime-health snapshot on the synchronous path. */
export async function recordModHealth(
  db: Db,
  scope: Scope,
  eventId: string,
  snapshot: Record<string, unknown>,
  healthy: boolean,
  absTicks: number | null,
  capturedAt: number,
): Promise<void> {
  const zone = snapshot['zone_generation']
  if (typeof zone !== 'number' || !Number.isInteger(zone) || zone < 0) {
    throw new Error('mod health has no current integer zone_generation')
  }
  await db.execute(sql`
    INSERT INTO sim.mod_health
      (scope, player_id, sim_id, event_id, zone_generation, healthy, snapshot, abs_ticks,
       captured_at, updated_at)
    VALUES (${scopeKey(scope)}, ${scope[0]}, ${scope[1]}, ${eventId}, ${zone}, ${healthy},
            ${JSON.stringify(snapshot)}::jsonb, ${absTicks}, ${capturedAt}, now())
    ON CONFLICT (scope) DO UPDATE SET
      event_id = EXCLUDED.event_id,
      zone_generation = EXCLUDED.zone_generation,
      healthy = EXCLUDED.healthy,
      snapshot = EXCLUDED.snapshot,
      abs_ticks = EXCLUDED.abs_ticks,
      captured_at = EXCLUDED.captured_at,
      updated_at = EXCLUDED.updated_at
    WHERE sim.mod_health.captured_at < EXCLUDED.captured_at`)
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
  scope: Scope,
  eventId: string,
  ttlSeconds = 90,
): Promise<ClaimResult> {
  const now = nowSeconds()
  const rows = await db.execute(sql`
    INSERT INTO sim.dedupe (scope, dedupe_key, event_id, claimed_at)
    VALUES (${scopeKey(scope)}, ${dedupeKey}, ${eventId}, ${now})
    ON CONFLICT (scope, dedupe_key) DO UPDATE
      SET event_id = EXCLUDED.event_id,
          claimed_at = CASE
            WHEN sim.dedupe.event_id = EXCLUDED.event_id THEN sim.dedupe.claimed_at
            ELSE EXCLUDED.claimed_at
          END
      WHERE sim.dedupe.event_id = EXCLUDED.event_id
         OR sim.dedupe.claimed_at <= EXCLUDED.claimed_at - ${ttlSeconds}
    RETURNING old.event_id AS previous_event_id`)
  if (rows.length === 0) return 'duplicate'
  const previousEventId = (rows[0] as { previous_event_id: string | null }).previous_event_id
  return previousEventId === eventId ? 'same_request' : 'ok'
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

export async function releaseLease(db: Db, scope: Scope, requestId: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM sim.lease WHERE scope = ${scopeKey(scope)} AND request_id = ${requestId}`)
}

export async function renewLease(
  db: Db, scope: Scope, requestId: string, ttlSeconds = 120,
): Promise<boolean> {
  const now = nowSeconds()
  const rows = await db.execute(sql`
    UPDATE sim.lease SET expires_at = ${nowSeconds() + ttlSeconds}
    WHERE scope = ${scopeKey(scope)} AND request_id = ${requestId} AND expires_at > ${now}
    RETURNING 1`)
  return rows.length > 0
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
  dispatchId?: string | null
  source?: string | null
  idempotencyKey?: string | null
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
  db: Db,
  scope: Scope,
  opts: DecisionRecord = {},
  ingress?: IngressSettlement,
): Promise<void> {
  const write = async (executor: SqlExecutor): Promise<void> => {
    await executor.execute(sql`
      INSERT INTO sim.decision_log
        (scope, event_id, dispatch_id, source, idempotency_key, trigger, action_hash, action_label,
         description, used_llm, caused_by, abs_ticks, sim_day, sim_hour, ts)
      VALUES (${scopeKey(scope)}, ${opts.eventId ?? null}, ${opts.dispatchId ?? null},
              ${opts.source ?? null}, ${opts.idempotencyKey ?? null}, ${opts.trigger ?? null},
              ${opts.actionHash ?? null}, ${opts.actionLabel ?? null}, ${opts.description ?? null},
              ${opts.usedLlm ?? null}, ${opts.causedBy ?? null}, ${opts.absTicks ?? null},
              ${opts.simDay ?? null}, ${opts.simHour ?? null}, ${nowSeconds()})
      ON CONFLICT (scope, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`)
  }
  if (ingress === undefined) {
    await write(db)
    return
  }
  await db.transaction(async (tx) => {
    await write(tx)
    if (!await completeIngress(tx, ingress.claim, ingress.response)) {
      throw new Error('ingress receipt settlement was not acknowledged')
    }
  })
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
  db: Db,
  scope: Scope,
  dispatchId: string,
  status: 'acted' | 'failed' | 'gone' | 'unavailable',
): Promise<void> {
  await db.execute(sql`
    UPDATE sim.decision_log SET status = ${status}
    WHERE scope = ${scopeKey(scope)} AND dispatch_id = ${dispatchId} AND status IS NULL`)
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

export interface ProviderAttemptIdentity {
  provider: string
  model: string
  providerConfigDigest: string
  runConfigDigest: string
  retryOrdinal: number
}

export type ProviderAttemptOutcome = 'ok' | 'error'

/**
 * Count one model call against the per-hour budget, BEFORE the response is known.
 *
 * The counter stores only the fact and time. Cost lives once in `research.llm_call`; the same
 * transaction replaces `sim.provider_attempt` with current synchronous health evidence.
 *
 * Must be called for EVERY model call including the resume inside the tool loop — an
 * LLM-driven action costs two calls; ARCHITECTURE.md §6/§7 requires both attempts to count.
 */
export async function tryBeginLlmAttempt(
  db: Db,
  scope: Scope,
  limit: number,
  attempt: ProviderAttemptIdentity,
): Promise<string | null> {
  const key = scopeKey(scope)
  const now = nowSeconds()
  return db.transaction(async (tx) => {
    // The count must run in a statement started AFTER the lock is acquired. PostgreSQL fixes a
    // statement's READ COMMITTED snapshot before a data-modifying CTE waits on its advisory lock,
    // which lets concurrent statements all observe the same pre-lock count.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`)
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
        (scope, attempt_id, provider, model, provider_config_digest, run_config_digest,
         retry_ordinal, outcome, error, started_at, completed_at, updated_at)
      VALUES
        (${key}, ${attemptId}::bigint, ${attempt.provider}, ${attempt.model},
         ${attempt.providerConfigDigest}, ${attempt.runConfigDigest}, ${attempt.retryOrdinal},
         'pending', NULL, ${now}, NULL, ${now})
      ON CONFLICT (scope) DO UPDATE SET
        attempt_id = EXCLUDED.attempt_id,
        provider = EXCLUDED.provider,
        model = EXCLUDED.model,
        provider_config_digest = EXCLUDED.provider_config_digest,
        run_config_digest = EXCLUDED.run_config_digest,
        retry_ordinal = EXCLUDED.retry_ordinal,
        outcome = 'pending',
        error = NULL,
        started_at = EXCLUDED.started_at,
        completed_at = NULL,
        updated_at = EXCLUDED.updated_at
      WHERE sim.provider_attempt.attempt_id < EXCLUDED.attempt_id`)
    return attemptId
  })
}

/** Complete only the still-current physical attempt; stale completions cannot rewrite health. */
export async function finishLlmAttempt(
  db: Db,
  scope: Scope,
  attemptId: string,
  outcome: ProviderAttemptOutcome,
  error: string | null,
): Promise<boolean> {
  if (!/^[1-9]\d*$/.test(attemptId)) throw new TypeError('invalid provider attempt id')
  const detail = outcome === 'error' ? (error ?? '').slice(0, 300) : null
  if (outcome === 'error' && detail === '') throw new TypeError('provider error detail is required')
  const now = nowSeconds()
  const rows = await db.execute(sql`
    UPDATE sim.provider_attempt SET
      outcome = ${outcome}, error = ${detail}, completed_at = ${now}, updated_at = ${now}
    WHERE scope = ${scopeKey(scope)} AND attempt_id = ${attemptId}::bigint
    RETURNING 1`)
  return rows.length > 0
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

/** Persistent lifetime cost, excluding costs reconciled by the active request. */
export async function lifetimeSpend(
  db: Db,
  scope: Scope,
  excludedDecisionUids: readonly string[],
): Promise<string> {
  const exclusions = excludedDecisionUids.length === 0
    ? sql``
    : sql`AND (l.decision_uid IS NULL OR l.decision_uid NOT IN (
        ${sql.join(excludedDecisionUids.map((id) => sql`${id}::uuid`), sql`, `)}
      ))`
  const rows = await db.execute(sql`
    SELECT coalesce(sum(l.cost_usd), 0)::text AS total
    FROM research.llm_call l
    JOIN research.sim s ON s.sim_uid = l.sim_uid
    WHERE s.player_id = ${scope[0]} AND s.sim_id = ${scope[1]}
      ${exclusions}`)
  const row = rows[0] as { total: string } | undefined
  return row?.total ?? '0'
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

/** Sum and compare exact accounting decimals without floating-point rounding. */
export function exceedsBudget(
  persistedSpend: string,
  budget: string | null,
  ...sameRequestSpend: readonly string[]
): boolean {
  if (budget === null) return false
  const values = [persistedSpend, ...sameRequestSpend]
    .map((value) => decimalParts(value, 'spent'))
  const b = decimalParts(budget, 'budget')
  const scale = Math.max(b.scale, ...values.map((value) => value.scale))
  const aligned = (value: DecimalParts): bigint =>
    value.units * BigInt(10) ** BigInt(scale - value.scale)
  return values.reduce((total, value) => total + aligned(value), BigInt(0)) >= aligned(b)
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
  scope: Scope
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
  claim_token: string | null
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
  if (row.claim_token === null) throw new Error('scheduled work was returned without a claim')
  return {
    workId: row.work_id,
    claimToken: row.claim_token,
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
  work_id, claim_token, claim_expires_at, lane, kind, phase,
  window_start_ticks, window_end_ticks, input_start_ticks,
  input_start_decision_id, input_end_decision_id, period, from_stage, to_stage,
  stage_started_ticks, transition_ticks, final_period_start_ticks,
  final_period_end_ticks, final_period_start_decision_id, final_period_end_decision_id,
  depends_on_work_id, attempt_count
`)

/** Seed both committed clocks at first sight and rebase branch-local cutoffs after a rewind. */
export async function prepareSchedules(
  db: Db,
  scope: Scope,
  nowTicks: number,
  capturedAt: number,
  observedStage: number | null,
): Promise<ScheduleState | null> {
  if (!Number.isFinite(capturedAt)) throw new TypeError('schedule capture timestamp must be finite')
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`schedule:${scopeKey(scope)}`}, 0))`)
    const prior = await tx.execute(sql`
      SELECT schedule_observed_at_ticks, schedule_captured_at
      FROM sim.config
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      FOR UPDATE`) as {
      schedule_observed_at_ticks: number | string | null
      schedule_captured_at: number | string | null
    }[]
    if (prior[0] === undefined) throw new Error('unknown Sim schedule')
    if (prior[0].schedule_captured_at !== null
        && Number(prior[0].schedule_captured_at) >= capturedAt) return null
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
        claim_expires_at = NULL, updated_at = now()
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
        schedule_observed_at_ticks = ${nowTicks},
        schedule_captured_at = ${capturedAt}
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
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
    if (row === undefined) throw new Error('unknown Sim schedule')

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
  claimOwner: string
  claimTtlSeconds?: number
  aspirationStage: number
}

/**
 * Reserve all due schedule lanes from one committed snapshot.
 *
 * Reservations never move `sim.config`. A released or expired claim reuses the same row, work id,
 * period, and exact tick window. The per-Sim advisory lock makes stage/memory coordination one
 * serial decision while still allowing the returned memory and soul calls to run concurrently.
 */
export async function reserveScheduledWork(
  db: Db,
  scope: Scope,
  nowTicks: number,
  options: ReserveScheduleOptions,
): Promise<ReservedSchedules> {
  const now = nowSeconds()
  const expiresAt = now + Math.max(1, options.claimTtlSeconds ?? 180)
  const memoryInterval = Math.max(1, options.memoryIntervalTicks)
  const soulInterval = Math.max(1, options.soulIntervalTicks)

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`schedule:${scopeKey(scope)}`}, 0))`)
    const configs = await tx.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks,
             soul_reflection_period, soul_reflection_at_ticks,
             memory_stage, stage_start_ticks, memory_cursor_id
      FROM sim.config
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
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
    if (config === undefined) throw new Error('unknown Sim schedule')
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
      if (row.claim_token !== null && Number(row.claim_expires_at ?? 0) > now) return null
      const claimed = await tx.execute(sql`
        UPDATE sim.scheduled_work SET
          claim_token = gen_random_uuid(), claim_owner = ${options.claimOwner},
          claim_expires_at = ${expiresAt}, attempt_count = attempt_count + 1,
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
           claim_token, claim_owner, claim_expires_at, attempt_count, last_attempt_at)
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
           ${values.dependsOnWorkId ?? null}, gen_random_uuid(), ${options.claimOwner},
           ${expiresAt}, 1, ${now})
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
  db: Db, reservation: Pick<ScheduleReservation, 'workId' | 'claimToken'>,
): Promise<void> {
  await db.execute(sql`
    UPDATE sim.scheduled_work SET
      claim_token = NULL, claim_owner = NULL, claim_expires_at = NULL, updated_at = now()
    WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
      AND state = 'pending'`)
}

/** Atomically write a period memory and make its boundary visible. */
export async function commitMemoryWork(
  db: Db,
  scope: Scope,
  reservation: ScheduleReservation,
  memory: { stage: string; body: string },
): Promise<boolean> {
  if (reservation.kind !== 'memory_period' || reservation.period === null || memory.body === '') {
    return false
  }
  const period = reservation.period
  return db.transaction(async (tx) => {
    const jobs = await tx.execute(sql`
      SELECT phase FROM sim.scheduled_work
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND state = 'pending' AND kind = 'memory_period'
      FOR UPDATE`) as { phase: string }[]
    if (jobs[0]?.phase !== 'generate') return false
    const configs = await tx.execute(sql`
      UPDATE sim.config SET
        memory_flush_period = ${period},
        memory_window_start_ticks = ${reservation.windowEndTicks},
        memory_cursor_id = ${reservation.inputEndDecisionId}
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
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
        claim_owner = NULL, claim_expires_at = NULL, updated_at = now()
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}`)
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
  scope: Scope,
  reservation: ScheduleReservation,
  soul: string,
): Promise<boolean> {
  if (reservation.kind !== 'soul_reflection' || reservation.period === null || soul === '') return false
  const period = reservation.period
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`schedule:${scopeKey(scope)}`}, 0))`)
  const jobs = await db.execute(sql`
    SELECT soul.phase FROM sim.scheduled_work AS soul
    LEFT JOIN sim.scheduled_work AS stage ON stage.work_id = soul.depends_on_work_id
    WHERE soul.work_id = ${reservation.workId} AND soul.claim_token = ${reservation.claimToken}
      AND soul.player_id = ${scope[0]} AND soul.sim_id = ${scope[1]}
      AND soul.state = 'pending' AND soul.kind = 'soul_reflection'
      AND soul.depends_on_work_id IS NOT DISTINCT FROM ${reservation.dependsOnWorkId}::uuid
      AND (soul.depends_on_work_id IS NULL OR (stage.player_id = soul.player_id
        AND stage.sim_id = soul.sim_id AND stage.kind = 'stage_transition' AND stage.state = 'completed'))
    FOR UPDATE OF soul`) as { phase: string }[]
  if (jobs[0]?.phase !== 'generate') return false
  const configs = await db.execute(sql`
    UPDATE sim.config SET soul = ${soul}, soul_reflection_period = ${period},
      soul_reflection_at_ticks = ${reservation.windowEndTicks}, updated_at = now()
    WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      AND coalesce(soul_reflection_period, 0) = ${period - 1}
      AND soul_reflection_at_ticks IS NOT DISTINCT FROM ${reservation.windowStartTicks}
    RETURNING 1`) as unknown[]
  if (configs.length === 0) return false
  await db.execute(sql`
    UPDATE sim.scheduled_work SET state = 'completed', reflected_soul = ${soul}, claim_token = NULL,
      claim_owner = NULL, claim_expires_at = NULL, updated_at = now()
    WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}`)
  return true
}

/** Atomically amend the soul and make only this reflection's committed boundary visible. */
export async function commitSoulWork(
  db: Db,
  scope: Scope,
  reservation: ScheduleReservation,
  soul: string,
): Promise<boolean> {
  return db.transaction((tx) => commitSoulWorkInTransaction(tx, scope, reservation, soul))
}

/** Commit the final period of a stage, leaving the same durable job retryable at stage_summary. */
export async function commitStageFinalPeriod(
  db: Db,
  scope: Scope,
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
  const period = reservation.period
  return db.transaction(async (tx) => {
    const jobs = await tx.execute(sql`
      SELECT ${scheduleColumns} FROM sim.scheduled_work
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND state = 'pending' AND phase = 'final_period'
      FOR UPDATE`) as unknown as ScheduleWorkRow[]
    if (jobs[0] === undefined) return null
    const configs = await tx.execute(sql`
      UPDATE sim.config SET memory_flush_period = ${period},
        memory_window_start_ticks = ${end}, memory_cursor_id = ${endDecisionId}
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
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
      RETURNING ${scheduleColumns}`) as unknown as ScheduleWorkRow[]
    return advanced[0] === undefined ? null : scheduleReservation(advanced[0])
  })
}

/** Move a stage job past a separately reserved memory window after that dependency commits. */
export async function advanceStageAfterMemory(
  db: Db,
  scope: Scope,
  reservation: ScheduleReservation,
): Promise<ScheduleReservation | null> {
  if (reservation.kind !== 'stage_transition' || reservation.phase !== 'await_memory'
      || reservation.dependsOnWorkId === null || reservation.transitionTicks === null) return null
  const transitionTicks = reservation.transitionTicks
  return db.transaction(async (tx) => {
    const jobs = await tx.execute(sql`
      SELECT 1 FROM sim.scheduled_work s
      JOIN sim.scheduled_work d ON d.work_id = s.depends_on_work_id
      WHERE s.work_id = ${reservation.workId} AND s.claim_token = ${reservation.claimToken}
        AND s.state = 'pending' AND s.phase = 'await_memory' AND d.state = 'completed'
      FOR UPDATE OF s`) as unknown[]
    if (jobs.length === 0) return null
    const configs = await tx.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks, memory_cursor_id FROM sim.config
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]} FOR UPDATE`) as {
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
      RETURNING ${scheduleColumns}`) as unknown as ScheduleWorkRow[]
    return advanced[0] === undefined ? null : scheduleReservation(advanced[0])
  })
}

/** Atomically write an optional stage summary and commit the observed life-stage boundary. */
export async function commitStageWork(
  db: Db,
  scope: Scope,
  reservation: ScheduleReservation,
  summary: { stage: string; body: string } | null,
): Promise<boolean> {
  if (reservation.kind !== 'stage_transition' || reservation.phase !== 'stage_summary'
      || reservation.fromStage === null || reservation.toStage === null
      || reservation.transitionTicks === null) return false
  return db.transaction(async (tx) => {
    const jobs = await tx.execute(sql`
      SELECT 1 FROM sim.scheduled_work
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}
        AND state = 'pending' AND phase = 'stage_summary'
      FOR UPDATE`) as unknown[]
    if (jobs.length === 0) return false
    const configs = await tx.execute(sql`
      UPDATE sim.config SET memory_stage = ${reservation.toStage},
        stage_start_ticks = ${reservation.transitionTicks},
        memory_window_start_ticks = ${reservation.transitionTicks},
        memory_cursor_id = greatest(memory_cursor_id, ${reservation.inputEndDecisionId})
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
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
        claim_owner = NULL, claim_expires_at = NULL, updated_at = now()
      WHERE work_id = ${reservation.workId} AND claim_token = ${reservation.claimToken}`)
    return true
  })
}

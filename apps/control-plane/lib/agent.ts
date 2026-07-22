import { createHash, randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { z } from 'zod'

import type { Db } from '../../../packages/db/index'
import {
  commitSoulWorkInTransaction,
  completeIngress,
  nowSeconds,
  releaseLease,
  renewLease,
  scopeKey,
  type DecisionRecord as OperationalDecision,
  type IngressSettlement,
  type SoulWorkCommit,
  type Scope,
} from '../../../packages/db/index'
import {
  availableActionSchema,
  availableActionsHealthSchema,
  bestAction,
  buildActTool,
  countBlocked,
  formatActionMenu,
  hasCriticalNeed,
  interpretAutonomousOutput,
  rankActions,
  survivalFallbackDetail,
  survivalFallbackOutcome,
  type AvailableAction,
  type SurvivalFallbackCause,
} from './actions'
import type { Tenant } from './auth'
import {
  createActDispatch,
  wireToolCallSchema,
  type ActDispatch,
} from './dispatch'
import {
  generate,
  LlmCapacityExhaustedError,
  type GenerateResult,
  type ProviderAttemptIdentity,
  type ProviderAttemptOutcome,
  type ProviderConfig,
} from './llm'
import { TEEN_ORDINAL } from './life-stage'
import { buildGeneration, type ModelActionStatus } from './prompts'
import { formatRecentLife, loadRecentLife, type LifeEntry } from './recent-life'
import {
  toolCallRecord,
  type SimClock,
} from './recording/models'
import { BufferedRecorder } from './recording/buffered'
import { DecisionTrace, type TraceBody, type TraceSimContext } from './recording/trace'
import type { Recorder } from './recording/writer'
import type { RequestDeadline } from './request-deadline'
import { admitGeneration } from './generation-admission'
import {
  nullableAbsTicksSchema,
  nullableSimTimeSchema,
  nullableWeekdaySchema,
  simClockSchema,
} from './sim-clock'

const parkedToolCallSchema = z.discriminatedUnion('name', [
  z.object({
    id: z.string().uuid(),
    name: z.literal('act'),
    args: z.object({
      action_id: z.string().min(1),
      reason: z.string(),
      preempt: z.boolean(),
    }).strict(),
    label: z.string(),
    decisionUid: z.string(),
  }).strict(),
  z.object({
    id: z.string().uuid(),
    name: z.literal('set_aspiration'),
    args: z.object({ aspiration: z.string().min(1) }).strict(),
    label: z.string(),
    decisionUid: z.string(),
    workId: z.string().uuid(),
  }).strict(),
])
const resultWorldClockSchema = z.object({
  day: nullableWeekdaySchema,
  sim_time: nullableSimTimeSchema,
  abs_ticks: nullableAbsTicksSchema,
  game_speed: z.number().finite(),
}).passthrough()
const resultRecordSchema = z.record(z.string(), z.unknown())
const resultSimContextSchema = z.object({
  sim_name: z.string(),
  age: z.string(),
  mood: z.object({ name: z.string(), intensity: z.number().int() }).strict(),
  needs: z.record(z.string(), z.number().finite()),
  traits: z.array(z.string()),
  skills: z.record(z.string(), z.number().finite()),
  relationships: z.array(resultRecordSchema),
  career: resultRecordSchema.nullable(),
  location: z.object({ current: z.string().nullable() }).passthrough(),
  on_lot: z.boolean(),
  is_idle: z.literal(true),
  world: resultWorldClockSchema.extend({
    household_funds: z.number().finite().optional(),
  }),
}).passthrough()

const freshResultShape = {
  available_actions: z.array(availableActionSchema),
  available_actions_health: availableActionsHealthSchema,
  sim_context: resultSimContextSchema,
}

const withOptionalFreshState = <Shape extends z.ZodRawShape>(shape: Shape) => [
  z.strictObject(shape),
  z.strictObject({ ...shape, ...freshResultShape }),
] as const

/** Every exact result shape the current `act` executor can produce. */
const actResultSchema = z.union([
  ...withOptionalFreshState({
    status: z.literal('acted'),
    action_id: z.string().min(1),
    label: z.string(),
  }),
  ...withOptionalFreshState({
    status: z.literal('acted'),
    action_id: z.string().min(1),
    label: z.string(),
    scheduled_situation_id: z.number().int(),
    calendar_entry_id: z.number().int(),
    scheduled_time: z.number().int(),
  }),
  ...withOptionalFreshState({ status: z.literal('failed'), error: z.string() }),
  ...withOptionalFreshState({
    status: z.literal('failed'),
    action_id: z.string().min(1),
    error: z.string(),
  }),
  ...withOptionalFreshState({
    status: z.literal('failed'),
    action_id: z.string().min(1),
    label: z.string(),
  }),
  ...withOptionalFreshState({
    status: z.literal('failed'),
    action_id: z.string().min(1),
    label: z.string(),
    error: z.string(),
  }),
  ...withOptionalFreshState({
    status: z.literal('gone'),
    action_id: z.string().min(1),
    label: z.string(),
  }),
  ...withOptionalFreshState({
    status: z.literal('unavailable'),
    action_id: z.string().min(1),
  }),
  ...withOptionalFreshState({
    status: z.literal('unavailable'),
    action_id: z.string().min(1),
    warning: z.literal('action no longer in menu'),
  }),
])

/** Every exact result shape the current aspiration executor can produce. */
const setAspirationResultSchema = z.union([
  ...withOptionalFreshState({
    status: z.literal('acted'),
    aspiration: z.string().min(1),
  }),
  ...withOptionalFreshState({ status: z.literal('failed'), error: z.string() }),
])

type CurrentToolResult = z.infer<typeof actResultSchema> | z.infer<typeof setAspirationResultSchema>
export type CurrentToolResults = Record<string, CurrentToolResult>
type CurrentToolStatus = CurrentToolResult['status']

interface InvalidToolResult {
  dispatchId: string
  toolName: AgentState['pendingToolCalls'][number]['name']
}

type ValidatedToolResults =
  | { ok: true; results: CurrentToolResults }
  | ({ ok: false } & InvalidToolResult)

/** Everything needed to authorize, record, and resume a dispatch after a process restart. */
export const agentStateSchema = z.object({
  requestId: z.string(),
  userId: z.string(),
  scope: z.object({ playerId: z.string(), simId: z.string() }).strict(),
  trigger: z.string(),
  provider: z.string(),
  model: z.string(),
  credentialKey: z.string(),
  baseUrl: z.string().nullable(),
  maxTokens: z.number(),
  leaseTtlSeconds: z.number(),
  pendingToolCalls: z.array(parkedToolCallSchema).min(1).refine(
    (calls) => new Set(calls.map((call) => call.id)).size === calls.length,
    'pending tool call ids must be unique',
  ),
  /** Only an `act` result may continue a decision turn. Reflection writes end after confirmation. */
  resumeAfterResult: z.boolean(),
  prompt: z.object({
    soul: z.string(),
    memories: z.string(),
    recentJournal: z.string(),
    sinceAbsTicks: nullableAbsTicksSchema,
    sinceDecisionId: z.number().nullable(),
  }).strict(),
  policy: z.object({
    actThreshold: z.number(),
    comfortNeed: z.number(),
    criticalNeed: z.number(),
    maxConsecutive: z.number(),
    maxLlmCallsPerHour: z.number(),
    budgetUsd: z.string().nullable(),
    blockedTools: z.array(z.string()),
  }).strict(),
  record: z.object({
    decisionUid: z.string(),
    sessionId: z.string().nullable(),
    clock: simClockSchema,
    runIdentity: z.object({
      provider: z.string().nullable(),
      model: z.string(),
      configDigest: z.string().regex(/^[0-9a-f]{64}$/),
      params: z.record(z.string(), z.unknown()),
      codeVersion: z.string().nullable(),
    }).strict(),
  }).strict(),
  hop: z.number().int().nonnegative(),
}).strict()

export type AgentState = z.infer<typeof agentStateSchema>
export type NewAgentState = z.input<typeof agentStateSchema>
export const MAX_TOOL_HOPS = 4
const PENDING_TTL_SECONDS = 3600
const PENDING_CLAIM_TTL_SECONDS = 600

/** Validate each result against the exact tool that owns its dispatch id. */
export function validateToolResults(
  state: AgentState,
  raw: Record<string, unknown>,
): ValidatedToolResults {
  const results: CurrentToolResults = {}
  for (const call of state.pendingToolCalls) {
    const schema = call.name === 'act' ? actResultSchema : setAspirationResultSchema
    const parsed = schema.safeParse(raw[call.id])
    if (!parsed.success) {
      return { ok: false, dispatchId: call.id, toolName: call.name }
    }
    results[call.id] = parsed.data
  }
  return { ok: true, results }
}

const settlementReceiptSchema = z.object({
  receiptId: z.string().uuid(),
  requestId: z.string(),
  resultFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  dispatchIds: z.array(z.string().uuid()).min(1),
}).strict()

const resumeBodySchema = z.object({
  reply: z.string(),
  provider: z.string(),
  toolCalls: z.array(wireToolCallSchema),
  decision: z.string(),
}).strict()
const resumeOutcomeSchema = resumeBodySchema.extend({
  settlementReceipt: settlementReceiptSchema,
})

type ResumeBody = z.infer<typeof resumeBodySchema>
export type ResumeOutcome = z.infer<typeof resumeOutcomeSchema>

export interface PendingClaim {
  requestId: string
  userId: string
  token: string
  version: number
  resultKey: string
  state: AgentState
}

export type PendingClaimResult =
  | { kind: 'claimed'; claim: PendingClaim; results: CurrentToolResults }
  | { kind: 'replay'; outcome: ResumeOutcome }
  | { kind: 'busy' }
  | { kind: 'absent' }
  | { kind: 'incomplete'; expected: string[]; received: string[] }
  | ({ kind: 'invalid' } & InvalidToolResult)

export type ResumeTurnResult =
  | { kind: 'settled' | 'replay'; outcome: ResumeOutcome }
  | { kind: 'busy' }
  | { kind: 'absent' }
  | { kind: 'incomplete'; expected: string[]; received: string[] }
  | ({ kind: 'invalid' } & InvalidToolResult)

export async function parkTurn(
  db: Db,
  state: NewAgentState,
  decisions: readonly OperationalDecision[] = [],
  ingress?: IngressSettlement,
  soulWork?: SoulWorkCommit,
): Promise<boolean> {
  let parsed: AgentState
  try {
    parsed = agentStateSchema.parse(state)
    if (soulWork !== undefined
        && (soulWork.scope[0] !== parsed.scope.playerId
          || soulWork.scope[1] !== parsed.scope.simId)) {
      throw new Error('soul work scope does not match the pending turn')
    }
    const parked = await db.transaction(async (tx) => {
      if (soulWork !== undefined
          && !await commitSoulWorkInTransaction(
            tx, soulWork.scope, soulWork.reservation, soulWork.soul,
          )) {
        throw new Error('soul work settlement was not acknowledged')
      }
      const rows = await tx.execute(sql`
        INSERT INTO sim.pending (request_id, user_id, player_id, sim_id, state_json, parked_at)
        VALUES (${parsed.requestId}, ${parsed.userId}, ${parsed.scope.playerId}, ${parsed.scope.simId},
                ${JSON.stringify(parsed)}, ${nowSeconds()})
        ON CONFLICT (request_id) DO UPDATE SET
          state_json = EXCLUDED.state_json,
          parked_at = EXCLUDED.parked_at,
          version = sim.pending.version + 1
        WHERE sim.pending.user_id = EXCLUDED.user_id
          AND sim.pending.player_id = EXCLUDED.player_id
          AND sim.pending.sim_id = EXCLUDED.sim_id
          AND sim.pending.claim_token IS NULL
          AND sim.pending.completed_at IS NULL
        RETURNING 1`)
      if (rows.length === 0) return false
      for (const decision of decisions) {
        await tx.execute(sql`
          INSERT INTO sim.decision_log
            (scope, event_id, dispatch_id, source, idempotency_key, trigger, action_hash,
             action_label, description, used_llm, caused_by, abs_ticks, sim_day, sim_hour, ts)
          VALUES (${scopeKey([parsed.scope.playerId, parsed.scope.simId])},
                  ${decision.eventId ?? null}, ${decision.dispatchId ?? null},
                  ${decision.source ?? null}, ${decision.idempotencyKey ?? null},
                  ${decision.trigger ?? null}, ${decision.actionHash ?? null},
                  ${decision.actionLabel ?? null}, ${decision.description ?? null},
                  ${decision.usedLlm ?? null}, ${decision.causedBy ?? null},
                  ${decision.absTicks ?? null}, ${decision.simDay ?? null},
                  ${decision.simHour ?? null}, ${nowSeconds()})
          ON CONFLICT (scope, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`)
      }
      if (ingress !== undefined
          && !await completeIngress(tx, ingress.claim, ingress.response)) {
        throw new Error('ingress receipt settlement was not acknowledged')
      }
      return true
    })
    // request_id comes from the mod and is globally unique only by convention. A collision with a
    // different tenant/scope must fail closed instead of replacing their durable continuation.
    if (!parked) return false
  } catch (error) {
    console.error('[agent] failed to park turn', error)
    return false
  }

  // Collection is maintenance, not part of the durability transaction for this dispatch.
  try {
    const cutoff = nowSeconds() - PENDING_TTL_SECONDS
    await db.execute(sql`
      DELETE FROM sim.pending
      WHERE completed_at IS NULL AND parked_at < ${cutoff}
        AND (claim_token IS NULL OR claimed_at < ${nowSeconds() - PENDING_CLAIM_TTL_SECONDS})`)
  } catch (error) {
    console.warn('[agent] failed to collect expired turns', error)
  }
  return true
}

export async function parkedOwner(db: Db, requestId: string): Promise<string | null> {
  const rows = await db.execute(sql`
    SELECT user_id FROM sim.pending WHERE request_id = ${requestId} LIMIT 1`)
  return (rows[0] as { user_id?: string } | undefined)?.user_id ?? null
}

/**
 * Claim one complete result envelope without consuming the durable state.
 *
 * The result-key receipt check happens before expected-id validation so a retry for an older hop
 * can still replay after the row has advanced to a new set of pending calls.
 */
export async function claimParkedTurn(
  db: Db,
  requestId: string,
  userId: string,
  results: Record<string, unknown>,
): Promise<PendingClaimResult> {
  let resultKey: string
  try {
    resultKey = resultFingerprint(results)
  } catch {
    return { kind: 'incomplete', expected: [], received: Object.keys(results).sort() }
  }

  const rows = await db.execute(sql`
    SELECT state_json, receipts_json, version
    FROM sim.pending
    WHERE request_id = ${requestId} AND user_id = ${userId}
    LIMIT 1`) as { state_json: string | null; receipts_json: string; version: number }[]
  const row = rows[0]
  if (row === undefined) return { kind: 'absent' }

  const replay = receiptFor(row.receipts_json, resultKey)
  if (replay !== null) return { kind: 'replay', outcome: replay }

  const state = parseAgentState(row.state_json)
  if (state === null) return { kind: 'absent' }
  const expected = state.pendingToolCalls.map((call) => call.id).sort()
  const received = Object.keys(results).sort()
  if (expected.length !== received.length
      || expected.some((id, index) => id !== received[index])) {
    return { kind: 'incomplete', expected, received }
  }
  const validated = validateToolResults(state, results)
  if (!validated.ok) {
    return {
      kind: 'invalid',
      dispatchId: validated.dispatchId,
      toolName: validated.toolName,
    }
  }

  const token = randomUUID()
  const now = nowSeconds()
  const claimTtl = Math.max(PENDING_CLAIM_TTL_SECONDS, state.leaseTtlSeconds + 30)
  const claimed = await db.execute(sql`
    UPDATE sim.pending SET claim_token = ${token}, claimed_at = ${now}
    WHERE request_id = ${requestId}
      AND user_id = ${userId}
      AND version = ${Number(row.version)}
      AND state_json IS NOT NULL
      AND (claim_token IS NULL OR claimed_at <= ${now - claimTtl})
    RETURNING 1`)
  if (claimed.length === 0) {
    const latest = await db.execute(sql`
      SELECT receipts_json FROM sim.pending
      WHERE request_id = ${requestId} AND user_id = ${userId}
      LIMIT 1`) as { receipts_json: string }[]
    const racedReplay = receiptFor(latest[0]?.receipts_json, resultKey)
    return racedReplay === null
      ? { kind: 'busy' }
      : { kind: 'replay', outcome: racedReplay }
  }
  return {
    kind: 'claimed',
    claim: { requestId, userId, token, version: Number(row.version), resultKey, state },
    results: validated.results,
  }
}

/** Atomically persist the next hop (or completion) and the exact response replay receipt. */
export async function settleParkedTurn(
  db: Db,
  claim: PendingClaim,
  nextState: AgentState | null,
  outcome: ResumeOutcome,
  decision: OperationalDecision | null,
  aspirationWorkId: string | null,
): Promise<boolean> {
  const parsedOutcome = resumeOutcomeSchema.parse(outcome)
  const receipt = parsedOutcome.settlementReceipt
  const expectedDispatchIds = claim.state.pendingToolCalls.map((call) => call.id).sort()
  if (receipt.requestId !== claim.requestId
      || receipt.resultFingerprint !== claim.resultKey
      || receipt.dispatchIds.length !== expectedDispatchIds.length
      || receipt.dispatchIds.some((id, index) => id !== expectedDispatchIds[index])) {
    throw new Error('settlement receipt does not match the claimed result envelope')
  }
  const parsedNext = nextState === null ? null : agentStateSchema.parse(nextState)
  if (parsedNext !== null
      && (parsedNext.requestId !== claim.requestId
        || parsedNext.userId !== claim.userId
        || parsedNext.scope.playerId !== claim.state.scope.playerId
        || parsedNext.scope.simId !== claim.state.scope.simId)) {
    throw new Error('settled turn changed durable ownership or scope')
  }
  const now = nowSeconds()
  const nextJson = parsedNext === null ? null : JSON.stringify(parsedNext)
  const outcomeJson = JSON.stringify(parsedOutcome)
  const journal = decision === null ? null : {
    ...decision,
    idempotencyKey: `resume:${claim.requestId}:${claim.resultKey}`,
  }
  const scope = [claim.state.scope.playerId, claim.state.scope.simId] as const
  const rows = await db.execute(sql`
    WITH schedule_locked AS (
      SELECT pg_advisory_xact_lock(hashtextextended(${`schedule:${scopeKey(scope)}`}, 0))
      WHERE ${aspirationWorkId}::uuid IS NOT NULL
    ), settled AS (
      UPDATE sim.pending SET
        state_json = ${nextJson},
        receipts_json = (
          receipts_json::jsonb
          || jsonb_build_object(${claim.resultKey}::text, ${outcomeJson}::jsonb)
        )::text,
        version = version + 1,
        claim_token = NULL,
        claimed_at = NULL,
        parked_at = ${now},
        completed_at = ${parsedNext === null ? now : null}
      WHERE request_id = ${claim.requestId}
        AND user_id = ${claim.userId}
        AND player_id = ${claim.state.scope.playerId}
        AND sim_id = ${claim.state.scope.simId}
        AND version = ${claim.version}
        AND claim_token = ${claim.token}::uuid
        AND (${aspirationWorkId}::uuid IS NULL OR EXISTS (SELECT 1 FROM schedule_locked))
      RETURNING 1
    ), journaled AS (
      INSERT INTO sim.decision_log
        (scope, event_id, dispatch_id, source, idempotency_key, trigger, action_hash,
         action_label, description, used_llm, caused_by, abs_ticks, sim_day, sim_hour, ts)
      SELECT ${scopeKey([claim.state.scope.playerId, claim.state.scope.simId])},
             ${journal?.eventId ?? null}, ${journal?.dispatchId ?? null},
             ${journal?.source ?? null}, ${journal?.idempotencyKey ?? null},
             ${journal?.trigger ?? null}, ${journal?.actionHash ?? null},
             ${journal?.actionLabel ?? null}, ${journal?.description ?? null},
             ${journal?.usedLlm ?? null}, ${journal?.causedBy ?? null},
             ${journal?.absTicks ?? null}, ${journal?.simDay ?? null},
             ${journal?.simHour ?? null}, ${now}
      FROM settled WHERE ${journal !== null}
      ON CONFLICT (scope, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
      RETURNING 1
    ), aspiration_marked AS (
      UPDATE sim.scheduled_work AS soul SET aspiration_applied = true, updated_at = now()
      FROM sim.scheduled_work AS stage
      WHERE ${aspirationWorkId}::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM settled)
        AND soul.work_id = ${aspirationWorkId}::uuid
        AND soul.player_id = ${claim.state.scope.playerId}
        AND soul.sim_id = ${claim.state.scope.simId}
        AND soul.lane = 'soul' AND soul.kind = 'soul_reflection' AND soul.state = 'completed'
        AND stage.work_id = soul.depends_on_work_id
        AND stage.player_id = soul.player_id AND stage.sim_id = soul.sim_id
        AND stage.lane = 'stage' AND stage.kind = 'stage_transition'
        AND stage.state = 'completed' AND stage.to_stage = ${TEEN_ORDINAL}
      RETURNING 1
    )
    SELECT 1 FROM settled`)
  return rows.length > 0
}

export async function releaseParkedClaim(db: Db, claim: PendingClaim): Promise<void> {
  await db.execute(sql`
    UPDATE sim.pending SET claim_token = NULL, claimed_at = NULL
    WHERE request_id = ${claim.requestId}
      AND user_id = ${claim.userId}
      AND version = ${claim.version}
      AND claim_token = ${claim.token}::uuid`)
}

/** Read the exact result receipt after an ambiguous settlement attempt. */
export async function parkedReceipt(
  db: Db,
  claim: PendingClaim,
): Promise<ResumeOutcome | null> {
  const rows = await db.execute(sql`
    SELECT receipts_json FROM sim.pending
    WHERE request_id = ${claim.requestId} AND user_id = ${claim.userId}
    LIMIT 1`) as { receipts_json: string }[]
  return receiptFor(rows[0]?.receipts_json, claim.resultKey)
}

export function parseAgentState(json: string | null | undefined): AgentState | null {
  if (!json) return null
  try {
    const parsed = agentStateSchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export interface ResumePorts {
  claimParked(
    requestId: string,
    userId: string,
    results: Record<string, unknown>,
  ): Promise<PendingClaimResult>
  settleParked(
    claim: PendingClaim,
    nextState: AgentState | null,
    outcome: ResumeOutcome,
    decision: OperationalDecision | null,
    aspirationWorkId: string | null,
  ): Promise<boolean>
  releaseParkedClaim(claim: PendingClaim): Promise<void>
  parkedReceipt(claim: PendingClaim): Promise<ResumeOutcome | null>
  providerCredential(key: string): Promise<string | null>
  simStatus(scope: Scope): Promise<string | null>
  recentLife(
    scope: Scope,
    opts: {
      upToAbsTicks: number | null
      sinceAbsTicks: number | null
      afterDecisionId: number | null
    },
  ): Promise<LifeEntry[]>
  tryBeginLlmAttempt(
    scope: Scope,
    limit: number,
    attempt: ProviderAttemptIdentity,
  ): Promise<string | null>
  finishLlmAttempt(
    scope: Scope,
    attemptId: string,
    outcome: ProviderAttemptOutcome,
    error: string | null,
  ): Promise<void>
  spendSince(scope: Scope, since: number): Promise<string>
  recentActionIds(scope: Scope): Promise<string[]>
  consecutiveSameAction(scope: Scope, actionId: string): Promise<number>
  recordDecisionOutcome(scope: Scope, dispatchId: string, status: CurrentToolStatus): Promise<void>
  renewLease(scope: Scope, requestId: string, ttlSeconds: number): Promise<boolean>
  releaseLease(scope: Scope, requestId: string): Promise<void>
  generate: typeof generate
}

export function defaultResumePorts(db: Db, tenant: Tenant): ResumePorts {
  return {
    claimParked: (requestId, userId, results) => claimParkedTurn(db, requestId, userId, results),
    settleParked: (claim, nextState, outcome, decision, aspirationWorkId) =>
      settleParkedTurn(db, claim, nextState, outcome, decision, aspirationWorkId),
    releaseParkedClaim: (claim) => releaseParkedClaim(db, claim),
    parkedReceipt: (claim) => parkedReceipt(db, claim),
    async providerCredential(key) {
      const { providerCredential } = await import('./auth')
      return providerCredential(db, tenant, key)
    },
    async simStatus(scope) {
      const { getSim } = await import('./control')
      return (await getSim(
        db,
        tenant.userId,
        { playerId: scope[0], simId: scope[1] },
      ))?.status ?? null
    },
    recentLife: (scope, opts) => loadRecentLife(
      db,
      { playerId: scope[0], simId: scope[1] },
      opts,
    ),
    async tryBeginLlmAttempt(scope, limit, attempt) {
      const { tryBeginLlmAttempt } = await import('../../../packages/db/index')
      return tryBeginLlmAttempt(db, scope, limit, attempt)
    },
    async finishLlmAttempt(scope, attemptId, outcome, error) {
      const { finishLlmAttempt } = await import('../../../packages/db/index')
      await finishLlmAttempt(db, scope, attemptId, outcome, error)
    },
    async spendSince(scope, since) {
      const { spendSince } = await import('../../../packages/db/index')
      return spendSince(db, scope, since)
    },
    async recentActionIds(scope) {
      const { recentActionIds } = await import('../../../packages/db/index')
      return recentActionIds(db, scope)
    },
    async consecutiveSameAction(scope, actionId) {
      const { consecutiveSameAction } = await import('../../../packages/db/index')
      return consecutiveSameAction(db, scope, actionId)
    },
    async recordDecisionOutcome(scope, dispatchId, status) {
      const { recordDecisionOutcome } = await import('../../../packages/db/index')
      return recordDecisionOutcome(db, scope, dispatchId, status)
    },
    renewLease: (scope, requestId, ttl) => renewLease(db, scope, requestId, ttl),
    releaseLease: (scope, requestId) => releaseLease(db, scope, requestId),
    generate,
  }
}

export interface ResumeDeps {
  ports: ResumePorts
  recorder: Recorder
  tenant: Tenant
  deadline: RequestDeadline
  maxHops?: number
}

const ended = (reply = '', provider = 'drive'): ResumeBody => ({
  reply,
  provider,
  toolCalls: [],
  decision: 'noop',
})

interface ResumeExecution {
  outcome: ResumeBody
  nextState: AgentState | null
  decision: OperationalDecision | null
}

const complete = (
  outcome: ResumeBody,
  decision: OperationalDecision | null = null,
): ResumeExecution => ({ outcome, nextState: null, decision })

export async function resumeTurn(
  requestId: string,
  results: Record<string, unknown>,
  deps: ResumeDeps,
): Promise<ResumeTurnResult> {
  if (!requestId) return { kind: 'absent' }
  const claimed = await deps.ports.claimParked(requestId, deps.tenant.userId, results)
  if (claimed.kind === 'replay') return { kind: 'replay', outcome: claimed.outcome }
  if (claimed.kind !== 'claimed') return claimed

  const { claim, results: validatedResults } = claimed
  const state = claim.state
  const scope: Scope = [state.scope.playerId, state.scope.simId]
  const aspirationCall = state.pendingToolCalls.find((call) => call.name === 'set_aspiration')
  const aspirationWorkId = aspirationCall !== undefined
    && validatedResults[aspirationCall.id]!.status === 'acted'
    ? aspirationCall.workId
    : null
  const buffered = new BufferedRecorder(deps.recorder)
  const clock = resumedClock(state, validatedResults)
  recordResults(state, validatedResults, clock, buffered)
  let execution: ResumeExecution
  try {
    execution = await runResume(
      state, scope, validatedResults, clock, { ...deps, recorder: buffered },
    )
  } catch (error) {
    console.error('[agent] resume failed', error)
    buffered.clear()
    await releasePendingClaim(deps, claim)
    throw error
  }

  const outcome: ResumeOutcome = {
    ...execution.outcome,
    settlementReceipt: {
      receiptId: randomUUID(),
      requestId: claim.requestId,
      resultFingerprint: claim.resultKey,
      dispatchIds: claim.state.pendingToolCalls.map((call) => call.id).sort(),
    },
  }

  let settled = false
  let settlementError: unknown = null
  try {
    settled = await deps.ports.settleParked(
      claim, execution.nextState, outcome, execution.decision, aspirationWorkId,
    )
  } catch (error) {
    settlementError = error
  }
  if (!settled) {
    let replay: ResumeOutcome | null = null
    try {
      replay = await deps.ports.parkedReceipt(claim)
    } catch (error) {
      settlementError ??= error
    }
    if (replay !== null) return { kind: 'replay', outcome: replay }
    await releasePendingClaim(deps, claim)
    throw settlementError instanceof Error
      ? settlementError
      : new Error('pending result settlement was not acknowledged')
  }
  buffered.flush()
  if (execution.nextState === null) await release(deps, scope, requestId)
  return { kind: 'settled', outcome }
}

async function runResume(
  state: AgentState,
  scope: Scope,
  results: CurrentToolResults,
  clock: SimClock,
  deps: ResumeDeps,
): Promise<ResumeExecution> {
  for (const call of state.pendingToolCalls) {
    const status = results[call.id]!.status
    await deps.ports.recordDecisionOutcome(scope, call.id, status)
  }

  if (await deps.ports.simStatus(scope) !== 'enabled') {
    return complete(ended())
  }

  // A result without a fresh snapshot means the body is still busy. Reflection writes are
  // confirmations, not an invitation to start a second autonomous turn.
  const fresh = state.resumeAfterResult ? freshStateForAct(state, results) : null
  if (fresh === null) {
    const label = state.pendingToolCalls.find((call) => call.name === 'act')?.label ?? ''
    return complete(ended(label ? `I start ${label.toLowerCase()}.` : ''))
  }

  const hop = state.hop + 1
  if (hop > (deps.maxHops ?? MAX_TOOL_HOPS)) {
    return complete(ended())
  }

  const rawMenu = fresh.actionsHealth.status === 'unavailable' ? [] : fresh.actions
  const recentIds = await deps.ports.recentActionIds(scope)
  const menu = rankActions(rawMenu, fresh.context, {
    comfort: state.policy.comfortNeed,
    critical: state.policy.criticalNeed,
    recentIds,
    extraBlocked: state.policy.blockedTools,
  })
  const trace = resumeTrace(state, fresh, rawMenu, menu, clock, deps.recorder)
  if (fresh.actionsHealth.status === 'unavailable') {
    trace.noteError(`action menu unavailable: ${fresh.actionsHealth.reasons.join('; ')}`)
  }
  const recentJournal = formatRecentLife(await deps.ports.recentLife(scope, {
    upToAbsTicks: clock.absTicks,
    sinceAbsTicks: state.prompt.sinceAbsTicks,
    afterDecisionId: state.prompt.sinceDecisionId,
  }))
  const generation = buildGeneration({
    kind: 'autonomous',
    prompt: {
      simContext: fresh.context,
      soul: state.prompt.soul,
      memories: state.prompt.memories,
      recentJournal,
      actionMenu: formatActionMenu(menu),
      menuTruncated: fresh.actionsHealth.status !== 'ready',
    },
    event: {
      kind: 'action_result',
      actionLabel: state.pendingToolCalls.find((call) => call.name === 'act')?.label ?? 'that action',
      status: fresh.actionStatus,
    },
  })
  const apiKey = await deps.ports.providerCredential(state.credentialKey)
  if (!apiKey || !state.model) {
    trace.noteError('resume: model or credential unavailable')
    return driveResume(
      state, scope, fresh, menu, trace, deps, hop, clock, 'model_unavailable',
    )
  }
  const provider: ProviderConfig = {
    provider: state.provider,
    model: state.model,
    apiKey,
    ...(state.baseUrl ? { baseUrl: state.baseUrl } : {}),
  }
  const admission = await admitGeneration({
    scope,
    requestId: state.requestId,
    budgetUsd: state.policy.budgetUsd,
    sameRequestSpendUsd: [],
    deadline: deps.deadline,
    leaseTtlSeconds: state.leaseTtlSeconds,
    spendSince: deps.ports.spendSince,
    renewLease: deps.ports.renewLease,
  })
  if (admission.kind === 'budget') {
    return driveResume(
      state, scope, fresh, menu, trace, deps, hop, clock, 'budget', false, admission.error,
    )
  }
  if (admission.kind === 'deadline') {
    trace.noteError('request deadline exhausted before resumed generation')
    return driveResume(
      state, scope, fresh, menu, trace, deps, hop, clock, 'model_unavailable', false,
    )
  }
  if (admission.kind === 'no_lease') {
    const decision = resumedDecision(state, hop, clock, {
      source: 'no_lease',
      usedLlm: false,
    })
    trace.decision('no_lease', { usedLlm: false, error: 'lease expired before generation' })
    return complete(ended(), decision)
  }

  let reply: GenerateResult
  try {
    reply = await deps.ports.generate(provider, {
      system: generation.system,
      messages: generation.messages,
      maxTokens: state.maxTokens,
      timeoutMs: admission.timeoutMs,
      runConfigDigest: state.record.runIdentity.configDigest,
      beginAttempt: (attempt) =>
        deps.ports.tryBeginLlmAttempt(scope, state.policy.maxLlmCallsPerHour, attempt),
      finishAttempt: (attemptId, outcome, error) =>
        deps.ports.finishLlmAttempt(scope, attemptId, outcome, error),
      ...(menu.length > 0 ? { tools: [buildActTool(menu)] } : {}),
    })
  } catch (error) {
    if (error instanceof LlmCapacityExhaustedError) {
      trace.noteError('per-hour model-call cap reached')
      return driveResume(
        state, scope, fresh, menu, trace, deps, hop, clock, 'rate_cap',
        error.attemptsStarted > 0,
      )
    }
    return driveResume(
      state, scope, fresh, menu, trace, deps, hop, clock, 'provider_error', true,
    )
  }
  const output = interpretAutonomousOutput(reply.text, reply.toolCalls, menu)
  trace.llmCall({ ...reply.meta }, {
    ...(output.kind === 'malformed'
      ? { outcome: 'malformed_generation', error: output.error }
      : {}),
    promptLayers: generation.layers,
    messages: generation.messages,
    rawResponse: reply.rawResponse,
    responseText: safeJson({ text: reply.text, tool_calls: reply.toolCalls }),
  })

  if (output.kind === 'rejected_action') {
    const decision = resumedDecision(state, hop, clock, {
      description: output.sentence,
      usedLlm: true,
    })
    trace.decision('rejected_action', { usedLlm: true, reason: output.sentence })
    return complete(ended(output.sentence, reply.meta.provider), decision)
  }
  if (output.kind === 'malformed') {
    const decision = resumedDecision(state, hop, clock, {
      source: 'malformed_generation',
      usedLlm: true,
    })
    trace.decision('error', { usedLlm: true, error: output.error })
    return complete({ ...ended('', reply.meta.provider), decision: 'error' }, decision)
  }
  if (output.kind === 'noop') {
    if (hasCriticalNeed(fresh.context, state.policy.criticalNeed)) {
      return driveResume(
        state, scope, fresh, menu, trace, deps, hop, clock, 'critical_noop', true,
        output.sentence,
      )
    }
    const decision = resumedDecision(state, hop, clock, {
      description: output.sentence,
      usedLlm: true,
    })
    trace.decision('noop', {
      usedLlm: true,
      reason: output.sentence,
    })
    return complete(ended(output.sentence, reply.meta.provider), decision)
  }

  const call = toCall(output.call)
  const label = labelForCall(call, menu)
  const pending = await dispatch(state, scope, trace, deps, call, label, hop, clock, true, 'act')
  if (pending.kind === 'no_lease') {
    return complete(ended(output.sentence, reply.meta.provider), pending.decision)
  }
  return {
    ...pending.plan,
    outcome: {
      reply: output.sentence,
      provider: reply.meta.provider,
      toolCalls: [call],
      decision: 'act',
    },
  }
}

async function driveResume(
  state: AgentState,
  scope: Scope,
  fresh: FreshState,
  menu: AvailableAction[],
  trace: DecisionTrace,
  deps: ResumeDeps,
  hop: number,
  clock: SimClock,
  cause: SurvivalFallbackCause,
  usedLlm = false,
  detail?: string,
): Promise<ResumeExecution> {
  const outcome = survivalFallbackOutcome(cause)
  const causeDetail = survivalFallbackDetail(cause, detail)
  trace.noteError(causeDetail)
  const top = bestAction(menu, fresh.context, {
    threshold: state.policy.actThreshold,
    comfort: state.policy.comfortNeed,
    critical: state.policy.criticalNeed,
    recentIds: await deps.ports.recentActionIds(scope),
    extraBlocked: state.policy.blockedTools,
  })
  if (top === null) {
    const decision = resumedDecision(state, hop, clock, {
      source: 'fallback_no_actions',
      usedLlm,
    })
    trace.decision('no_actions', { usedLlm, error: causeDetail })
    return complete(ended(), decision)
  }
  if (await deps.ports.consecutiveSameAction(scope, top.id) >= state.policy.maxConsecutive) {
    const decision = resumedDecision(state, hop, clock, {
      actionHash: top.id,
      actionLabel: top.label,
      usedLlm,
    })
    trace.decision('loop_guard', {
      usedLlm,
      actionId: top.id,
      actionLabel: top.label,
      error: causeDetail,
    })
    return complete(ended(), decision)
  }

  const call = createActDispatch(top.id, '', false)
  const pending = await dispatch(
    state, scope, trace, deps, call, top.label, hop, clock, usedLlm, outcome,
  )
  if (pending.kind === 'no_lease') return complete(ended(), pending.decision)
  return {
    ...pending.plan,
    outcome: {
      reply: '',
      provider: 'drive',
      toolCalls: [call],
      decision: 'act',
    },
  }
}

interface DispatchPlan {
  nextState: AgentState
  decision: OperationalDecision
}

type DispatchResult =
  | { kind: 'dispatch'; plan: DispatchPlan }
  | { kind: 'no_lease'; decision: OperationalDecision }

async function dispatch(
  state: AgentState,
  scope: Scope,
  trace: DecisionTrace,
  deps: ResumeDeps,
  call: ActDispatch,
  label: string,
  hop: number,
  clock: SimClock,
  usedLlm: boolean,
  outcome: 'act' | 'drive' | 'budget',
): Promise<DispatchResult> {
  const actionId = String(call.args['action_id'] ?? '')
  const reason = typeof call.args['reason'] === 'string' ? call.args['reason'].trim() || null : null
  if (!await deps.ports.renewLease(scope, state.requestId, state.leaseTtlSeconds)) {
    trace.decision('no_lease', { usedLlm, error: 'lease expired before dispatch' })
    return {
      kind: 'no_lease',
      decision: resumedDecision(state, hop, clock, {
        source: 'no_lease',
        usedLlm,
      }),
    }
  }
  const next = stateForDispatch(state, trace, call, label, hop, clock)
  trace.toolCall(call.name, call.args, { dispatchId: call.id })
  trace.decision(outcome, {
    usedLlm,
    actionId,
    actionLabel: label || null,
    reason,
  })
  return {
    kind: 'dispatch',
    plan: {
      nextState: next,
      decision: resumedDecision(state, hop, clock, {
        dispatchId: call.id,
        actionHash: actionId,
        actionLabel: label || null,
        description: reason,
        usedLlm,
      }),
    },
  }
}

function stateForDispatch(
  state: AgentState,
  trace: DecisionTrace,
  call: ActDispatch,
  label: string,
  hop: number,
  clock: SimClock,
): AgentState {
  return {
    ...state,
    pendingToolCalls: [{ ...call, label, decisionUid: trace.decisionUid }],
    resumeAfterResult: true,
    record: {
      ...state.record,
      clock,
      decisionUid: trace.decisionUid,
      sessionId: trace.sessionId,
    },
    hop,
  }
}

interface FreshState {
  actions: AvailableAction[]
  context: TraceSimContext
  actionsHealth: { status: 'ready' | 'partial' | 'unavailable'; reasons: string[] }
  actionStatus: ModelActionStatus
}

/** The `act` result decides idleness; an instant reflection write cannot preempt a busy act. */
function freshStateForAct(
  state: AgentState,
  results: CurrentToolResults,
): FreshState | null {
  const act = state.pendingToolCalls.find((call) => call.name === 'act')
  if (act === undefined) return null
  const result = results[act.id]
  if (result === undefined || !('available_actions' in result)) return null
  return {
    actions: result.available_actions,
    context: result.sim_context,
    actionsHealth: result.available_actions_health,
    actionStatus: result.status,
  }
}

function resumeTrace(
  state: AgentState,
  fresh: FreshState,
  raw: AvailableAction[],
  ranked: AvailableAction[],
  clock: SimClock,
  recorder: Recorder,
): DecisionTrace {
  const body = {
    event_id: `${state.requestId}:${state.hop + 1}`,
    type: 'action_result',
    scope: { player_id: state.scope.playerId, sim_id: state.scope.simId },
    game_time: {
      sim_day: clock.simDay,
      sim_hour: clock.simHour,
      abs_ticks: clock.absTicks,
    },
    on_lot: fresh.context.on_lot,
    game_speed: fresh.context.world.game_speed,
    urgent: false,
    payload: {},
    sim_context: fresh.context,
    available_actions: fresh.actions,
    available_actions_health: fresh.actionsHealth,
  } satisfies TraceBody
  const trace = new DecisionTrace(recorder, body, { sessionId: state.record.sessionId })
  trace.setRunIdentity(state.record.runIdentity)
  trace.begin()
  trace.menu({
    offered: raw.length,
    blocked: countBlocked(raw, state.policy.blockedTools),
    ranked: ranked.length,
  })
  return trace
}

function recordResults(
  state: AgentState,
  results: CurrentToolResults,
  clock: SimClock,
  recorder: Recorder,
): void {
  if (!recorder.enabled) return
  for (const call of state.pendingToolCalls) {
    const payload = results[call.id]!
    try {
      recorder.emit(toolCallRecord({
        decisionUid: call.decisionUid,
        requestId: state.requestId,
        dispatchId: call.id,
        phase: 'result',
        revision: 0,
        name: call.name,
        args: call.args,
        status: payload.status,
        result: payload,
        error: null,
        latencyMs: 0,
        playerId: state.scope.playerId,
        simId: state.scope.simId,
        sessionId: state.record.sessionId,
        clock,
        runIdentity: state.record.runIdentity,
      }))
    } catch {
      // Research recording is never allowed to change result settlement or resumed play.
    }
  }
}

function toCall(
  call: { id?: string; args?: Record<string, unknown> },
): ActDispatch {
  const actionId = String(call.args?.['action_id'] ?? '')
  const reason = String(call.args?.['reason'] ?? '').trim()
  return createActDispatch(actionId, reason, false)
}

function labelForCall(call: ActDispatch, menu: AvailableAction[]): string {
  const actionId = String(call.args['action_id'] ?? '')
  return menu.find((item) => item.id === actionId)?.label ?? ''
}

function resumedDecision(
  state: AgentState,
  hop: number,
  clock: SimClock,
  fields: OperationalDecision,
): OperationalDecision {
  return {
    eventId: `${state.requestId}:${hop}`,
    trigger: 'action_result',
    causedBy: state.pendingToolCalls.find((call) => call.name === 'act')?.id ?? null,
    ...clockFields(clock),
    ...fields,
  }
}

function clockFields(
  clock: SimClock,
): Pick<OperationalDecision, 'absTicks' | 'simDay' | 'simHour'> {
  return {
    absTicks: clock.absTicks,
    simDay: clock.simDay,
    simHour: clock.simHour,
  }
}

function resumedClock(state: AgentState, results: CurrentToolResults): SimClock {
  const act = state.pendingToolCalls.find((call) => call.name === 'act')
  if (act === undefined) return state.record.clock
  const result = results[act.id]
  if (result === undefined || !('sim_context' in result)) return state.record.clock
  const world = result.sim_context.world
  const hour = world.sim_time === null ? null : Number.parseInt(world.sim_time.slice(0, 2), 10)
  return {
    simDay: world.day ?? state.record.clock.simDay,
    simHour: hour ?? state.record.clock.simHour,
    absTicks: world.abs_ticks ?? state.record.clock.absTicks,
  }
}

async function release(deps: ResumeDeps, scope: Scope, requestId: string): Promise<void> {
  try {
    await deps.ports.releaseLease(scope, requestId)
  } catch (error) {
    console.error('[agent] failed to release lease', error)
  }
}

async function releasePendingClaim(deps: ResumeDeps, claim: PendingClaim): Promise<void> {
  try {
    await deps.ports.releaseParkedClaim(claim)
  } catch (error) {
    console.error('[agent] failed to release pending claim', error)
  }
}

function receiptFor(json: string | null | undefined, key: string): ResumeOutcome | null {
  if (!json) return null
  try {
    const value = JSON.parse(json) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const parsed = resumeOutcomeSchema.safeParse((value as Record<string, unknown>)[key])
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function resultFingerprint(results: Record<string, unknown>): string {
  const canonical = canonicalJson(results)
  const body = JSON.stringify(canonical)
  if (body === undefined) throw new Error('result envelope is not JSON')
  return createHash('sha256').update(body).digest('hex')
}

function canonicalJson(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite result number')
    return value
  }
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item === undefined) throw new Error('undefined result value')
      out[key] = canonicalJson(item)
    }
    return out
  }
  throw new Error('result envelope contains a non-JSON value')
}

function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? null
  } catch {
    return null
  }
}

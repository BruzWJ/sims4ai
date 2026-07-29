import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { z } from 'zod'

import type { Db } from '../../../packages/db/index'
import {
  commitSoulWorkInTransaction,
  completeIngress,
  consecutiveSameAction,
  recentActionIds,
  recordTurnInTransaction,
  releaseLease,
  type DecisionRecord as OperationalDecision,
  type ExecutionFence,
  type IngressSettlement,
  type SoulWorkCommit,
  type Scope,
  type TurnRecord,
} from '../../../packages/db/index'
import {
  actDispatchSchema,
  type AvailableActions,
  type ActDispatch,
} from './actions'
import {
  hasAtMostOneAspirationCall,
  setAspirationDispatchSchema,
} from './aspiration'
import { providerCredential, type Tenant } from './auth'
import { decideBodyTurn, Faults, type BodyDecisionPorts } from './body-decision'
import {
  bodyStateSchema,
  createWireResponse,
  hasAtMostOneBodyCall,
  wireToolResultSchema,
  wireResponseSchema,
  type WireToolResult,
  type WireResponse,
} from './dispatch'
import { defaultOperationalGenerationPorts } from './generation-admission'
import { lifeAsTurns, loadRecentLife, type LifeEntry } from './recent-life'
import type { RequestDeadline } from './request-deadline'
import {
  nullableAbsTicksSchema,
  simClockSchema,
  type SimClock,
} from './sim-clock'
import {
  simContextSchema,
  simClockFromContext,
  wireCaptureSequenceSchema,
  wirePlayerIdSchema,
  wireSimIdSchema,
  wireUuidSchema,
  type SimContext,
} from './wire'

const parkedActionCallSchema = actDispatchSchema.extend({
  label: z.string(),
})
const parkedToolCallSchema = z.union([
  parkedActionCallSchema,
  setAspirationDispatchSchema.extend({
    label: z.string(),
    jobId: z.string().uuid(),
  }),
])
type CurrentToolResult = WireToolResult
type CurrentToolResults = Record<string, CurrentToolResult>
type CurrentToolStatus = CurrentToolResult['status']

export const toolResultEnvelopeSchema = z.strictObject({
  control_epoch: z.number().int().nonnegative(),
  results: z.record(wireUuidSchema, z.record(z.string(), z.unknown())),
  /**
   * The next choices, present exactly when the pick left the Sim free to choose again — which a
   * pick that dispatched nothing (a sub-menu opened, an instant or failed action) does even while
   * an earlier action still runs. So the context here is the live one, busy or idle, and a busy one
   * is what tells the resumed act to preempt.
   */
  idle_state: z
    .strictObject({
      sim_context: simContextSchema,
      ...bodyStateSchema.shape,
    })
    .nullable(),
})
export type ToolResultEnvelope = z.infer<typeof toolResultEnvelopeSchema>
interface CurrentToolResultEnvelope extends Omit<ToolResultEnvelope, 'results'> {
  results: CurrentToolResults
}

interface InvalidToolResult {
  dispatchId: string
  toolName: AgentState['pendingToolCalls'][number]['name']
}

type ValidatedToolResults =
  { ok: true; results: CurrentToolResults }
  | ({ ok: false } & InvalidToolResult)

/** Everything needed to authorize, record, and resume a dispatch after a process restart. */
export const agentStateSchema = z.object({
  requestId: wireUuidSchema,
  controlEpoch: z.number().int().nonnegative(),
  captureSessionId: wireUuidSchema,
  captureSequence: wireCaptureSequenceSchema,
  userId: z.string(),
  scope: z.strictObject({ playerId: wirePlayerIdSchema, simId: wireSimIdSchema }),
  provider: z.string(),
  model: z.string(),
  credentialKey: z.string(),
  baseUrl: z.string().nullable(),
  maxTokens: z.number(),
  leaseTtlSeconds: z.number(),
  dispatchedAtMs: z.number().int().nonnegative(),
  pendingToolCalls: z.array(parkedToolCallSchema).min(1).refine(
    (calls) => new Set(calls.map((call) => call.id)).size === calls.length,
    'pending tool call ids must be unique',
  )
      .refine(hasAtMostOneBodyCall, 'at most one pending body tool call is allowed')
      .refine(hasAtMostOneAspirationCall, 'at most one pending aspiration tool call is allowed'),
  // The lived past is NOT parked. It is re-read from the ledger on resume against the same
  // window bounds, so parking a copy only risked the two disagreeing — and the copy was never
  // read by anything.
  prompt: z.object({
    soul: z.string(),
    memories: z.string(),
    sinceAbsTicks: nullableAbsTicksSchema,
    sinceDecisionId: z.number().nullable(),
  }).strict(),
  policy: z.object({
    comfortNeed: z.number(),
    criticalNeed: z.number(),
    maxConsecutive: z.number(),
    maxLlmCallsPerHour: z.number(),
    budgetUsd: z.string().nullable(),
    blockedTools: z.array(z.string()),
  }).strict(),
  record: z.object({
    clock: simClockSchema,
    /** The run this turn started under; a resumed decision must land in it, not in a newer one. */
    runId: wireUuidSchema,
  }).strict(),
  hop: z.number().int().nonnegative(),
}).strict()

export type AgentState = z.infer<typeof agentStateSchema>
export type NewAgentState = z.input<typeof agentStateSchema>
export const MAX_TOOL_HOPS = 4
const PENDING_CLAIM_TTL_SECONDS = 600

/** Everything the resumed turn adds to the record; the run comes off the parked state. */
export type TurnDraft = Omit<TurnRecord, 'runId'>

const executionFence = (state: AgentState): ExecutionFence => ({
  scope: [state.scope.playerId, state.scope.simId],
  controlEpoch: state.controlEpoch,
  captureSessionId: state.captureSessionId,
  captureSequence: state.captureSequence,
  requestId: state.requestId,
})

/** Validate every dispatch against the one neutral tool-result wire contract. */
export function validateToolResults(
  state: AgentState,
  raw: Record<string, unknown>,
  idleState?: ToolResultEnvelope['idle_state'],
): ValidatedToolResults {
  if (idleState !== undefined && idleState !== null
      && idleState.sim_context.sim_id !== state.scope.simId) {
    const call = state.pendingToolCalls[0]!
    return { ok: false, dispatchId: call.id, toolName: call.name }
  }
  const results: CurrentToolResults = {}
  for (const call of state.pendingToolCalls) {
    const parsed = wireToolResultSchema.safeParse(raw[call.id])
    if (!parsed.success) {
      return { ok: false, dispatchId: call.id, toolName: call.name }
    }
    results[call.id] = parsed.data
  }
  return { ok: true, results }
}

export type ResumeOutcome = WireResponse

export interface PendingClaim {
  requestId: string
  userId: string
  scope: Scope
  controlEpoch: number
  token: string
  version: number
  receiptKey: string
  current: boolean
  state: AgentState
}

type PendingClaimResult =
  | { kind: 'claimed'
      claim: PendingClaim
      envelope: CurrentToolResultEnvelope
    }
  | { kind: 'replay'; outcome: ResumeOutcome }
  | { kind: 'revoked'; scope: Scope }
  | { kind: 'forbidden' }
  | { kind: 'busy' }
  | { kind: 'absent' }
  | { kind: 'incomplete'; expected: string[]; received: string[] }
  | ({ kind: 'invalid' } & InvalidToolResult)

type ResumeTurnResult =
  | { kind: 'settled' | 'replay'; outcome: ResumeOutcome }
  | { kind: 'revoked'; outcome: ResumeOutcome }
  | { kind: 'forbidden' }
  | { kind: 'busy' }
  | { kind: 'absent' }
  | { kind: 'incomplete'; expected: string[]; received: string[] }
  | ({ kind: 'invalid' } & InvalidToolResult)

export async function parkTurn(
  db: Db,
  state: NewAgentState,
  turn?: TurnDraft,
  ingress?: IngressSettlement,
  soulWork?: SoulWorkCommit,
): Promise<boolean> {
  try {
    const parsed = agentStateSchema.parse(state)
    const fence = executionFence(parsed)
    if (soulWork !== undefined
        && (soulWork.reservation.fence.scope[0] !== fence.scope[0]
          || soulWork.reservation.fence.scope[1] !== fence.scope[1]
          || soulWork.reservation.fence.controlEpoch !== fence.controlEpoch
          || soulWork.reservation.fence.captureSessionId !== fence.captureSessionId
          || soulWork.reservation.fence.captureSequence !== fence.captureSequence
          || soulWork.reservation.fence.requestId !== fence.requestId)) {
      throw new Error('soul work execution does not match the pending turn')
    }
    if (ingress !== undefined
        && (ingress.claim.requestId !== fence.requestId
          || ingress.claim.controlEpoch !== fence.controlEpoch
          || ingress.claim.captureSessionId !== fence.captureSessionId
          || ingress.claim.captureSequence !== fence.captureSequence)) {
      throw new Error('ingress execution does not match the pending turn')
    }
    const stateJson = JSON.stringify(parsed)
    const parked = await db.transaction(async (tx) => {
      const current = await tx.execute(sql`
        SELECT 1 FROM sim
        WHERE user_id = ${parsed.userId}
          AND player_id = ${parsed.scope.playerId} AND sim_id = ${parsed.scope.simId}
          AND status = 'enabled' AND control_epoch = ${parsed.controlEpoch}
          AND admitted_capture_session_id = ${parsed.captureSessionId}::uuid
          AND admitted_capture_sequence = ${parsed.captureSequence}::bigint
          AND admitted_request_id = ${parsed.requestId}
        FOR UPDATE`)
      if (current.length === 0) return false
      // Tenant, Sim, epoch and capture position are all one foreign key away in `mod_request`,
      // which the claimed ingress already wrote.
      const rows = await tx.execute(sql`
        INSERT INTO parked_turn (request_id, state_json)
        VALUES (${parsed.requestId}, ${stateJson})
        ON CONFLICT (request_id) DO NOTHING
        RETURNING 1`)
      // This exact untouched state can only exist because an earlier attempt COMMITTED — and it
      // committed the record with it. Re-recording would mint a second `game_event` for one turn.
      const replay = rows.length === 0
      if (replay) {
        const exact = await tx.execute(sql`
          SELECT 1 FROM parked_turn
          WHERE request_id = ${parsed.requestId}
            AND state_json = ${stateJson} AND receipts_json = '{}'
            AND version = 0 AND claim_token IS NULL AND claimed_at IS NULL
          FOR UPDATE`)
        if (exact.length === 0) return false
      }
      if (
        !replay && soulWork !== undefined &&
        !(await commitSoulWorkInTransaction(
          tx,
          soulWork.reservation,
          soulWork.soul,
        ))
      ) {
        throw new Error('soul work settlement was not acknowledged')
      }
      if (!replay && turn !== undefined) {
        await recordTurnInTransaction(tx, fence, { ...turn, runId: parsed.record.runId })
      }
      if (ingress !== undefined && !(await completeIngress(tx, ingress.claim, ingress.response))) {
        throw new Error('ingress receipt settlement was not acknowledged')
      }
      return true
    })
    return parked
  } catch (error) {
    console.error('[agent] failed to park turn', error)
    return false
  }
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
  envelope: ToolResultEnvelope,
): Promise<PendingClaimResult> {
  const receiptKey = dispatchReceiptKey(envelope.results)
  return db.transaction(async (tx) => {
    // Discover the scope without a row lock, then acquire every operational lock in the canonical
    // sim → parked_turn order shared by status changes, parking, and settlement.
    const owners = await tx.execute(sql`
      SELECT driven.user_id, request.player_id, request.sim_id
      FROM parked_turn AS parked
      JOIN mod_request AS request ON request.request_id = parked.request_id
      JOIN sim AS driven
        ON driven.player_id = request.player_id AND driven.sim_id = request.sim_id
      WHERE parked.request_id = ${requestId}
      LIMIT 1`) as {
      user_id: string
      player_id: string
      sim_id: string
    }[]
    const owner = owners[0]
    if (owner === undefined) return { kind: 'absent' as const }
    if (owner.user_id !== userId) return { kind: 'forbidden' as const }
    const scope = [owner.player_id, owner.sim_id] as Scope

    const controls = await tx.execute(sql`
      SELECT status, control_epoch,
             admitted_capture_session_id::text, admitted_capture_sequence::text,
             admitted_request_id
      FROM sim
      WHERE user_id = ${userId}
        AND player_id = ${scope[0]} AND sim_id = ${scope[1]}
      FOR SHARE`) as {
      status: string
      control_epoch: number | string
      admitted_capture_session_id: string | null
      admitted_capture_sequence: string | null
      admitted_request_id: string | null
    }[]
    const control = controls[0]
    if (control === undefined || control.status !== 'enabled'
        || envelope.control_epoch !== Number(control.control_epoch)) {
      return { kind: 'revoked' as const, scope }
    }

    const rows = await tx.execute(sql`
      SELECT request.control_epoch,
             request.capture_session_id::text, request.capture_sequence::text,
             parked.state_json, parked.receipts_json, parked.version
      FROM parked_turn AS parked
      JOIN mod_request AS request ON request.request_id = parked.request_id
      WHERE parked.request_id = ${requestId}
        AND request.player_id = ${scope[0]} AND request.sim_id = ${scope[1]}
      FOR UPDATE OF parked`) as {
      control_epoch: number | string
      capture_session_id: string
      capture_sequence: string
      state_json: string | null
      receipts_json: string
      version: number
    }[]
    const row = rows[0]
    if (row === undefined) return { kind: 'revoked' as const, scope }
    const controlEpoch = Number(row.control_epoch)
    if (Number(control.control_epoch) !== controlEpoch) {
      return { kind: 'revoked' as const, scope }
    }
    const current = control.admitted_capture_session_id === row.capture_session_id
      && control.admitted_capture_sequence === row.capture_sequence
      && control.admitted_request_id === requestId

    const replay = receiptFor(row.receipts_json, receiptKey)
    if (replay !== null) {
      return {
        kind: 'replay' as const,
        outcome: current || replay.tool_calls.length === 0
          ? replay
          : createWireResponse(requestId, 'noop'),
      }
    }

    const state = parseAgentState(row.state_json)
    if (state === null) return { kind: 'absent' as const }
    if (state.controlEpoch !== controlEpoch
        || state.captureSessionId !== row.capture_session_id
        || state.captureSequence !== row.capture_sequence
        || state.userId !== userId
        || state.scope.playerId !== scope[0]
        || state.scope.simId !== scope[1]) {
      return { kind: 'revoked' as const, scope }
    }
    const expected = state.pendingToolCalls.map((call) => call.id).sort()
    const received = Object.keys(envelope.results).sort()
    if (expected.length !== received.length
        || expected.some((id, index) => id !== received[index])) {
      return { kind: 'incomplete' as const, expected, received }
    }
    const validated = validateToolResults(state, envelope.results, envelope.idle_state)
    if (!validated.ok) {
      return {
        kind: 'invalid' as const,
        dispatchId: validated.dispatchId,
        toolName: validated.toolName,
      }
    }

    const token = randomUUID()
    const claimTtl = Math.max(PENDING_CLAIM_TTL_SECONDS, state.leaseTtlSeconds + 30)
    // One statement: taking a live claim and taking an expired one are the same decision, and
    // splitting it into a read and a write lets two workers both observe "free".
    const claimed = await tx.execute(sql`
      UPDATE parked_turn SET claim_token = ${token}::uuid, claimed_at = now()
      WHERE request_id = ${requestId} AND version = ${Number(row.version)}
        AND state_json IS NOT NULL
        AND (claim_token IS NULL OR claimed_at <= now() - make_interval(secs => ${claimTtl}))
      RETURNING 1`)
    if (claimed.length !== 1) return { kind: 'busy' as const }

    for (const call of state.pendingToolCalls) {
      const { status } = validated.results[call.id]!
      const target = sql`
        WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
          AND dispatch_id = ${call.id}::uuid AND status IS NULL`
      // A drill-down dispatched nothing — it only surfaced the pick's own choices. The turn keeps
      // the Sim's stated intent, but must never settle as a completed act with the parent's label.
      await tx.execute(status === 'opened'
        ? sql`UPDATE decision SET action_id = NULL, action_label = NULL ${target}`
        : sql`UPDATE decision SET status = ${status} ${target}`)
    }
    return {
      kind: 'claimed' as const,
      claim: {
        requestId,
        userId,
        scope,
        controlEpoch,
        token,
        version: Number(row.version),
        receiptKey,
        current,
        state,
      },
      envelope: {
        control_epoch: envelope.control_epoch,
        results: validated.results,
        idle_state: envelope.idle_state,
      },
    }
  })
}

/** Atomically persist the next hop (or completion) and the exact response replay receipt. */
export async function settleParkedTurn(
  db: Db,
  claim: PendingClaim,
  nextState: AgentState | null,
  outcome: ResumeOutcome,
  decision: OperationalDecision | null,
  attemptIds: readonly string[] = [],
): Promise<ResumeOutcome | null> {
  const parsedOutcome = wireResponseSchema.parse(outcome)
  const parsedNext = nextState === null ? null : agentStateSchema.parse(nextState)
  if (
    parsedNext !== null &&
    (parsedNext.requestId !== claim.requestId ||
      parsedNext.userId !== claim.userId ||
      parsedNext.scope.playerId !== claim.scope[0] ||
      parsedNext.scope.simId !== claim.scope[1] ||
      parsedNext.controlEpoch !== claim.controlEpoch ||
      parsedNext.captureSessionId !== claim.state.captureSessionId ||
      parsedNext.captureSequence !== claim.state.captureSequence)
  ) {
    throw new Error('settled turn changed durable ownership or scope')
  }
  const scope = claim.scope
  return db.transaction(async (tx) => {
    const controls = await tx.execute(sql`
      SELECT admitted_capture_session_id::text, admitted_capture_sequence::text,
             admitted_request_id
      FROM sim
      WHERE user_id = ${claim.userId}
        AND player_id = ${scope[0]} AND sim_id = ${scope[1]}
        AND status = 'enabled' AND control_epoch = ${claim.controlEpoch}
      FOR UPDATE`) as {
      admitted_capture_session_id: string | null
      admitted_capture_sequence: string | null
      admitted_request_id: string | null
    }[]
    const control = controls[0]
    if (control === undefined) return null
    const current = control.admitted_capture_session_id === claim.state.captureSessionId
      && control.admitted_capture_sequence === claim.state.captureSequence
      && control.admitted_request_id === claim.requestId
    const storedOutcome = current
      ? parsedOutcome
      : createWireResponse(claim.requestId, 'noop')
    const storedNext = current ? parsedNext : null
    const nextJson = storedNext === null ? null : JSON.stringify(storedNext)
    const receiptJson = JSON.stringify(storedOutcome)
    const settled = await tx.execute(sql`
      UPDATE parked_turn SET
        state_json = ${nextJson},
        receipts_json = (
          receipts_json::jsonb
          || jsonb_build_object(${claim.receiptKey}::text, ${receiptJson}::jsonb)
        )::text,
        version = version + 1,
        claim_token = NULL,
        claimed_at = NULL
      WHERE request_id = ${claim.requestId}
        AND version = ${claim.version}
        AND claim_token = ${claim.token}::uuid
      RETURNING 1`)
    if (settled.length === 0) return null
    if (current && decision !== null) {
      await recordTurnInTransaction(tx, executionFence(claim.state), {
        runId: claim.state.record.runId,
        // A resumed turn answers no fresh event; it is another entry against the same run.
        decisions: [{
          ...decision,
          idempotencyKey: `resume:${claim.requestId}:${claim.receiptKey}`,
        }],
        attemptIds,
      })
    }
    return storedOutcome
  })
}

export async function releaseParkedClaim(db: Db, claim: PendingClaim): Promise<void> {
  await db.execute(sql`
    UPDATE parked_turn SET claim_token = NULL, claimed_at = NULL
    WHERE request_id = ${claim.requestId}
      AND version = ${claim.version}
      AND claim_token = ${claim.token}::uuid`)
}

/** Read the exact result receipt after an ambiguous settlement attempt. */
export async function parkedReceipt(db: Db, claim: PendingClaim): Promise<ResumeOutcome | null> {
  const rows = await db.execute(sql`
    SELECT parked.receipts_json,
           driven.admitted_capture_session_id::text,
           driven.admitted_capture_sequence::text,
           driven.admitted_request_id
    FROM parked_turn AS parked
    JOIN mod_request AS request ON request.request_id = parked.request_id
    JOIN sim AS driven
      ON driven.player_id = request.player_id AND driven.sim_id = request.sim_id
    WHERE parked.request_id = ${claim.requestId}
      AND driven.user_id = ${claim.userId}
      AND request.player_id = ${claim.scope[0]} AND request.sim_id = ${claim.scope[1]}
      AND request.control_epoch = ${claim.controlEpoch}
      AND driven.status = 'enabled' AND driven.control_epoch = request.control_epoch
    LIMIT 1`) as {
    receipts_json: string
    admitted_capture_session_id: string | null
    admitted_capture_sequence: string | null
    admitted_request_id: string | null
  }[]
  const row = rows[0]
  const receipt = receiptFor(row?.receipts_json, claim.receiptKey)
  if (receipt === null || row === undefined) return null
  const current = row.admitted_capture_session_id === claim.state.captureSessionId
    && row.admitted_capture_sequence === claim.state.captureSequence
    && row.admitted_request_id === claim.requestId
  return current || receipt.tool_calls.length === 0
    ? receipt
    : createWireResponse(claim.requestId, 'noop')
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

export interface ResumePorts extends BodyDecisionPorts {
  claimParked(
    requestId: string,
    userId: string,
    envelope: ToolResultEnvelope,
  ): Promise<PendingClaimResult>
  settleParked(
    claim: PendingClaim,
    nextState: AgentState | null,
    outcome: ResumeOutcome,
    decision: OperationalDecision | null,
    attemptIds: readonly string[],
  ): Promise<ResumeOutcome | null>
  releaseParkedClaim(claim: PendingClaim): Promise<void>
  parkedReceipt(claim: PendingClaim): Promise<ResumeOutcome | null>
  providerCredential(key: string): Promise<string | null>
  recentLife(
    scope: Scope,
    opts: {
      upToAbsTicks: number | null
      sinceAbsTicks: number | null
      afterDecisionId: number | null
    },
  ): Promise<LifeEntry[]>
  releaseLease(fence: ExecutionFence): Promise<void>
}

export function defaultResumePorts(db: Db, tenant: Tenant): ResumePorts {
  return {
    ...defaultOperationalGenerationPorts(db),
    claimParked: (requestId, userId, envelope) => claimParkedTurn(db, requestId, userId, envelope),
    settleParked: (claim, nextState, outcome, decision, attemptIds) =>
      settleParkedTurn(db, claim, nextState, outcome, decision, attemptIds),
    releaseParkedClaim: (claim) => releaseParkedClaim(db, claim),
    parkedReceipt: (claim) => parkedReceipt(db, claim),
    providerCredential: (key) => providerCredential(db, tenant, key),
    recentLife: (scope, opts) => loadRecentLife(db, { playerId: scope[0], simId: scope[1] }, opts),
    recentActionIds: (scope) => recentActionIds(db, scope),
    consecutiveSameAction: (scope, actionId) => consecutiveSameAction(db, scope, actionId),
    releaseLease: (fence) => releaseLease(db, fence),
  }
}

export interface ResumeDeps {
  ports: ResumePorts
  tenant: Tenant
  deadline: RequestDeadline
}

const ended = (requestId: string, reply = '', provider = 'drive'): ResumeOutcome =>
  createWireResponse(requestId, 'noop', { reply, provider })

interface ResumeExecution {
  outcome: ResumeOutcome
  nextState: AgentState | null
  decision: OperationalDecision | null
}

const complete = (
  outcome: ResumeOutcome,
  decision: OperationalDecision | null = null,
): ResumeExecution => ({ outcome, nextState: null, decision })

export async function resumeTurn(
  requestId: string,
  envelope: ToolResultEnvelope,
  deps: ResumeDeps,
): Promise<ResumeTurnResult> {
  if (!requestId) return { kind: 'absent' }
  const claimed = await deps.ports.claimParked(requestId, deps.tenant.userId, envelope)
  if (claimed.kind === 'revoked') {
    return { kind: 'revoked', outcome: ended(requestId) }
  }
  if (claimed.kind === 'replay') {
    return { kind: 'replay', outcome: claimed.outcome }
  }
  if (claimed.kind !== 'claimed') return claimed

  const { claim, envelope: validatedEnvelope } = claimed
  const state = claim.state
  const scope: Scope = [state.scope.playerId, state.scope.simId]
  const clock = resumedClock(state, validatedEnvelope.idle_state)
  const attemptIds: string[] = []
  let execution: ResumeExecution
  if (claim.current) {
    try {
      execution = await runResume(state, scope, validatedEnvelope, clock, attemptIds, deps)
    } catch (error) {
      console.error('[agent] resume failed', error)
      await releasePendingClaim(deps, claim)
      throw error
    }
  } else {
    execution = complete(ended(requestId))
  }

  let settled: ResumeOutcome | null = null
  let settlementError: unknown = null
  try {
    settled = await deps.ports.settleParked(
      claim,
      execution.nextState,
      execution.outcome,
      execution.decision,
      attemptIds,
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
    if (replay !== null) {
      return { kind: 'replay', outcome: replay }
    }
    await releasePendingClaim(deps, claim)
    if (settlementError instanceof Error) throw settlementError
    return { kind: 'revoked', outcome: ended(requestId) }
  }
  if (settled.tool_calls.length === 0) {
    await release(deps, state)
  }
  return { kind: 'settled', outcome: settled }
}

async function runResume(
  state: AgentState,
  scope: Scope,
  envelope: CurrentToolResultEnvelope,
  clock: SimClock,
  attemptIds: string[],
  deps: ResumeDeps,
): Promise<ResumeExecution> {
  // A result without neutral idle state means the body is still busy. Reflection writes are
  // confirmations, not an invitation to start a second autonomous turn.
  const fresh = freshStateForBody(state, envelope)
  if (fresh === null) {
    // Only a dispatched interaction occupies the body, so only that one may say it started.
    const body = bodyCallOf(state)
    const label = body !== undefined && envelope.results[body.id]?.status === 'acted'
      ? body.label
      : ''
    return complete(ended(state.requestId, label ? `I start ${label.toLowerCase()}.` : ''))
  }

  const hop = state.hop + 1
  if (hop > MAX_TOOL_HOPS) {
    return complete(ended(state.requestId))
  }

  const faults = new Faults()
  const history = lifeAsTurns(await deps.ports.recentLife(scope, {
    upToAbsTicks: clock.absTicks,
    sinceAbsTicks: state.prompt.sinceAbsTicks,
    afterDecisionId: state.prompt.sinceDecisionId,
  }))
  const apiKey = await deps.ports.providerCredential(state.credentialKey)
  const choice = await decideBodyTurn({
    fence: {
      scope,
      controlEpoch: state.controlEpoch,
      captureSessionId: state.captureSessionId,
      captureSequence: state.captureSequence,
      requestId: state.requestId,
    },
    context: fresh.context,
    actions: fresh.actions,
    prompt: {
      soul: state.prompt.soul,
      memories: state.prompt.memories,
      history,
    },
    event: {
      kind: 'body_result',
      bodyLabel: bodyCallOf(state)?.label ?? 'that choice',
      status: fresh.bodyStatus,
    },
    provider: state.provider,
    model: state.model,
    apiKey,
    baseUrl: state.baseUrl,
    maxTokens: state.maxTokens,
    runId: state.record.runId,
    budgetUsd: state.policy.budgetUsd,
    deadline: deps.deadline,
    leaseTtlSeconds: state.leaseTtlSeconds,
    policy: state.policy,
    // A resume that ran nothing can arrive on a still-busy body; acting then must displace it.
    preempt: fresh.context.is_idle === false,
    unavailableDetail: 'resume: model or credential unavailable',
    onAttempt: (attemptId) => attemptIds.push(attemptId),
    noteError: faults.note,
    ports: deps.ports,
  })
  if (choice.kind === 'no_lease') {
    return complete(ended(state.requestId), resumedDecision(state, clock, {
      outcome: 'no_lease',
      error: faults.joined(choice.error),
    }))
  }
  if (choice.kind === 'terminal') {
    const decision = resumedDecision(state, clock, {
      outcome: choice.outcome,
      ...(choice.actionId === undefined ? {} : { actionId: choice.actionId }),
      ...(choice.actionLabel === undefined ? {} : { actionLabel: choice.actionLabel }),
      ...(choice.reply === '' ? {} : { description: choice.reply }),
      error: faults.joined(choice.error),
    })
    return complete(createWireResponse(state.requestId, choice.wireDecision, {
      reply: choice.reply,
      provider: choice.provider,
    }), decision)
  }

  const pending = await dispatch(
    state,
    faults,
    deps,
    choice.call,
    choice.label,
    hop,
    clock,
    choice.outcome,
    choice.error,
  )
  if (pending.kind === 'no_lease') {
    return complete(ended(state.requestId, choice.reply, choice.provider), pending.decision)
  }
  return {
    ...pending.plan,
    outcome: createWireResponse(
      state.requestId,
      'act',
      { reply: choice.reply, provider: choice.provider, toolCalls: [choice.call] },
    ),
  }
}

interface DispatchPlan {
  nextState: AgentState
  decision: OperationalDecision
}

type DispatchResult =
  { kind: 'dispatch'; plan: DispatchPlan } | { kind: 'no_lease'; decision: OperationalDecision }

async function dispatch(
  state: AgentState,
  faults: Faults,
  deps: ResumeDeps,
  call: ActDispatch,
  label: string,
  hop: number,
  clock: SimClock,
  outcome: 'act' | 'drive',
  error: string | undefined,
): Promise<DispatchResult> {
  if (!(await deps.ports.renewLease(
    executionFence(state),
    state.leaseTtlSeconds,
  ))) {
    return {
      kind: 'no_lease',
      decision: resumedDecision(state, clock, {
        outcome: 'no_lease',
        error: faults.joined('lease expired before dispatch'),
      }),
    }
  }
  return {
    kind: 'dispatch',
    plan: {
      nextState: stateForDispatch(state, call, label, hop, clock),
      decision: resumedDecision(state, clock, {
        outcome,
        dispatchId: call.id,
        actionId: call.args.action_id,
        actionLabel: label || null,
        description: call.args.reason.trim() || null,
        error: faults.joined(error),
      }),
    },
  }
}

function stateForDispatch(
  state: AgentState,
  call: ActDispatch,
  label: string,
  hop: number,
  clock: SimClock,
): AgentState {
  return {
    ...state,
    dispatchedAtMs: Date.now(),
    pendingToolCalls: [{ ...call, label }],
    record: { ...state.record, clock },
    hop,
  }
}

interface FreshState {
  actions: AvailableActions
  context: SimContext
  bodyStatus: CurrentToolStatus
}

function bodyCallOf(state: AgentState): AgentState['pendingToolCalls'][number] | undefined {
  return state.pendingToolCalls.find((call) => call.name === 'act')
}

/** Neutral continuation state is owned by the result envelope, not the action result. */
function freshStateForBody(
  state: AgentState,
  envelope: CurrentToolResultEnvelope,
): FreshState | null {
  const bodyCall = bodyCallOf(state)
  const idle = envelope.idle_state
  if (bodyCall === undefined || idle === null) return null
  const result = envelope.results[bodyCall.id]
  if (result === undefined) return null
  return {
    actions: idle.available_actions,
    context: idle.sim_context,
    bodyStatus: result.status,
  }
}

function resumedDecision(
  state: AgentState,
  clock: SimClock,
  fields: OperationalDecision,
): OperationalDecision {
  return {
    causedBy: bodyCallOf(state)?.id ?? null,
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

function resumedClock(state: AgentState, idleState: ToolResultEnvelope['idle_state']): SimClock {
  if (idleState === null) return state.record.clock
  const current = simClockFromContext(idleState.sim_context)
  return {
    simDay: current.simDay ?? state.record.clock.simDay,
    simHour: current.simHour ?? state.record.clock.simHour,
    absTicks: current.absTicks ?? state.record.clock.absTicks,
  }
}

async function release(
  deps: ResumeDeps,
  state: AgentState,
): Promise<void> {
  try {
    await deps.ports.releaseLease(executionFence(state))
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
    const parsed = wireResponseSchema.safeParse((value as Record<string, unknown>)[key])
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function dispatchReceiptKey(results: Record<string, unknown>): string {
  return JSON.stringify(Object.keys(results).sort())
}

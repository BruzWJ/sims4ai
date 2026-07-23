import { createHash } from 'node:crypto'

import { z } from 'zod'

import type { Db } from '../../../packages/db/index'
import {
  acquireLease,
  advanceStageAfterMemory,
  claim,
  commitMemoryWork,
  commitSoulWork,
  commitStageFinalPeriod,
  commitStageWork,
  consecutiveSameAction,
  ExecutionRevokedError,
  ingressExecutionFence,
  noteDecision,
  prepareSchedules,
  recentActionIds,
  recordModHealth,
  releaseLease,
  releaseScheduledWork,
  reserveScheduledWork,
  secondsSinceLastDecision,
  type DecisionRecord,
  type ExecutionFence,
  type IngressClaim,
  type IngressSettlement,
  type ReservedSchedules,
  type ScheduleReservation,
  type ScheduleState,
  type Scope,
  type SoulWorkCommit,
} from '../../../packages/db/index'
import { parkTurn as parkAgentTurn, type NewAgentState } from './agent'
import {
  buildSetAspirationTool,
  safeSetAspiration,
  type SetAspirationDispatch,
} from './aspiration'
import type { ActDispatch } from './actions'
import {
  providerCredential,
  type Tenant,
} from './auth'
import {
  decideBodyTurn,
  type BodyDecisionPolicy,
  type BodyDecisionPorts,
} from './body-decision'
import { getSim, type SimConfig } from './control'
import {
  bodyStateSchema,
  createWireResponse,
  type WireResponse,
  type WireDecision,
  type WireToolCall,
} from './dispatch'
import {
  LlmCapacityExhaustedError,
  type GenerateResult,
} from './llm'
import { memoryStageLabel, memoryStageOrdinal, MEMORY_STAGES, TEEN_ORDINAL } from './life-stage'
import {
  currentStageView,
  formatMemories,
  loadMemories,
  periodMemories,
  periodMemoriesForStage,
  STAGE_PHRASE,
  stageMemories,
  type MemoryRow,
} from './memories'
import {
  buildGeneration,
  capMemory,
  capSoul,
  type ModelFacingEvent,
  type GenerationSpec,
} from './prompts'
import { formatRecentLife, loadRecentLife, type LifeEntry } from './recent-life'
import type { DecisionOutcome, RunIdentity } from './recording/models'
import { DecisionTrace } from './recording/trace'
import { configDigest } from './recording/run'
import type { Recorder } from './recording/writer'
import type { RequestDeadline } from './request-deadline'
import {
  admitGeneration,
  defaultOperationalGenerationPorts,
  recordOperationalGeneration,
} from './generation-admission'
import {
  simClockFromContext,
  simContextSchema,
  wireCaptureIdentitySchema,
  wireScopeSchema,
  wireUuidSchema,
} from './wire'

const healthErrorSchema = z.object({
  stage: z.string(),
  message: z.string(),
  member: z.string().optional(),
}).strict()
const simpleComponentHealthSchema = z.object({
  installed: z.boolean(),
  healthy: z.boolean(),
  errors: z.array(z.string()),
}).strict()
const stateBusHealthSchema = z.object({
  zone_generation: z.number().int().nonnegative(),
  installed: z.boolean(),
  healthy: z.boolean(),
  required_members: z.array(z.string()),
  registered_members: z.array(z.string()),
  missing_members: z.array(z.string()),
  counters: z.object({
    handled: z.number().int().nonnegative(),
    emitted: z.number().int().nonnegative(),
    filtered: z.number().int().nonnegative(),
  }).strict(),
  errors: z.array(healthErrorSchema),
}).strict()
export const modHealthSchema = z.object({
  zone_generation: z.number().int().nonnegative(),
  active: z.boolean(),
  healthy: z.boolean(),
  components: z.object({
    world_hook: simpleComponentHealthSchema,
    state_bus: stateBusHealthSchema,
    heartbeat: simpleComponentHealthSchema,
  }).strict(),
  errors: z.array(healthErrorSchema),
  player_identity: z.object({
    healthy: z.boolean(),
    source: z.string().nullable(),
    path: z.string(),
    error: z.string().nullable(),
  }).strict(),
}).strict()

const operationalGameEventSchema = z.object({
  event_id: wireUuidSchema,
  type: z.string().min(1),
  dedupe_key: z.string().min(1).optional(),
  scope: wireScopeSchema,
  control_epoch: z.number().int().nonnegative(),
  ...wireCaptureIdentitySchema.shape,
  ts: z.number().finite(),
  urgent: z.boolean(),
  payload: z.record(z.string(), z.unknown()),
  sim_context: simContextSchema,
  ...bodyStateSchema.shape,
  mod_health: modHealthSchema,
}).strict().superRefine((event, context) => {
  if (event.scope.sim_id !== event.sim_context.sim_id) {
    context.addIssue({
      code: 'custom',
      path: ['sim_context', 'sim_id'],
      message: 'sim_context.sim_id must match scope.sim_id',
    })
  }
})
const noSimGameEventSchema = z.object({
  event_id: wireUuidSchema,
  type: z.string().min(1),
  dedupe_key: z.string().min(1).optional(),
  scope: wireScopeSchema.extend({ sim_id: z.literal('0') }),
  control_epoch: z.literal(0),
  ts: z.number().finite(),
  urgent: z.boolean(),
  payload: z.record(z.string(), z.unknown()),
  sim_context: simContextSchema.extend({ sim_id: z.literal('0') }),
  ...bodyStateSchema.shape,
  mod_health: modHealthSchema,
}).strict()

export const gameEventSchema = z.union([
  operationalGameEventSchema,
  noSimGameEventSchema,
])
export type OperationalGameEvent = z.infer<typeof operationalGameEventSchema>
export type NoSimGameEvent = z.infer<typeof noSimGameEventSchema>
export type GameEvent = z.infer<typeof gameEventSchema>

export type EventResponseBody = WireResponse

export interface ErrorResponseBody {
  error: { code: string; message: string; hint?: string; retryable?: boolean }
}

export interface DecideResult {
  status: number
  body: EventResponseBody | ErrorResponseBody
  provider: string | null
}

export function deriveDedupeKey(event: OperationalGameEvent): string {
  const clock = simClockFromContext(event.sim_context)
  const day = String(clock.simDay ?? '?')
  const hour = String(clock.simHour ?? '?')
  return `${event.type}:${event.scope.sim_id}:${day}:${hour}`
}

export interface DecideConfig extends BodyDecisionPolicy {
  leaseTtlSeconds: number
  dedupeTtlSeconds: number
  maxTokens: number
  baseUrl: string | null
  credentialKey: string | null
}

export const DEFAULT_CONFIG: DecideConfig = {
  comfortNeed: 55,
  criticalNeed: 20,
  maxConsecutive: 8,
  leaseTtlSeconds: 120,
  dedupeTtlSeconds: 90,
  maxLlmCallsPerHour: 40,
  maxTokens: 512,
  blockedTools: [],
  baseUrl: null,
  credentialKey: null,
}

export function resolveConfig(sim: SimConfig, base: Partial<DecideConfig> = {}): DecideConfig {
  const cfg = { ...DEFAULT_CONFIG, ...base }
  const p = sim.params
  const num = (key: string, fallback: number): number => {
    const value = p[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
  }
  return {
    comfortNeed: num('comfort_need', cfg.comfortNeed),
    criticalNeed: num('critical_need', cfg.criticalNeed),
    maxConsecutive: num('max_consecutive', cfg.maxConsecutive),
    leaseTtlSeconds: num('lease_ttl_s', cfg.leaseTtlSeconds),
    dedupeTtlSeconds: num('dedupe_ttl_s', cfg.dedupeTtlSeconds),
    maxLlmCallsPerHour: sim.maxLlmCallsPerHour ?? cfg.maxLlmCallsPerHour,
    maxTokens: num('max_tokens', cfg.maxTokens),
    blockedTools: Array.isArray(p['blocked_tools'])
      ? p['blocked_tools'].filter((value): value is string => typeof value === 'string')
      : cfg.blockedTools,
    baseUrl: typeof p['base_url'] === 'string' ? p['base_url'] : cfg.baseUrl,
    credentialKey:
      typeof p['credential_key'] === 'string' ? p['credential_key'] : cfg.credentialKey,
  }
}

export function credentialKeyFor(provider: string | null, override: string | null): string {
  if (override) return override
  if (!provider) return 'OPENROUTER_API_KEY'
  return `${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`
}

export interface DecidePorts extends BodyDecisionPorts {
  getSim(userId: string, scope: { playerId: string; simId: string }): Promise<SimConfig | null>
  providerCredential(tenant: Tenant, key: string): Promise<string | null>
  prepareSchedules(
    fence: ExecutionFence,
    nowTicks: number,
    observedStage: number | null,
  ): Promise<ScheduleState | null>
  reserveScheduledWork(
    fence: ExecutionFence,
    nowTicks: number,
    options: {
      memoryIntervalTicks: number
      soulIntervalTicks: number
      observedStage: number | null
      claimTtlSeconds: number
      aspirationStage: number
    },
  ): Promise<ReservedSchedules>
  releaseScheduledWork(reservation: ScheduleReservation): Promise<void>
  commitMemoryWork(
    reservation: ScheduleReservation,
    memory: { stage: string; body: string },
  ): Promise<boolean>
  commitSoulWork(reservation: ScheduleReservation, soul: string): Promise<boolean>
  commitStageFinalPeriod(
    reservation: ScheduleReservation,
    memory: { stage: string; body: string },
  ): Promise<ScheduleReservation | null>
  advanceStageAfterMemory(
    reservation: ScheduleReservation,
  ): Promise<ScheduleReservation | null>
  commitStageWork(
    reservation: ScheduleReservation,
    summary: { stage: string; body: string } | null,
  ): Promise<boolean>
  loadMemories(scope: Scope): Promise<MemoryRow[]>
  recordModHealth(
    fence: ExecutionFence,
    snapshot: Record<string, unknown>,
    healthy: boolean,
    absTicks: number | null,
  ): Promise<boolean>
  claim(
    dedupeKey: string,
    fence: ExecutionFence,
    ttlSeconds: number,
  ): Promise<'ok' | 'same_request' | 'duplicate' | 'revoked'>
  acquireLease(fence: ExecutionFence, ttlSeconds: number): Promise<boolean>
  releaseLease(fence: ExecutionFence): Promise<void>
  parkTurn(
    state: NewAgentState,
    decisions?: readonly DecisionRecord[],
    ingress?: IngressSettlement,
    soulWork?: SoulWorkCommit,
  ): Promise<boolean>
  noteDecision(
    fence: ExecutionFence,
    opts: DecisionRecord,
    ingress?: IngressSettlement,
  ): Promise<void>
  secondsSinceLastDecision(scope: Scope): Promise<number | null>
  recentLife(
    scope: { playerId: string; simId: string },
    opts: {
      upToAbsTicks: number | null
      sinceAbsTicks?: number | null
      afterDecisionId?: number | null
      throughDecisionId?: number | null
    },
  ): Promise<LifeEntry[]>
}

export function defaultPorts(db: Db): DecidePorts {
  return {
    ...defaultOperationalGenerationPorts(db),
    getSim: (userId, scope) => getSim(db, userId, scope),
    providerCredential: (tenant, key) => providerCredential(db, tenant, key),
    prepareSchedules: (fence, nowTicks, observedStage) =>
      prepareSchedules(db, fence, nowTicks, observedStage),
    reserveScheduledWork: (fence, nowTicks, options) =>
      reserveScheduledWork(db, fence, nowTicks, options),
    releaseScheduledWork: (reservation) => releaseScheduledWork(db, reservation),
    commitMemoryWork: (reservation, memory) => commitMemoryWork(db, reservation, memory),
    commitSoulWork: (reservation, soul) => commitSoulWork(db, reservation, soul),
    commitStageFinalPeriod: (reservation, memory) =>
      commitStageFinalPeriod(db, reservation, memory),
    advanceStageAfterMemory: (reservation) => advanceStageAfterMemory(db, reservation),
    commitStageWork: (reservation, summary) => commitStageWork(db, reservation, summary),
    loadMemories: (scope) => loadMemories(db, { playerId: scope[0], simId: scope[1] }),
    recordModHealth: (fence, snapshot, healthy, absTicks) =>
      recordModHealth(db, fence, snapshot, healthy, absTicks),
    claim: (key, fence, ttl) => claim(db, key, fence, ttl),
    acquireLease: (fence, ttl) => acquireLease(db, fence, ttl),
    releaseLease: (fence) => releaseLease(db, fence),
    parkTurn: (state, decisions, ingress, soulWork) =>
      parkAgentTurn(db, state, decisions, ingress, soulWork),
    recentActionIds: (scope) => recentActionIds(db, scope),
    consecutiveSameAction: (scope, actionId) => consecutiveSameAction(db, scope, actionId),
    noteDecision: (fence, opts, ingress) => noteDecision(db, fence, opts, ingress),
    secondsSinceLastDecision: (scope) => secondsSinceLastDecision(db, scope),
    recentLife: (scope, opts) => loadRecentLife(db, scope, opts),
  }
}

export interface DecideDeps {
  ports: DecidePorts
  recorder: Recorder
  tenant: Tenant
  deadline: RequestDeadline
  ingress: IngressClaim
  config?: Partial<DecideConfig>
}

function respond(
  trace: DecisionTrace,
  eventId: string,
  decision: WireDecision,
  outcome: DecisionOutcome,
  opts: {
    reply?: string
    provider?: string
    toolCalls?: WireToolCall[]
    usedLlm?: boolean
    actionId?: string | null
    actionLabel?: string | null
    reason?: string | null
    error?: string | null
  } = {},
): DecideResult {
  trace.decision(outcome, {
    usedLlm: opts.usedLlm ?? false,
    actionId: opts.actionId ?? null,
    actionLabel: opts.actionLabel ?? null,
    reason: opts.reason ?? null,
    error: opts.error ?? null,
  })
  return responseResult(eventId, decision, opts)
}

function responseResult(
  eventId: string,
  decision: WireDecision,
  opts: {
    reply?: string
    provider?: string
    toolCalls?: WireToolCall[]
  } = {},
): DecideResult {
  const provider = opts.provider ?? 'drive'
  return {
    status: 200,
    provider,
    body: createWireResponse(eventId, decision, opts),
  }
}

const unrecordedNoop = (eventId: string): DecideResult => responseResult(eventId, 'noop')

const errorEnvelope = (
  status: number,
  code: string,
  message: string,
  hint?: string,
  retryable?: boolean,
): DecideResult => ({
  status,
  provider: null,
  body: {
    error: {
      code,
      message,
      ...(hint === undefined ? {} : { hint }),
      ...(retryable === undefined ? {} : { retryable }),
    },
  },
})

function ingressSettlement(deps: DecideDeps, result: DecideResult): IngressSettlement {
  return {
    claim: deps.ingress,
    response: {
      responseText: JSON.stringify(result.body),
      status: result.status,
      provider: result.provider,
    },
  }
}

export function invalidEventResult(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[]
}): DecideResult {
  return errorEnvelope(
    400,
    'INVALID_EVENT',
    error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ')
      .slice(0, 300),
    'the mod and the server disagree about the event schema; update the mod',
  )
}

export async function decideEvent(
  event: OperationalGameEvent,
  deps: DecideDeps,
): Promise<DecideResult> {
  const trace = new DecisionTrace(deps.recorder, event)
  return runDecision(
    event,
    event.dedupe_key ?? deriveDedupeKey(event),
    trace,
    deps,
  )
}

export function isNoSimEvent(event: GameEvent): event is NoSimGameEvent {
  return event.scope.sim_id === '0'
}

/** The no-active-Sim sentinel terminates at the request boundary. */
export function noSimEventResult(event: NoSimGameEvent): DecideResult {
  return {
    status: 200,
    body: createWireResponse(event.event_id, 'no_sim'),
    provider: 'drive',
  }
}

async function runDecision(
  event: OperationalGameEvent,
  dedupeKey: string,
  trace: DecisionTrace,
  deps: DecideDeps,
): Promise<DecideResult> {
  const { ports } = deps
  const eventId = event.event_id
  const playerId = event.scope.player_id
  const simId = event.scope.sim_id
  const scope: Scope = [playerId, simId]
  const fence = ingressExecutionFence(deps.ingress)
  if (deps.ingress.userId !== deps.tenant.userId
      || fence.scope[0] !== playerId
      || fence.scope[1] !== simId
      || fence.controlEpoch !== event.control_epoch
      || fence.captureSessionId !== event.capture_session_id
      || fence.captureSequence !== event.capture_sequence
      || fence.requestId !== eventId) {
    throw new Error('decision event does not match its admitted ingress execution')
  }

  try {
    return await authorizedDecide(event, dedupeKey, trace, deps, scope, fence)
  } catch (error) {
    const message = brief(error)
    await releaseLeaseBestEffort(ports, fence)
    if (error instanceof ExecutionRevokedError) {
      return errorEnvelope(200, 'EXECUTION_REVOKED', message, undefined, true)
    }
    trace.begin({ dedupeKey })
    trace.decision('error', { error: message })
    const result = errorEnvelope(200, 'DECISION_ERROR', message)
    try {
      await ports.noteDecision(
        fence,
        {
        eventId,
        idempotencyKey: `ingress-error:${eventId}`,
        source: 'ingress_error',
        trigger: event.type,
        ...decisionClock(event),
        },
        ingressSettlement(deps, result),
      )
    } catch (settlementError) {
      return errorEnvelope(
        200,
        'INGRESS_FINALIZATION_FAILED',
        brief(settlementError),
        undefined,
        true,
      )
    }
    return result
  }
}

async function authorizedDecide(
  event: OperationalGameEvent,
  dedupeKey: string,
  trace: DecisionTrace,
  deps: DecideDeps,
  scope: Scope,
  fence: ExecutionFence,
): Promise<DecideResult> {
  const { ports } = deps
  const [playerId, simId] = scope
  const eventId = event.event_id
  // Only household synchronization may register a Sim. An unknown event target remains inert.
  const sim = await ports.getSim(deps.tenant.userId, { playerId, simId })
  if (sim === null) return unrecordedNoop(eventId)
  if (sim.status !== 'enabled' || sim.controlEpoch !== event.control_epoch) {
    return unrecordedNoop(eventId)
  }
  const config = resolveConfig(sim, deps.config ?? {})
  const runIdentity = runIdentityFor(sim, config)
  trace.setRunIdentity(runIdentity)
  const heartbeatBusy = event.type === 'heartbeat' && event.sim_context['is_idle'] !== true
  const paced =
    !heartbeatBusy &&
    !event.urgent &&
    event.type !== 'queue_idle' &&
    sim.minResponseIntervalS !== null &&
    sim.minResponseIntervalS > 0
  // Read the tempo clock before journaling this event's witnessed autonomy, or the new row would
  // make the event throttle itself.
  const since = paced ? await ports.secondsSinceLastDecision(scope) : null
  if (heartbeatBusy) return unrecordedNoop(eventId)
  if (paced && since !== null && since < sim.minResponseIntervalS!) {
    return unrecordedNoop(eventId)
  }

  trace.begin({ dedupeKey })
  try {
    if (!await ports.recordModHealth(
      fence,
      event.mod_health,
      event.mod_health.healthy,
      event.sim_context.world.abs_ticks,
    )) throw new ExecutionRevokedError()
  } catch (error) {
    if (error instanceof ExecutionRevokedError) throw error
    trace.noteError(`mod health persistence failed: ${brief(error)}`)
  }
  trace.runtimeHealth(event.mod_health)
  const witnessed = witnessedAutonomy(event)
  if (witnessed !== undefined) await ports.noteDecision(fence, witnessed)
  if (!event.sim_context.on_lot) {
    const result = respond(trace, eventId, 'off_lot', 'off_lot')
    await ports.noteDecision(
      fence,
      { eventId, trigger: event.type, ...decisionClock(event) },
      ingressSettlement(deps, result),
    )
    return result
  }
  if (event.sim_context.world.game_speed > 1) {
    const result = respond(trace, eventId, 'noop', 'fast_forward')
    await ports.noteDecision(
      fence,
      { eventId, trigger: event.type, ...decisionClock(event) },
      ingressSettlement(deps, result),
    )
    return result
  }
  const dedupe = await ports.claim(dedupeKey, fence, config.dedupeTtlSeconds)
  if (dedupe === 'revoked') throw new ExecutionRevokedError()
  if (dedupe === 'duplicate') {
    const result = respond(trace, eventId, 'deduped', 'deduped')
    await ports.noteDecision(
      fence,
      { eventId, trigger: event.type, ...decisionClock(event) },
      ingressSettlement(deps, result),
    )
    return result
  }
  const ctx: DecideCtx = {
    event,
    scope,
    fence,
    sim,
    config,
    runIdentity,
    trace,
    deps,
    unflushedCosts: {},
  }
  return modelDecide(ctx)
}

const STATE_DETAIL_LIMIT = 4
const STATE_DETAIL_CHARS = 120
const DROPPED_STATE_FIELDS = new Set([
  'id',
  'uid',
  'uuid',
  'hash',
  'token',
  'urgent',
  'urgency',
  'autonomous',
  'autonomy',
  'truncated',
  'truncation',
  'private',
  'debug',
  'dedupe',
  'generation',
  'scope',
])
const DROPPED_STATE_WORDS = new Set([
  'event',
  'resolver',
  'id',
  'uid',
  'uuid',
  'hash',
  'token',
  'type',
  'set',
  'enum',
  'class',
  'test',
  'mod',
  'game',
  'games',
  'gameplay',
  'simulation',
  'player',
  'plumbbob',
  'simlish',
  'ea',
])
const STATE_WORDS: Record<string, string> = {
  sim: 'person',
  sims: 'people',
  npc: 'person',
  buff: 'feeling',
  buffs: 'feelings',
  motive: 'feeling',
  motives: 'feelings',
  commodity: 'feeling',
  commodities: 'feelings',
  zone: 'place',
  bit: 'detail',
  spawned: 'arrived',
  change: 'changed',
}
const FORBIDDEN_STATE_PROSE =
  /\b(?:game|the\s+sims|video\s+game|simulation|simlish|plumbbob|player|needs\s+bars|ea\s+games?|mod|npc|zone\s+id|sim-hour)\b/i

function identifierWords(value: string): string[] {
  return value
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z\d]+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean)
}

function humanizeStateIdentifier(value: string): string {
  const words: string[] = []
  for (const raw of identifierWords(value)) {
    if (DROPPED_STATE_WORDS.has(raw)) continue
    const word = STATE_WORDS[raw] ?? raw
    if (word !== '' && words.at(-1) !== word) words.push(word)
  }
  if (words.length === 0) return ''
  const phrase = words.join(' ')
  return `${phrase[0]?.toUpperCase() ?? ''}${phrase.slice(1)}`
}

function droppedStateField(value: string): boolean {
  return (
    value.startsWith('_') || identifierWords(value).some((word) => DROPPED_STATE_FIELDS.has(word))
  )
}

function safeStateValue(value: string): string | null {
  let clean = value.trim().replace(/\s+/g, ' ')
  if (clean === '') return null
  if (/^[A-Za-z\d_.:-]+$/.test(clean)) clean = humanizeStateIdentifier(clean)
  clean = clean
    .replace(/\bthe\s+sims\b/gi, 'people')
    .replace(/\bvideo\s+game\b/gi, 'world')
    .replace(/\bea\s+games?\b/gi, '')
    .replace(/\bsims?\b/gi, (word) => (word.toLowerCase() === 'sims' ? 'people' : 'person'))
    .replace(/\bnpc\b/gi, 'person')
    .replace(/\b(?:game|games|simulation)\b/gi, 'world')
    .replace(/\bplayer\b/gi, 'person')
    .replace(/\bzone\s+id\b/gi, 'place')
    .replace(/\bzone\b/gi, 'place')
    .replace(/\bsim-hour\b/gi, 'hour')
    .replace(/\b(?:mod|plumbbob|simlish)\b/gi, '')
    .replace(/\bneeds\s+bars\b/gi, 'feelings')
    .replace(/\s+/g, ' ')
    .trim()
  if (clean === '' || FORBIDDEN_STATE_PROSE.test(clean)) return null
  return clean.slice(0, 80)
}

/** Bounded wire-to-semantic projection; the raw dynamic event remains untouched in research. */
export function projectStateChange(
  type: string,
  payload: Record<string, unknown>,
): Extract<ModelFacingEvent, { kind: 'state_change' }> {
  const details: string[] = []
  const seen = new Set<string>()

  const walk = (value: unknown, path: string[], depth: number): void => {
    if (details.length >= STATE_DETAIL_LIMIT) return
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
      if (path.length === 0 || path.some(droppedStateField)) return
      const label = humanizeStateIdentifier(path.join(' '))
      const body = safeStateValue(String(value))
      if (label === '' || body === null) return
      const detail = `${label}: ${body}.`.slice(0, STATE_DETAIL_CHARS)
      const key = detail.toLowerCase()
      if (!seen.has(key) && !FORBIDDEN_STATE_PROSE.test(detail)) {
        seen.add(key)
        details.push(detail)
      }
      return
    }
    if (value === null || typeof value !== 'object' || depth >= 2) return
    if (Array.isArray(value)) {
      for (const item of value) walk(item, path, depth + 1)
      return
    }
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      walk((value as Record<string, unknown>)[key], [...path, key], depth + 1)
    }
  }

  walk(payload, [], 0)
  const change = humanizeStateIdentifier(type)
  return {
    kind: 'state_change',
    change:
      change === '' || FORBIDDEN_STATE_PROSE.test(change) ? 'Something around you changed' : change,
    details,
  }
}

function modelFacingEvent(event: OperationalGameEvent): ModelFacingEvent {
  if (event.type === 'queue_idle') {
    return {
      kind: 'queue_idle',
      causedByLabel: stringValue(event.payload['caused_by_label']),
    }
  }
  if (event.type === 'intrusive_thought') {
    return {
      kind: 'intrusive_thought',
      message: stringValue(event.payload['message']) ?? '',
    }
  }
  if (event.type === 'heartbeat') return { kind: 'heartbeat' }
  const actor = recordValue(event.payload['actor'])
  const actorName = stringValue(actor?.['name'])
  const actionLabel = stringValue(event.payload['what'])
  if (actorName !== null && actionLabel !== null) {
    const targetName = stringValue(event.payload['target'])
    return {
      kind: 'world_action',
      actorName,
      actionLabel,
      target:
        event.payload['to_me'] === true
        ? { kind: 'you' }
          : targetName === null
            ? null
            : { kind: 'named', name: targetName },
    }
  }
  return projectStateChange(event.type, event.payload)
}

function witnessedAutonomy(
  event: OperationalGameEvent,
): (DecisionRecord & { source: string; idempotencyKey: string }) | undefined {
  if (event.payload['autonomous'] !== true) return undefined
  const actor = recordValue(event.payload['actor'])
  if (typeof actor?.['sim_id'] !== 'string' || actor['sim_id'] !== event.scope.sim_id) {
    return undefined
  }
  const label = stringValue(event.payload['what'])
  if (label === null || label.trim() === '') return undefined
  return {
    eventId: event.event_id,
    source: 'witnessed_autonomy',
    idempotencyKey: `witnessed_autonomy:${event.event_id}`,
    trigger: event.type,
    actionId: event.type,
    actionLabel: label.trim(),
    description: null,
    usedLlm: false,
    ...decisionClock(event),
  }
}

interface DecideCtx {
  event: OperationalGameEvent
  scope: Scope
  fence: ExecutionFence
  sim: SimConfig
  config: DecideConfig
  runIdentity: RunIdentity
  trace: DecisionTrace
  deps: DecideDeps
  unflushedCosts: Record<string, string>
}

interface PromptState {
  soul: string
  memories: string
  recentJournal: string
  sinceAbsTicks: number | null
  sinceDecisionId: number | null
}

interface ScheduledDispatchBase {
  label: string
  decisionUid: string
  journal?: DecisionRecord
  afterPark?: () => Promise<void>
}

type BodyScheduledDispatch = ScheduledDispatchBase & {
  call: ActDispatch
}
type AspirationScheduledDispatch = ScheduledDispatchBase & {
  call: SetAspirationDispatch
  soulWork: StagedSoulWork
}
type ScheduledDispatch = BodyScheduledDispatch | AspirationScheduledDispatch

interface StagedSoulWork extends SoulWorkCommit {
  settled: boolean
}

type ParkResult = 'parked' | 'no_lease' | 'persistence_error'

const DAY_TICKS = 2_160_000

async function modelDecide(ctx: DecideCtx): Promise<DecideResult> {
  const { event, scope, fence, sim, config, deps } = ctx
  const { ports } = deps
  if (!(await ports.acquireLease(
    fence,
    config.leaseTtlSeconds,
  ))) {
    return settleNoLease(ctx, false, 'lease unavailable before generation')
  }

  const nowTicks = event.sim_context.world.abs_ticks
  const ageOrdinal = memoryStageOrdinal(event.sim_context['age'])
  const schedules =
    nowTicks === null || nowTicks < 0
      ? null
      : await ports.prepareSchedules(fence, nowTicks, ageOrdinal)
  const scheduledCtx: DecideCtx =
    schedules === null ? ctx : { ...ctx, sim: { ...sim, soul: schedules.soul } }
  let snapshot = await promptState(
    scheduledCtx,
    nowTicks,
    schedules?.memoryWindowStartTicks ?? sim.memoryWindowStartTicks,
    schedules?.memoryCursorId ?? sim.memoryCursorId,
  )

  const credentialKey = credentialKeyFor(sim.provider, config.credentialKey)
  const apiKey = await ports.providerCredential(deps.tenant, credentialKey)
  if (!apiKey || !sim.model) {
    return initialBodyDecision(ctx, snapshot, apiKey, [])
  }

  const scheduled = await runSchedules(scheduledCtx, apiKey, nowTicks, schedules)
  try {
    const committedSim = await ports.getSim(
      deps.tenant.userId,
      { playerId: scope[0], simId: scope[1] },
    )
    if (committedSim !== null) {
      snapshot = await promptState(
        { ...ctx, sim: committedSim },
        nowTicks,
        committedSim.memoryWindowStartTicks,
        committedSim.memoryCursorId,
      )
    }
    const stagedSoul = stagedSoulWork(scheduled)
    if (stagedSoul !== undefined) snapshot = { ...snapshot, soul: stagedSoul.soul }
    return await initialBodyDecision(ctx, snapshot, apiKey, scheduled)
  } finally {
    await releaseUnsettledSoulWork(ctx, scheduled)
  }
}

async function initialBodyDecision(
  ctx: DecideCtx,
  snapshot: PromptState,
  apiKey: string | null,
  extras: ScheduledDispatch[],
): Promise<DecideResult> {
  const { event, sim, config, runIdentity, trace, deps } = ctx
  const choice = await decideBodyTurn({
    fence: ctx.fence,
    context: event.sim_context,
    actions: event.available_actions,
    prompt: {
      soul: snapshot.soul,
      memories: snapshot.memories,
      recentJournal: snapshot.recentJournal,
    },
    event: modelFacingEvent(event),
    provider: sim.provider ?? 'openrouter',
    model: sim.model,
    apiKey,
    baseUrl: config.baseUrl,
    maxTokens: config.maxTokens,
    runConfigDigest: runIdentity.configDigest,
    budgetUsd: sim.budgetUsd,
    unflushedCosts: ctx.unflushedCosts,
    deadline: deps.deadline,
    leaseTtlSeconds: config.leaseTtlSeconds,
    policy: config,
    preempt: event.sim_context.is_idle === false,
    unavailableDetail:
      'model unavailable: ' +
      (!sim.model
        ? 'no model'
        : 'no credential ' + credentialKeyFor(sim.provider, config.credentialKey)),
    trace,
    ports: deps.ports,
  })

  if (choice.kind === 'no_lease') {
    return settleNoLease(ctx, false, choice.error)
  }

  if (choice.kind === 'terminal') {
    const actionFields = choice.actionId === undefined
      ? {}
      : { actionId: choice.actionId, actionLabel: choice.actionLabel ?? null }
    const responseOptions = {
      usedLlm: choice.usedLlm,
      provider: choice.provider,
      reply: choice.reply,
      reason: choice.reply || null,
      ...actionFields,
      ...(choice.error === undefined ? {} : { error: choice.error }),
      toolCalls: extras.map((item) => item.call),
    }
    const success = responseResult(event.event_id, choice.wireDecision, responseOptions)
    const persisted = await persistTerminalTurn(
      ctx,
      extras,
      snapshot,
      turnDecision(ctx, {
        source: choice.source,
        ...actionFields,
        ...(choice.reply === '' ? {} : { description: choice.reply }),
        usedLlm: choice.usedLlm,
      }),
      success,
    )
    if (persisted === 'no_lease') {
      return settleNoLease(
        ctx,
        choice.usedLlm,
        'lease expired before scheduled dispatch',
        choice.provider,
      )
    }
    if (persisted === 'persistence_error') {
      return settlePersistenceError(
        ctx,
        choice.usedLlm,
        'could not persist scheduled dispatches',
      )
    }
    return respond(
      trace,
      event.event_id,
      choice.wireDecision,
      choice.outcome,
      responseOptions,
    )
  }

  const actionFields = {
    actionId: choice.call.args.action_id,
    actionLabel: choice.label || null,
  }
  const dispatches: ScheduledDispatch[] = [
    ...extras,
    {
      call: choice.call,
      label: choice.label,
      decisionUid: trace.decisionUid,
    },
  ]
  const wireDecision = 'act'
  const responseOptions = {
    usedLlm: choice.usedLlm,
    provider: choice.provider,
    reply: choice.reply,
    reason: choice.reply || null,
    ...actionFields,
    ...(choice.error === undefined ? {} : { error: choice.error }),
    toolCalls: dispatches.map((item) => item.call),
  }
  const success = responseResult(event.event_id, wireDecision, responseOptions)
  const parked = await parkDispatches(
    ctx,
    dispatches,
    snapshot,
    turnDecision(ctx, {
      source: choice.source,
      dispatchId: choice.call.id,
      ...actionFields,
      ...(choice.reply === '' ? {} : { description: choice.reply }),
      usedLlm: choice.usedLlm,
    }),
    success,
  )
  if (parked === 'no_lease') {
    return settleNoLease(ctx, choice.usedLlm, 'lease expired before dispatch', choice.provider)
  }
  if (parked === 'persistence_error') {
    return settlePersistenceError(ctx, choice.usedLlm, 'could not persist dispatched turn')
  }
  await recordParkedDispatches(extras)
  trace.toolCall(choice.call.name, choice.call.args, { dispatchId: choice.call.id })
  return respond(trace, event.event_id, wireDecision, choice.source, responseOptions)
}

async function parkDispatches(
  ctx: DecideCtx,
  dispatches: ScheduledDispatch[],
  prompt: PromptState,
  primaryDecision?: DecisionRecord,
  response?: DecideResult,
): Promise<ParkResult> {
  if (dispatches.length === 0) return 'parked'
  const { event, sim, config, trace, deps, runIdentity, scope } = ctx
  const soulWork = stagedSoulWork(dispatches)
  if (!(await deps.ports.renewLease(
    ctx.fence,
    config.leaseTtlSeconds,
  ))) {
    return 'no_lease'
  }
  const pendingToolCalls = dispatches.map((item) => {
    if (!('soulWork' in item)) {
      return {
        ...item.call,
        label: item.label,
        decisionUid: item.decisionUid,
      }
    }
    return {
      ...item.call,
      label: item.label,
      decisionUid: item.decisionUid,
      workId: item.soulWork.reservation.workId,
    }
  })
  const state: NewAgentState = {
    requestId: event.event_id,
    controlEpoch: sim.controlEpoch,
    captureSessionId: event.capture_session_id,
    captureSequence: event.capture_sequence,
    userId: deps.tenant.userId,
    scope: { playerId: scope[0], simId: scope[1] },
    provider: sim.provider ?? 'openrouter',
    model: sim.model ?? '',
    credentialKey: credentialKeyFor(sim.provider, config.credentialKey),
    baseUrl: config.baseUrl,
    maxTokens: config.maxTokens,
    leaseTtlSeconds: config.leaseTtlSeconds,
    dispatchedAtMs: Date.now(),
    pendingToolCalls,
    unflushedCosts: { ...ctx.unflushedCosts },
    prompt,
    policy: {
      comfortNeed: config.comfortNeed,
      criticalNeed: config.criticalNeed,
      maxConsecutive: config.maxConsecutive,
      maxLlmCallsPerHour: config.maxLlmCallsPerHour,
      budgetUsd: sim.budgetUsd,
      blockedTools: [...config.blockedTools],
    },
    record: {
      sessionId: trace.sessionId,
      clock: trace.clock,
      runIdentity,
    },
    hop: 0,
  }
  const decisions = [
    ...dispatches.flatMap((dispatch) => (dispatch.journal === undefined ? [] : [dispatch.journal])),
    ...(primaryDecision === undefined ? [] : [primaryDecision]),
  ]
  const settlement = response === undefined ? undefined : ingressSettlement(deps, response)
  let parked = await deps.ports.parkTurn(state, decisions, settlement, soulWork)
  // A failed acknowledgment can mean rollback or an ambiguous commit. The exact staged state lets
  // the transaction prove either its pending claim or its already-committed postcondition without
  // minting another dispatch UUID or paying for another reflection generation.
  if (!parked) parked = await deps.ports.parkTurn(state, decisions, settlement, soulWork)
  if (parked && soulWork !== undefined) soulWork.settled = true
  return parked ? 'parked' : 'persistence_error'
}

async function persistTerminalTurn(
  ctx: DecideCtx,
  dispatches: ScheduledDispatch[],
  prompt: PromptState | undefined,
  decision: DecisionRecord,
  response: DecideResult,
): Promise<ParkResult | 'settled'> {
  if (dispatches.length > 0) {
    const snapshot =
      prompt ??
      (await promptState(
      ctx,
      ctx.event.sim_context.world.abs_ticks,
      ctx.sim.memoryWindowStartTicks,
      ctx.sim.memoryCursorId,
      ))
    const parked = await parkDispatches(ctx, dispatches, snapshot, decision, response)
    if (parked === 'parked') await recordParkedDispatches(dispatches)
    return parked
  }
  await ctx.deps.ports.noteDecision(ctx.fence, decision, ingressSettlement(ctx.deps, response))
  await releaseLeaseBestEffort(
    ctx.deps.ports,
    ctx.fence,
  )
  return 'settled'
}

async function releaseUnsettledSoulWork(
  ctx: DecideCtx,
  dispatches: readonly ScheduledDispatch[],
): Promise<void> {
  const work = stagedSoulWork(dispatches)
  if (work === undefined || work.settled) return
  work.settled = true
  try {
    await ctx.deps.ports.releaseScheduledWork(work.reservation)
  } catch (error) {
    console.error('[decide] failed to release scheduled work', error)
  }
}

function stagedSoulWork(
  dispatches: readonly ScheduledDispatch[],
): StagedSoulWork | undefined {
  return dispatches.find(
    (dispatch): dispatch is AspirationScheduledDispatch => 'soulWork' in dispatch,
  )?.soulWork
}

async function recordParkedDispatches(dispatches: readonly ScheduledDispatch[]): Promise<void> {
  for (const dispatch of dispatches) await dispatch.afterPark?.()
}

async function promptState(
  ctx: DecideCtx,
  nowTicks: number | null,
  since: number | null,
  sinceDecisionId: number | null,
): Promise<PromptState> {
  const { event, scope, sim, deps } = ctx
  const recent = await deps.ports.recentLife(
    { playerId: scope[0], simId: scope[1] },
    {
      upToAbsTicks: nowTicks,
      sinceAbsTicks: since,
      afterDecisionId: sinceDecisionId,
    },
  )
  const ordinal = memoryStageOrdinal(event.sim_context['age'])
  return {
    soul: sim.soul ?? '',
    memories: formatMemories(
      currentStageView(await deps.ports.loadMemories(scope), ordinal, nowTicks),
    ),
    recentJournal: formatRecentLife(recent),
    sinceAbsTicks: since,
    sinceDecisionId,
  }
}

async function runSchedules(
  ctx: DecideCtx,
  apiKey: string,
  nowTicks: number | null,
  schedules: ScheduleState | null,
): Promise<ScheduledDispatch[]> {
  if (nowTicks === null || nowTicks < 0 || schedules === null) return []
  const { sim, scope, deps, event } = ctx
  const ageOrdinal = memoryStageOrdinal(event.sim_context['age'])
  const memoryIntervalTicks = Math.max(1, sim.memoryFlushIntervalDays) * DAY_TICKS
  const reserved = await deps.ports.reserveScheduledWork(ctx.fence, nowTicks, {
    memoryIntervalTicks,
    soulIntervalTicks: Math.max(1, sim.soulReflectionIntervalDays) * DAY_TICKS,
    observedStage: ageOrdinal,
    claimTtlSeconds: Math.max(1, ctx.config.leaseTtlSeconds + 30),
    aspirationStage: TEEN_ORDINAL,
  })
  let memoriesBefore: MemoryRow[]
  try {
    memoriesBefore = await deps.ports.loadMemories(scope)
  } catch (error) {
    ctx.trace.noteError(`schedule memory load failed: ${brief(error)}`)
    await releaseScheduleBestEffort(ctx, reserved.memory, reserved.stage, reserved.soul)
    return []
  }
  const memoryTask = runMemoryAndStageSchedule(ctx, apiKey, nowTicks, reserved, ageOrdinal)
  const soulTask = reserved.soul === null
    ? Promise.resolve([])
    : runSoulReflection(
        ctx,
        apiKey,
        memoriesBefore.filter((row) => row.absTicks <= nowTicks),
        reserved.soul as ScheduleReservation,
      )
  const [memoryResult, soulResult] = await Promise.allSettled([memoryTask, soulTask])
  const revoked = [memoryResult, soulResult].find(
    (result): result is PromiseRejectedResult =>
      result.status === 'rejected' && result.reason instanceof ExecutionRevokedError,
  )
  if (revoked !== undefined) {
    await releaseScheduleBestEffort(ctx, reserved.memory, reserved.stage, reserved.soul)
    throw revoked.reason
  }
  if (memoryResult.status === 'rejected') {
    ctx.trace.noteError(`memory/stage schedule failed: ${brief(memoryResult.reason)}`)
  }
  if (soulResult.status === 'rejected') {
    ctx.trace.noteError(`soul schedule failed: ${brief(soulResult.reason)}`)
    await releaseScheduleBestEffort(ctx, reserved.soul)
  }
  return soulResult.status === 'fulfilled' ? soulResult.value : []
}

async function runMemoryAndStageSchedule(
  ctx: DecideCtx,
  apiKey: string,
  nowTicks: number,
  reserved: ReservedSchedules,
  ageOrdinal: number | null,
): Promise<void> {
  let stage = reserved.stage
  let outstandingStage = stage
  let outstandingMemory = reserved.memory ?? (stage?.phase === 'final_period' ? stage : null)
  let hadFinalStagePeriod = stage?.phase === 'final_period' || stage?.phase === 'await_memory'
  try {
    const memoryStage = stage?.fromStage ?? ageOrdinal ?? -1
    const memoryResult = outstandingMemory === null
      ? { committed: false, stage: null }
      : await runMemoryFlush(ctx, apiKey, outstandingMemory, memoryStage)
    outstandingMemory = null

    if (stage === null) return
    if (stage.phase === 'await_memory') {
      if (!memoryResult.committed) {
        await ctx.deps.ports.releaseScheduledWork(stage)
        outstandingStage = null
        return
      }
      const waitingStage = stage
      stage = await ctx.deps.ports.advanceStageAfterMemory(waitingStage)
      if (stage === null) {
        await ctx.deps.ports.releaseScheduledWork(waitingStage)
        outstandingStage = null
        return
      }
      outstandingStage = stage
      hadFinalStagePeriod = true
    } else if (stage.phase === 'final_period') {
      if (!memoryResult.committed) {
        outstandingStage = null
        return
      }
      stage = memoryResult.stage
      outstandingStage = stage
      if (stage === null) return
      hadFinalStagePeriod = true
    }

    // A previously failed regular flush may end before the observed age-up. Persist the remainder
    // as this same stage job's final-period phase before attempting its summary.
    if (stage.phase === 'final_period') {
      const remainder = await runMemoryFlush(
        ctx,
        apiKey,
        stage,
        stage.fromStage ?? -1,
      )
      if (!remainder.committed || remainder.stage === null) {
        outstandingStage = null
        return
      }
      stage = remainder.stage
      outstandingStage = stage
      hadFinalStagePeriod = true
    }

    const memoriesAfter = (await ctx.deps.ports.loadMemories(ctx.scope)).filter(
      (row) => row.absTicks <= nowTicks,
    )
    await runStageSummary(ctx, apiKey, stage, memoriesAfter, hadFinalStagePeriod)
    outstandingStage = null
  } catch (error) {
    await releaseScheduleBestEffort(ctx, outstandingMemory, outstandingStage)
    throw error
  }
}

async function releaseScheduleBestEffort(
  ctx: DecideCtx,
  ...reservations: readonly (ScheduleReservation | null)[]
): Promise<void> {
  const released = new Set<string>()
  for (const reservation of reservations) {
    if (reservation === null) continue
    const key = `${reservation.workId}:${reservation.claimToken}`
    if (released.has(key)) continue
    released.add(key)
    try {
      await ctx.deps.ports.releaseScheduledWork(reservation)
    } catch (error) {
      console.error('[decide] failed to release scheduled work', error)
    }
  }
}

async function runMemoryFlush(
  ctx: DecideCtx,
  apiKey: string,
  reservation: ScheduleReservation,
  stageOrdinal: number,
): Promise<{ committed: boolean; stage: ScheduleReservation | null }> {
  const stage = memoryStageLabel(stageOrdinal) ?? 'adult'
  const start =
    reservation.kind === 'stage_transition'
    ? reservation.finalPeriodStartTicks
    : reservation.windowStartTicks
  const end =
    reservation.kind === 'stage_transition'
    ? reservation.finalPeriodEndTicks
    : reservation.windowEndTicks
  if (start === null || end === null) {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return { committed: false, stage: null }
  }
  const recent = await ctx.deps.ports.recentLife(
    { playerId: ctx.scope[0], simId: ctx.scope[1] },
    {
      upToAbsTicks: end,
      sinceAbsTicks: start,
      afterDecisionId:
        reservation.kind === 'stage_transition'
        ? reservation.finalPeriodStartDecisionId
        : reservation.inputStartDecisionId,
      throughDecisionId:
        reservation.kind === 'stage_transition'
        ? reservation.finalPeriodEndDecisionId
        : reservation.inputEndDecisionId,
    },
  )
  const windowDays = Math.max(1, Math.ceil((end - start) / DAY_TICKS))
  const generation = buildGeneration({
    kind: 'period_memory',
    prompt: {
      simContext: ctx.event.sim_context,
      recentJournal: formatRecentLife(recent),
    },
    days: windowDays,
  })
  const generated = await scheduledGenerate(ctx, apiKey, reservation, 'reflect_memory', generation)
  if (generated === null) {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return { committed: false, stage: null }
  }
  const memory = capMemory(generated.reply.text ?? '')
  if (memory === '') {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return { committed: false, stage: null }
  }
  try {
    if (reservation.kind === 'stage_transition') {
      const advanced = await ctx.deps.ports.commitStageFinalPeriod(reservation, {
        stage,
        body: memory,
      })
      if (advanced === null) await ctx.deps.ports.releaseScheduledWork(reservation)
      return { committed: advanced !== null, stage: advanced }
    }
    const committed = await ctx.deps.ports.commitMemoryWork(reservation, {
      stage,
      body: memory,
    })
    if (!committed) await ctx.deps.ports.releaseScheduledWork(reservation)
    return { committed, stage: null }
  } catch (error) {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    throw error
  }
}

async function runSoulReflection(
  ctx: DecideCtx,
  apiKey: string,
  memoriesBefore: MemoryRow[],
  reservation: ScheduleReservation,
): Promise<ScheduledDispatch[]> {
  const ageOrdinal = memoryStageOrdinal(ctx.event.sim_context['age'])
  const active = ctx.event.sim_context.aspiration?.name ?? null
  const options = ctx.event.sim_context.aspiration_options.filter(
    (option) => option.label !== active,
  )
  const mayChoose =
    ageOrdinal === TEEN_ORDINAL && reservation.dependsOnWorkId !== null && options.length > 0
  const rememberedLife = formatMemories(
    periodMemories(memoriesBefore).filter((row) => row.absTicks < reservation.windowEndTicks),
  )
  const currentWindow = formatRecentLife(
    await ctx.deps.ports.recentLife(
    { playerId: ctx.scope[0], simId: ctx.scope[1] },
    {
      upToAbsTicks: reservation.windowEndTicks,
      sinceAbsTicks: reservation.inputStartTicks,
      afterDecisionId: reservation.inputStartDecisionId,
      throughDecisionId: reservation.inputEndDecisionId,
    },
    ),
  )
  const generation = buildGeneration({
    kind: 'soul_reflection',
    prompt: {
      simContext: ctx.event.sim_context,
      memories: rememberedLife,
      recentJournal: currentWindow,
    },
    currentSoul: ctx.sim.soul ?? '',
    canChooseAmbition: mayChoose,
  })
  const generated = await scheduledGenerate(
    ctx,
    apiKey,
    reservation,
    'reflect',
    generation,
    mayChoose ? [buildSetAspirationTool(options)] : undefined,
  )
  if (generated === null) {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return []
  }

  const soul = capSoul(generated.reply.text ?? '')
  if (soul === '') {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return []
  }
  const call = mayChoose
    ? safeSetAspiration(generated.reply.toolCalls, new Set(options.map((o) => o.aspiration)))
    : null
  if (call === null) {
    try {
      if (!(await ctx.deps.ports.commitSoulWork(reservation, soul))) {
        await ctx.deps.ports.releaseScheduledWork(reservation)
      }
    } catch (error) {
      await ctx.deps.ports.releaseScheduledWork(reservation)
      throw error
    }
    return []
  }
  const soulWork: StagedSoulWork = {
    reservation,
    soul,
    settled: false,
  }
  const option = options.find((item) => item.aspiration === call.args['aspiration'])
  const label = option?.label ?? String(call.args['aspiration'] ?? '')
  const dispatchLabel = `Choose aspiration: ${label}`
  return [
    {
    call,
    label: dispatchLabel,
    decisionUid: generated.trace.decisionUid,
    journal: {
      eventId: ctx.event.event_id,
      dispatchId: call.id,
      source: 'reflection_aspiration',
      idempotencyKey: `schedule:${reservation.workId}:${reservation.phase}:${call.id}`,
      trigger: 'reflect',
      usedLlm: true,
      ...decisionClock(ctx.event),
    },
    soulWork,
    async afterPark() {
        generated.trace.toolCall('set_aspiration', call.args, {
          dispatchId: call.id,
        })
      },
    },
  ]
}

async function runStageSummary(
  ctx: DecideCtx,
  apiKey: string,
  reservation: ScheduleReservation,
  memoriesBefore: MemoryRow[],
  hasFinalPeriod: boolean,
): Promise<void> {
  const from = reservation.fromStage
  const to = reservation.toStage
  const started = reservation.stageStartedTicks
  const transitionTicks = reservation.transitionTicks
  if (from === null || to === null || transitionTicks === null) {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return
  }
  const days = started === null ? 0 : (transitionTicks - started) / DAY_TICKS
  const stage = memoryStageLabel(from)
  if (to !== from + 1 || started === null || days <= 1 || stage === null) {
    try {
      if (await ctx.deps.ports.commitStageWork(reservation, null)) return
    } catch (error) {
      await ctx.deps.ports.releaseScheduledWork(reservation)
      throw error
    }
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return
  }
  const priorOrdinal = MEMORY_STAGES.indexOf(stage)
  const priorStages = formatMemories(
    stageMemories(memoriesBefore).filter(
    (row) => MEMORY_STAGES.indexOf(row.stage as (typeof MEMORY_STAGES)[number]) < priorOrdinal,
    ),
  )
  const periodNotes = formatMemories(periodMemoriesForStage(memoriesBefore, stage))
  const exactWindow = hasFinalPeriod
    ? ''
    : formatRecentLife(
        await ctx.deps.ports.recentLife(
      { playerId: ctx.scope[0], simId: ctx.scope[1] },
      {
        upToAbsTicks: transitionTicks,
        sinceAbsTicks: reservation.inputStartTicks,
        afterDecisionId: reservation.inputStartDecisionId,
        throughDecisionId: reservation.inputEndDecisionId,
      },
        ),
      )
  const stageMaterial = [periodNotes, exactWindow].filter(Boolean).join('\n')
  const generation = buildGeneration({
    kind: 'stage_summary',
    prompt: { simContext: ctx.event.sim_context },
    phrase: STAGE_PHRASE[stage] ?? stage,
    priorStages,
    stagePeriods: stageMaterial,
  })
  const generated = await scheduledGenerate(ctx, apiKey, reservation, 'reflect_stage', generation)
  if (generated === null) {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return
  }
  const summary = capMemory(generated.reply.text ?? '')
  if (summary === '') {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return
  }
  try {
    if (
      !(await ctx.deps.ports.commitStageWork(reservation, {
        stage,
        body: summary,
      }))
    ) {
      await ctx.deps.ports.releaseScheduledWork(reservation)
    }
  } catch (error) {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    throw error
  }
}

async function scheduledGenerate(
  ctx: DecideCtx,
  apiKey: string,
  reservation: ScheduleReservation,
  trigger: string,
  generation: GenerationSpec,
  tools?: unknown,
): Promise<{ reply: GenerateResult; trace: DecisionTrace } | null> {
  const { event, sim, config, deps, runIdentity } = ctx
  const requestId = `schedule:${reservation.workId}:${reservation.phase}`
  const body = {
    ...event,
    event_id: requestId,
    type: trigger,
    urgent: false,
    payload: {},
    available_actions: {
      dynamic: { entries: [], health: { status: 'ready' as const, reasons: [] } },
      life: { entries: [], health: { status: 'ready' as const, reasons: [] } },
    },
  }
  const trace = new DecisionTrace(deps.recorder, body, {
    sessionId: ctx.trace.sessionId,
  })
  trace.setRunIdentity(runIdentity)
  trace.begin()
  const admission = await admitGeneration({
    fence: ctx.fence,
    budgetUsd: sim.budgetUsd,
    deadline: deps.deadline,
    leaseTtlSeconds: config.leaseTtlSeconds,
    unflushedCosts: ctx.unflushedCosts,
    lifetimeSpend: deps.ports.lifetimeSpend,
    renewLease: deps.ports.renewLease,
  })
  if (admission.kind === 'budget') {
    trace.decision('budget', { usedLlm: false, error: admission.error })
    return null
  }
  if (admission.kind === 'deadline') {
    trace.decision('reflect', {
      usedLlm: false,
      error: 'request deadline exhausted before reflection',
    })
    return null
  }
  if (admission.kind === 'no_lease') {
    trace.decision('no_lease', {
      usedLlm: false,
      error: 'lease expired before reflection',
    })
    return null
  }
  try {
    const reply = await deps.ports.generate({
      fence: ctx.fence,
      maxLlmCallsPerHour: config.maxLlmCallsPerHour,
      provider: {
        provider: sim.provider ?? 'openrouter',
        model: sim.model as string,
        apiKey,
        ...(config.baseUrl === null ? {} : { baseUrl: config.baseUrl }),
      },
      system: generation.system,
      messages: generation.messages,
      maxTokens: config.maxTokens,
      timeoutMs: admission.timeoutMs,
      runConfigDigest: runIdentity.configDigest,
      ...(tools === undefined ? {} : { tools }),
    })
    recordOperationalGeneration(trace, generation, reply, ctx.unflushedCosts)
    trace.decision('reflect', {
      usedLlm: true,
      reason: reply.text?.trim() || null,
    })
    return { reply, trace }
  } catch (error) {
    if (error instanceof ExecutionRevokedError) throw error
    if (error instanceof LlmCapacityExhaustedError) {
      trace.decision('budget', {
        usedLlm: error.attemptsStarted > 0,
        error: 'per-hour model-call cap reached',
      })
      return null
    }
    trace.decision('reflect', { usedLlm: true, error: brief(error) })
    return null
  }
}

function decisionClock(
  event: OperationalGameEvent,
): Pick<DecisionRecord, 'absTicks' | 'simDay' | 'simHour' | 'causedBy'> {
  const clock = simClockFromContext(event.sim_context)
  return {
    absTicks: clock.absTicks,
    simDay: clock.simDay,
    simHour: clock.simHour,
    causedBy: stringValue(event.payload['caused_by']) || null,
  }
}

/** One operational settlement per admitted initial event, even if the HTTP request is replayed. */
function turnDecision(ctx: DecideCtx, fields: DecisionRecord = {}): DecisionRecord {
  return {
    eventId: ctx.event.event_id,
    idempotencyKey: `turn:${ctx.event.event_id}`,
    trigger: ctx.event.type,
    ...decisionClock(ctx.event),
    ...fields,
  }
}

async function settleNoLease(
  ctx: DecideCtx,
  usedLlm: boolean,
  error: string,
  provider = 'drive',
): Promise<DecideResult> {
  if (ctx.event.urgent || ctx.event.type === 'queue_idle') {
    return errorEnvelope(
      200,
      'DECISION_BUSY',
      error,
      'retry the same immutable event',
      true,
    )
  }
  const responseOptions = { usedLlm, provider, error }
  const result = responseResult(ctx.event.event_id, 'busy', responseOptions)
  await ctx.deps.ports.noteDecision(
    ctx.fence,
    turnDecision(ctx, {
    source: 'no_lease',
    usedLlm,
    }),
    ingressSettlement(ctx.deps, result),
  )
  return respond(ctx.trace, ctx.event.event_id, 'busy', 'no_lease', responseOptions)
}

async function releaseLeaseBestEffort(
  ports: DecidePorts,
  fence: ExecutionFence,
): Promise<void> {
  try {
    await ports.releaseLease(fence)
  } catch (error) {
    console.error('[decide] failed to release lease', error)
  }
}

async function settlePersistenceError(
  ctx: DecideCtx,
  usedLlm: boolean,
  error: string,
): Promise<DecideResult> {
  await releaseLeaseBestEffort(
    ctx.deps.ports,
    ctx.fence,
  )
  ctx.trace.decision('error', { usedLlm, error })
  return errorEnvelope(200, 'INGRESS_FINALIZATION_FAILED', error, undefined, true)
}

export function runIdentityFor(sim: SimConfig, config: DecideConfig): RunIdentity {
  const identity = {
    provider: sim.provider,
    model: sim.model as string,
    codeVersion:
      process.env['SIMS4AI_CODE_VERSION'] ?? process.env['VERCEL_GIT_COMMIT_SHA'] ?? null,
    params: {
      budgetUsd: sim.budgetUsd,
      maxLlmCallsPerHour: config.maxLlmCallsPerHour,
      minResponseIntervalS: sim.minResponseIntervalS,
      memoryFlushIntervalDays: sim.memoryFlushIntervalDays,
      soulReflectionIntervalDays: sim.soulReflectionIntervalDays,
      comfortNeed: config.comfortNeed,
      criticalNeed: config.criticalNeed,
      maxConsecutive: config.maxConsecutive,
      leaseTtlSeconds: config.leaseTtlSeconds,
      dedupeTtlSeconds: config.dedupeTtlSeconds,
      maxTokens: config.maxTokens,
      blockedTools: [...config.blockedTools],
      baseUrlDigest:
        config.baseUrl === null ? null : createHash('sha256').update(config.baseUrl).digest('hex'),
    },
  }
  return { ...identity, configDigest: configDigest(identity) }
}

const brief = (error: unknown): string =>
  (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300)

const recordValue = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const stringValue = (value: unknown): string | null => (typeof value === 'string' ? value : null)

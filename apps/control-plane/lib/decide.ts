import { createHash } from 'node:crypto'

import { z } from 'zod'

import type { Db } from '../../../packages/db/index'
import {
  acquireLease,
  claim,
  consecutiveSameAction,
  finishLlmAttempt as finishLlmAttemptDb,
  noteDecision,
  recentActionIds,
  recordModHealth,
  releaseLease,
  renewLease,
  secondsSinceLastDecision,
  spendSince,
  tryBeginLlmAttempt,
  type DecisionRecord,
  type IngressClaim,
  type IngressSettlement,
  type ReservedSchedules,
  type ScheduleReservation,
  type ScheduleState,
  type Scope,
  type SoulWorkCommit,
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
  type SurvivalFallbackCause,
} from './actions'
import { parkTurn as parkAgentTurn, type NewAgentState } from './agent'
import type { OwnershipResult, Tenant } from './auth'
import { getSim, type SimConfig } from './control'
import {
  createActDispatch,
  createSetAspirationDispatch,
  type SetAspirationDispatch,
  type WireToolCall,
} from './dispatch'
import {
  generate,
  LlmCapacityExhaustedError,
  type GenerateResult,
  type ProviderAttemptIdentity,
  type ProviderAttemptOutcome,
  type ProviderConfig,
} from './llm'
import { memoryStageLabel, memoryStageOrdinal, MEMORY_STAGES, TEEN_ORDINAL } from './life-stage'
import {
  currentStageView,
  formatMemories,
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
import { admitGeneration } from './generation-admission'
import {
  nullableAbsTicksSchema,
  nullableSimHourSchema,
  nullableSimTimeSchema,
  nullableWeekdaySchema,
} from './sim-clock'

const recordOf = z.record(z.string(), z.unknown())
export const wirePlayerIdSchema = z.string().regex(/^player-[0-9a-f]{32}$/)
export const wireSimIdSchema = z.string().regex(/^[1-9]\d*$/)
export const wireUuidSchema = z.string().uuid().refine(
  (value) => value === value.toLowerCase(),
  'must be a canonical lowercase UUID',
)
export const worldClockSchema = z.object({
  day: nullableWeekdaySchema,
  sim_time: nullableSimTimeSchema,
  abs_ticks: nullableAbsTicksSchema,
  game_speed: z.number().finite(),
}).passthrough()
const traceWorldSchema = worldClockSchema.extend({
  household_funds: z.number().finite().optional(),
})
const simContextSchema = z.object({
  sim_name: z.string(),
  age: z.string(),
  mood: z.object({ name: z.string(), intensity: z.number().int() }).strict(),
  needs: z.record(z.string(), z.number().finite()),
  traits: z.array(z.string()),
  skills: z.record(z.string(), z.number().finite()),
  relationships: z.array(recordOf),
  career: recordOf.nullable(),
  location: z.object({ current: z.string().nullable() }).passthrough(),
  on_lot: z.boolean(),
  is_idle: z.boolean(),
  world: traceWorldSchema,
}).passthrough()
const gameTimeSchema = z.object({
  sim_day: nullableWeekdaySchema,
  sim_hour: nullableSimHourSchema,
  abs_ticks: nullableAbsTicksSchema,
}).strict()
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
const modHealthSchema = z.object({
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

export const gameEventSchema = z.object({
  event_id: wireUuidSchema,
  type: z.string().min(1),
  dedupe_key: z.string().nullish(),
  scope: z.object({
    player_id: wirePlayerIdSchema,
    sim_id: wireSimIdSchema,
  }).strict(),
  ts: z.number().finite(),
  game_time: gameTimeSchema,
  on_lot: z.boolean(),
  game_speed: z.number().finite(),
  urgent: z.boolean(),
  payload: recordOf,
  sim_context: simContextSchema,
  available_actions: z.array(availableActionSchema),
  available_actions_health: availableActionsHealthSchema,
  mod_health: modHealthSchema,
}).strict()
export type GameEvent = z.infer<typeof gameEventSchema>

export interface EventResponseBody {
  request_id: string
  reply: string
  provider: string
  tool_calls: WireToolCall[]
  decision: string
}

export interface ErrorResponseBody {
  error: { code: string; message: string; hint?: string; retryable?: boolean }
}

export interface DecideResult {
  status: number
  body: EventResponseBody | ErrorResponseBody
  provider: string | null
}

export function deriveDedupeKey(event: GameEvent): string {
  const simId = event.scope.sim_id || '?'
  const day = String(event.game_time['sim_day'] ?? '?')
  const hour = String(event.game_time['sim_hour'] ?? '?')
  return `${event.type}:${simId}:${day}:${hour}`
}

export interface DecideConfig {
  actThreshold: number
  comfortNeed: number
  criticalNeed: number
  maxConsecutive: number
  leaseTtlSeconds: number
  dedupeTtlSeconds: number
  maxLlmCallsPerHour: number
  maxTokens: number
  blockedTools: readonly string[]
  baseUrl: string | null
  credentialKey: string | null
}

export const DEFAULT_CONFIG: DecideConfig = {
  actThreshold: 20,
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
    return typeof value === 'number' && Number.isFinite(value)
      ? value
      : fallback
  }
  return {
    actThreshold: num('act_threshold', cfg.actThreshold),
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

export interface DecidePorts {
  verifyOwnership(tenant: Tenant, playerId: string): Promise<OwnershipResult>
  getSim(userId: string, scope: { playerId: string; simId: string }): Promise<SimConfig | null>
  providerCredential(tenant: Tenant, key: string): Promise<string | null>
  prepareSchedules(
    scope: Scope,
    nowTicks: number,
    capturedAt: number,
    observedStage: number | null,
  ): Promise<ScheduleState | null>
  reserveScheduledWork(
    scope: Scope,
    nowTicks: number,
    options: {
      memoryIntervalTicks: number
      soulIntervalTicks: number
      observedStage: number | null
      claimOwner: string
      claimTtlSeconds: number
      aspirationStage: number
    },
  ): Promise<ReservedSchedules>
  releaseScheduledWork(reservation: ScheduleReservation): Promise<void>
  commitMemoryWork(
    scope: Scope, reservation: ScheduleReservation, memory: { stage: string; body: string },
  ): Promise<boolean>
  commitSoulWork(scope: Scope, reservation: ScheduleReservation, soul: string): Promise<boolean>
  commitStageFinalPeriod(
    scope: Scope, reservation: ScheduleReservation, memory: { stage: string; body: string },
  ): Promise<ScheduleReservation | null>
  advanceStageAfterMemory(
    scope: Scope, reservation: ScheduleReservation,
  ): Promise<ScheduleReservation | null>
  commitStageWork(
    scope: Scope,
    reservation: ScheduleReservation,
    summary: { stage: string; body: string } | null,
  ): Promise<boolean>
  loadMemories(scope: Scope): Promise<MemoryRow[]>
  recordModHealth(
    scope: Scope,
    eventId: string,
    snapshot: Record<string, unknown>,
    healthy: boolean,
    absTicks: number | null,
    capturedAt: number,
  ): Promise<void>
  claim(
    dedupeKey: string,
    scope: Scope,
    eventId: string,
    ttlSeconds: number,
  ): Promise<'ok' | 'same_request' | 'duplicate'>
  acquireLease(scope: Scope, requestId: string, ttlSeconds: number): Promise<boolean>
  releaseLease(scope: Scope, requestId: string): Promise<void>
  renewLease(scope: Scope, requestId: string, ttlSeconds: number): Promise<boolean>
  parkTurn(
    state: NewAgentState,
    decisions?: readonly DecisionRecord[],
    ingress?: IngressSettlement,
    soulWork?: SoulWorkCommit,
  ): Promise<boolean>
  recentActionIds(scope: Scope): Promise<string[]>
  consecutiveSameAction(scope: Scope, actionId: string): Promise<number>
  noteDecision(scope: Scope, opts: DecisionRecord, ingress?: IngressSettlement): Promise<void>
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
  spendSince(scope: Scope, since: number): Promise<string>
  generate: typeof generate
}

export function defaultPorts(db: Db): DecidePorts {
  return {
    async verifyOwnership(tenant, playerId) {
      const { verifyOwnership } = await import('./auth')
      return verifyOwnership(db, tenant, playerId)
    },
    getSim: (userId, scope) => getSim(db, userId, scope),
    async providerCredential(tenant, key) {
      const { providerCredential } = await import('./auth')
      return providerCredential(db, tenant, key)
    },
    async prepareSchedules(scope, nowTicks, capturedAt, observedStage) {
      const { prepareSchedules } = await import('../../../packages/db/ledger')
      return prepareSchedules(db, scope, nowTicks, capturedAt, observedStage)
    },
    async reserveScheduledWork(scope, nowTicks, options) {
      const { reserveScheduledWork } = await import('../../../packages/db/ledger')
      return reserveScheduledWork(db, scope, nowTicks, options)
    },
    async releaseScheduledWork(reservation) {
      const { releaseScheduledWork } = await import('../../../packages/db/ledger')
      return releaseScheduledWork(db, reservation)
    },
    async commitMemoryWork(scope, reservation, memory) {
      const { commitMemoryWork } = await import('../../../packages/db/ledger')
      return commitMemoryWork(db, scope, reservation, memory)
    },
    async commitSoulWork(scope, reservation, soul) {
      const { commitSoulWork } = await import('../../../packages/db/ledger')
      return commitSoulWork(db, scope, reservation, soul)
    },
    async commitStageFinalPeriod(scope, reservation, memory) {
      const { commitStageFinalPeriod } = await import('../../../packages/db/ledger')
      return commitStageFinalPeriod(db, scope, reservation, memory)
    },
    async advanceStageAfterMemory(scope, reservation) {
      const { advanceStageAfterMemory } = await import('../../../packages/db/ledger')
      return advanceStageAfterMemory(db, scope, reservation)
    },
    async commitStageWork(scope, reservation, summary) {
      const { commitStageWork } = await import('../../../packages/db/ledger')
      return commitStageWork(db, scope, reservation, summary)
    },
    async loadMemories(scope) {
      const { loadMemories } = await import('./memories')
      return loadMemories(db, { playerId: scope[0], simId: scope[1] })
    },
    recordModHealth: (scope, eventId, snapshot, healthy, absTicks, capturedAt) =>
      recordModHealth(db, scope, eventId, snapshot, healthy, absTicks, capturedAt),
    claim: (key, scope, eventId, ttl) => claim(db, key, scope, eventId, ttl),
    acquireLease: (scope, requestId, ttl) => acquireLease(db, scope, requestId, ttl),
    releaseLease: (scope, requestId) => releaseLease(db, scope, requestId),
    renewLease: (scope, requestId, ttlSeconds) => renewLease(db, scope, requestId, ttlSeconds),
    parkTurn: (state, decisions, ingress, soulWork) =>
      parkAgentTurn(db, state, decisions, ingress, soulWork),
    recentActionIds: (scope) => recentActionIds(db, scope),
    consecutiveSameAction: (scope, actionId) => consecutiveSameAction(db, scope, actionId),
    noteDecision: (scope, opts, ingress) => noteDecision(db, scope, opts, ingress),
    tryBeginLlmAttempt: (scope, limit, attempt) =>
      tryBeginLlmAttempt(db, scope, limit, attempt),
    async finishLlmAttempt(scope, attemptId, outcome, error) {
      await finishLlmAttemptDb(db, scope, attemptId, outcome, error)
    },
    secondsSinceLastDecision: (scope) => secondsSinceLastDecision(db, scope),
    recentLife: (scope, opts) => loadRecentLife(db, scope, opts),
    spendSince: (scope, since) => spendSince(db, scope, since),
    generate,
  }
}

export interface DecideDeps {
  ports: DecidePorts
  recorder: Recorder
  tenant: Tenant
  deadline: RequestDeadline
  ingress?: IngressClaim
  config?: Partial<DecideConfig>
}

function respond(
  trace: DecisionTrace,
  eventId: string,
  decision: string,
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
  decision: string,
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
    body: {
      request_id: eventId,
      reply: opts.reply ?? '',
      provider,
      tool_calls: opts.toolCalls ?? [],
      decision,
    },
  }
}

const unrecordedNoop = (eventId: string): DecideResult => ({
  status: 200,
  provider: 'drive',
  body: { request_id: eventId, reply: '', provider: 'drive', tool_calls: [], decision: 'noop' },
})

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

function ingressSettlement(
  deps: DecideDeps,
  result: DecideResult,
): IngressSettlement | undefined {
  if (deps.ingress === undefined) return undefined
  return {
    claim: deps.ingress,
    response: {
      responseText: JSON.stringify(result.body),
      status: result.status,
      provider: result.provider,
    },
  }
}

export async function decideEvent(raw: unknown, deps: DecideDeps): Promise<DecideResult> {
  const parsed = gameEventSchema.safeParse(raw)
  if (!parsed.success) {
    return errorEnvelope(
      400,
      'INVALID_EVENT',
      parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 300),
      'the mod and the server disagree about the event schema; update the mod',
    )
  }
  const event = parsed.data
  const trace = new DecisionTrace(deps.recorder, event)
  return gatedDecide(event, event.dedupe_key ?? deriveDedupeKey(event), trace, deps)
}

async function gatedDecide(
  event: GameEvent,
  dedupeKey: string,
  trace: DecisionTrace,
  deps: DecideDeps,
): Promise<DecideResult> {
  const { ports, tenant } = deps
  const eventId = event.event_id
  const playerId = event.scope.player_id
  const simId = event.scope.sim_id
  const scope: Scope = [playerId, simId]
  let owned: OwnershipResult
  try {
    owned = await ports.verifyOwnership(tenant, playerId)
  } catch (error) {
    // Ownership is the authentication boundary. Never emit under an unverified body scope.
    return errorEnvelope(200, 'OWNERSHIP_UNAVAILABLE', brief(error), undefined, true)
  }
  if (!owned.ok) {
    return errorEnvelope(403, 'NOT_YOUR_SIM', 'this player belongs to another account')
  }

  try {
    return await authorizedDecide(event, dedupeKey, trace, deps, scope)
  } catch (error) {
    const message = brief(error)
    try {
      await ports.releaseLease(scope, eventId)
    } catch {
      // The original failure is the useful one; cleanup must not replace it.
    }
    trace.begin({ dedupeKey })
    trace.decision('error', { error: message })
    const result = errorEnvelope(200, 'DECISION_ERROR', message)
    try {
      await ports.noteDecision(scope, {
        eventId,
        idempotencyKey: `ingress-error:${eventId}`,
        source: 'ingress_error',
        trigger: event.type,
        ...decisionClock(event),
      }, ingressSettlement(deps, result))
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
  event: GameEvent,
  dedupeKey: string,
  trace: DecisionTrace,
  deps: DecideDeps,
  scope: Scope,
): Promise<DecideResult> {
  const { ports } = deps
  const [playerId, simId] = scope
  const eventId = event.event_id
  // Only household synchronization may register a Sim. An unknown event target remains inert.
  const sim = await ports.getSim(deps.tenant.userId, { playerId, simId })
  if (sim === null) return unrecordedNoop(eventId)
  if (sim.status !== 'enabled') {
    return unrecordedNoop(eventId)
  }

  const config = resolveConfig(sim, deps.config ?? {})
  const ingress = normalizeIngress(event)
  const runIdentity = runIdentityFor(sim, config)
  trace.setRunIdentity(runIdentity)
  const heartbeatBusy = event.type === 'heartbeat' && event.sim_context['is_idle'] !== true
  const paced = !heartbeatBusy && !ingress.urgent && event.type !== 'queue_idle'
    && sim.minResponseIntervalS !== null && sim.minResponseIntervalS > 0
  // Read the tempo clock before journaling this event's witnessed autonomy, or the new row would
  // make the event throttle itself.
  const since = paced ? await ports.secondsSinceLastDecision(scope) : null
  if (heartbeatBusy) return unrecordedNoop(eventId)
  if (paced && since !== null && since < sim.minResponseIntervalS!) {
    return unrecordedNoop(eventId)
  }

  trace.begin({ dedupeKey })
  try {
    await ports.recordModHealth(
      scope,
      eventId,
      event.mod_health,
      event.mod_health.healthy,
      event.game_time.abs_ticks,
      event.ts,
    )
  } catch (error) {
    trace.noteError(`mod health persistence failed: ${brief(error)}`)
  }
  trace.runtimeHealth(event.mod_health)
  const witnessed = witnessedAutonomy(event)
  if (witnessed !== undefined) await ports.noteDecision(scope, witnessed)
  if (!event.on_lot) {
    const result = respond(trace, eventId, 'off_lot', 'off_lot')
    await ports.noteDecision(
      scope,
      { eventId, trigger: event.type, ...decisionClock(event) },
      ingressSettlement(deps, result),
    )
    return result
  }
  if (event.game_speed > 1) {
    const result = respond(trace, eventId, 'noop', 'fast_forward')
    await ports.noteDecision(
      scope,
      { eventId, trigger: event.type, ...decisionClock(event) },
      ingressSettlement(deps, result),
    )
    return result
  }
  if (await ports.claim(dedupeKey, scope, eventId, config.dedupeTtlSeconds) === 'duplicate') {
    const result = respond(trace, eventId, 'deduped', 'deduped')
    await ports.noteDecision(
      scope,
      { eventId, trigger: event.type, ...decisionClock(event) },
      ingressSettlement(deps, result),
    )
    return result
  }
  const ctx: DecideCtx = {
    event, ingress, scope, sim, config, runIdentity, trace, deps, sameRequestSpendUsd: [],
  }
  return modelDecide(ctx)
}

const STATE_DETAIL_LIMIT = 4
const STATE_DETAIL_CHARS = 120
const DROPPED_STATE_FIELDS = new Set([
  'id', 'uid', 'uuid', 'hash', 'token', 'urgent', 'urgency', 'autonomous', 'autonomy',
  'truncated', 'truncation', 'private', 'debug', 'dedupe', 'generation', 'scope',
])
const DROPPED_STATE_WORDS = new Set([
  'event', 'resolver', 'id', 'uid', 'uuid', 'hash', 'token', 'type', 'set', 'enum',
  'class', 'test', 'mod', 'game', 'games', 'gameplay', 'simulation', 'player',
  'plumbbob', 'simlish', 'ea',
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
const FORBIDDEN_STATE_PROSE = /\b(?:game|the\s+sims|video\s+game|simulation|simlish|plumbbob|player|needs\s+bars|ea\s+games?|mod|npc|zone\s+id|sim-hour)\b/i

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
  return value.startsWith('_')
    || identifierWords(value).some((word) => DROPPED_STATE_FIELDS.has(word))
}

function safeStateValue(value: string): string | null {
  let clean = value.trim().replace(/\s+/g, ' ')
  if (clean === '') return null
  if (/^[A-Za-z\d_.:-]+$/.test(clean)) clean = humanizeStateIdentifier(clean)
  clean = clean
    .replace(/\bthe\s+sims\b/gi, 'people')
    .replace(/\bvideo\s+game\b/gi, 'world')
    .replace(/\bea\s+games?\b/gi, '')
    .replace(/\bsims?\b/gi, (word) => word.toLowerCase() === 'sims' ? 'people' : 'person')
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
    change: change === '' || FORBIDDEN_STATE_PROSE.test(change)
      ? 'Something around you changed'
      : change,
    details,
  }
}

function modelFacingEvent(event: GameEvent): ModelFacingEvent {
  if (event.type === 'queue_idle') {
    return { kind: 'queue_idle', causedByLabel: stringValue(event.payload['caused_by_label']) }
  }
  if (event.type === 'intrusive_thought') {
    return { kind: 'intrusive_thought', message: stringValue(event.payload['message']) ?? '' }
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
      target: event.payload['to_me'] === true
        ? { kind: 'you' }
        : targetName === null ? null : { kind: 'named', name: targetName },
    }
  }
  return projectStateChange(event.type, event.payload)
}

function witnessedAutonomy(
  event: GameEvent,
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
    actionHash: event.type,
    actionLabel: label.trim(),
    description: null,
    usedLlm: false,
    ...decisionClock(event),
  }
}

interface DecideCtx {
  event: GameEvent
  ingress: IngressSignals
  scope: Scope
  sim: SimConfig
  config: DecideConfig
  runIdentity: RunIdentity
  trace: DecisionTrace
  deps: DecideDeps
  sameRequestSpendUsd: string[]
}

interface PromptState {
  soul: string
  memories: string
  recentJournal: string
  sinceAbsTicks: number | null
  sinceDecisionId: number | null
}

interface ScheduledDispatch {
  call: WireToolCall
  label: string
  decisionUid: string
  journal?: DecisionRecord
  afterPark?: () => Promise<void>
  soulWork?: StagedSoulWork
}

interface StagedSoulWork extends SoulWorkCommit {
  settled: boolean
}

type ParkResult = 'parked' | 'no_lease' | 'persistence_error'

const DAY_TICKS = 2_160_000

async function modelDecide(ctx: DecideCtx): Promise<DecideResult> {
  const { event, scope, sim, config, runIdentity, trace, deps } = ctx
  const { ports } = deps
  const eventId = event.event_id

  if (!await ports.acquireLease(scope, eventId, config.leaseTtlSeconds)) {
    return settleNoLease(ctx, false, 'lease unavailable before generation')
  }

  const nowTicks = event.game_time.abs_ticks
  const ageOrdinal = memoryStageOrdinal(event.sim_context['age'])
  const schedules = nowTicks === null || nowTicks < 0
    ? null
    : await ports.prepareSchedules(scope, nowTicks, event.ts, ageOrdinal)
  const scheduledCtx: DecideCtx = schedules === null
    ? ctx
    : { ...ctx, sim: { ...sim, soul: schedules.soul } }
  let snapshot = await promptState(
    scheduledCtx,
    nowTicks,
    schedules?.memoryWindowStartTicks ?? sim.memoryWindowStartTicks,
    schedules?.memoryCursorId ?? sim.memoryCursorId,
  )

  const credentialKey = credentialKeyFor(sim.provider, config.credentialKey)
  const apiKey = await ports.providerCredential(deps.tenant, credentialKey)
  if (!apiKey || !sim.model) {
    trace.noteError(`model unavailable: ${!sim.model ? 'no model' : `no credential ${credentialKey}`}`)
    return driveDecide(ctx, {
      cause: 'model_unavailable', usedLlm: false, leaseHeld: true, prompt: snapshot,
    })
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
  const stagedSoul = scheduled.find((dispatch) => dispatch.soulWork !== undefined)?.soulWork
  if (stagedSoul !== undefined) snapshot = { ...snapshot, soul: stagedSoul.soul }

  const actions = event.available_actions_health.status === 'unavailable'
    ? []
    : event.available_actions
  if (event.available_actions_health.status === 'unavailable') {
    trace.noteError(`action menu unavailable: ${event.available_actions_health.reasons.join('; ')}`)
  }
  const ranked = rankActions(actions, event.sim_context, {
    comfort: config.comfortNeed,
    critical: config.criticalNeed,
    recentIds: await ports.recentActionIds(scope),
    extraBlocked: config.blockedTools,
  })
  const menuText = formatActionMenu(ranked)
  trace.menu({
    offered: actions.length,
    blocked: countBlocked(actions, config.blockedTools),
    ranked: ranked.length,
  })

  const generation = buildGeneration({
    kind: 'autonomous',
    prompt: {
      simContext: event.sim_context,
      soul: snapshot.soul,
      memories: snapshot.memories,
      recentJournal: snapshot.recentJournal,
      actionMenu: menuText,
      menuTruncated: ctx.ingress.menuTruncated,
    },
    event: modelFacingEvent(event),
  })

  const provider: ProviderConfig = {
    provider: sim.provider ?? 'openrouter',
    model: sim.model,
    apiKey,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
  }
  const admission = await admitGeneration({
    scope,
    requestId: eventId,
    budgetUsd: sim.budgetUsd,
    sameRequestSpendUsd: ctx.sameRequestSpendUsd,
    deadline: deps.deadline,
    leaseTtlSeconds: config.leaseTtlSeconds,
    spendSince: ports.spendSince,
    renewLease: ports.renewLease,
  })
  if (admission.kind === 'budget') {
    return driveDecide(ctx, {
      cause: 'budget', usedLlm: false, leaseHeld: true,
      detail: admission.error, prompt: snapshot, extras: scheduled,
    })
  }
  if (admission.kind === 'deadline') {
    trace.noteError('request deadline exhausted before generation')
    return driveDecide(ctx, {
      cause: 'model_unavailable', usedLlm: false, leaseHeld: true,
      prompt: snapshot, extras: scheduled,
    })
  }
  if (admission.kind === 'no_lease') {
    return settleNoLease(ctx, false, 'lease expired before generation')
  }

  let reply: GenerateResult
  try {
    reply = await ports.generate(provider, {
      system: generation.system,
      messages: generation.messages,
      maxTokens: config.maxTokens,
      timeoutMs: admission.timeoutMs,
      runConfigDigest: runIdentity.configDigest,
      beginAttempt: (attempt) =>
        ports.tryBeginLlmAttempt(scope, config.maxLlmCallsPerHour, attempt),
      finishAttempt: (attemptId, outcome, error) =>
        ports.finishLlmAttempt(scope, attemptId, outcome, error),
      ...(ranked.length > 0 ? { tools: [buildActTool(ranked)] } : {}),
    })
  } catch (error) {
    if (error instanceof LlmCapacityExhaustedError) {
      trace.noteError('per-hour model-call cap reached')
      return driveDecide(ctx, {
        cause: 'rate_cap',
        usedLlm: error.attemptsStarted > 0,
        leaseHeld: true,
        prompt: snapshot,
        extras: scheduled,
      })
    }
    return driveDecide(ctx, {
      cause: 'provider_error',
      usedLlm: true,
      leaseHeld: true,
      prompt: snapshot,
      extras: scheduled,
    })
  }

  const output = interpretAutonomousOutput(reply.text, reply.toolCalls, ranked)
  trace.llmCall({ ...reply.meta }, {
    ...(output.kind === 'malformed'
      ? { outcome: 'malformed_generation', error: output.error }
      : {}),
    promptLayers: generation.layers,
    messages: generation.messages,
    rawResponse: reply.rawResponse,
    responseText: safeJson({ text: reply.text, tool_calls: reply.toolCalls }),
  })

  if (output.kind === 'rejected_action' || output.kind === 'malformed') {
    const rejected = output.kind === 'rejected_action'
    const decision = turnDecision(ctx, {
      source: rejected ? 'rejected_action' : 'malformed_generation',
      usedLlm: true,
      ...(rejected ? { description: output.sentence } : {}),
    })
    const responseOptions = {
      usedLlm: true,
      provider: reply.meta.provider,
      reply: rejected ? output.sentence : '',
      reason: rejected ? output.sentence : null,
      ...(rejected ? {} : { error: output.error }),
      toolCalls: scheduled.map((item) => item.call),
    }
    const successResult = responseResult(
      eventId,
      rejected ? 'noop' : 'error',
      responseOptions,
    )
    let scheduledParked = false
    if (scheduled.length > 0) {
      const parked = await parkDispatches(
        ctx, scheduled, snapshot, false, decision, successResult,
      )
      if (parked === 'no_lease') {
        return settleNoLease(ctx, true, 'lease expired before scheduled dispatch', reply.meta.provider)
      }
      if (parked === 'persistence_error') {
        return settlePersistenceError(
          ctx, true, 'could not persist scheduled dispatches',
        )
      }
      scheduledParked = true
      await recordParkedDispatches(scheduled)
    } else {
      await ports.noteDecision(scope, decision, ingressSettlement(deps, successResult))
      await ports.releaseLease(scope, eventId)
    }
    return respond(
      trace,
      eventId,
      rejected ? 'noop' : 'error',
      rejected ? 'rejected_action' : 'error',
      { ...responseOptions, toolCalls: scheduledParked ? responseOptions.toolCalls : [] },
    )
  }
  if (output.kind === 'noop') {
    if (hasCriticalNeed(event.sim_context, config.criticalNeed)) {
      return driveDecide(ctx, {
        cause: 'critical_noop',
        detail: output.sentence,
        usedLlm: true,
        leaseHeld: true,
        prompt: snapshot,
        extras: scheduled,
      })
    }
    const decision = turnDecision(ctx, {
      source: 'noop',
      description: output.sentence,
      usedLlm: true,
    })
    const responseOptions = {
      usedLlm: true,
      provider: reply.meta.provider,
      reply: output.sentence,
      reason: output.sentence,
      toolCalls: scheduled.map((item) => item.call),
    }
    const successResult = responseResult(eventId, 'noop', responseOptions)
    if (scheduled.length > 0) {
      const parked = await parkDispatches(
        ctx, scheduled, snapshot, false, decision, successResult,
      )
      if (parked === 'no_lease') {
        return settleNoLease(ctx, true, 'lease expired before scheduled dispatch', reply.meta.provider)
      }
      if (parked === 'persistence_error') {
        return settlePersistenceError(
          ctx, true, 'could not persist scheduled dispatches',
        )
      }
      await recordParkedDispatches(scheduled)
    } else {
      await ports.noteDecision(scope, decision, ingressSettlement(deps, successResult))
      await ports.releaseLease(scope, eventId)
    }
    return respond(trace, eventId, 'noop', 'noop', responseOptions)
  }

  const selected = output.call
  const actionId = String(selected.args?.['action_id'] ?? '')
  const reason = output.sentence
  const action = ranked.find((item) => item.id === actionId)
  const call = createActDispatch(
    actionId,
    reason,
    event.sim_context['is_idle'] === false,
  )
  const dispatches = [
    ...scheduled,
    { call, label: action?.label ?? '', decisionUid: trace.decisionUid },
  ]
  const responseOptions = {
    usedLlm: true,
    provider: reply.meta.provider,
    reply: reason,
    reason,
    actionId,
    actionLabel: action?.label ?? null,
    toolCalls: dispatches.map((item) => item.call),
  }
  const successResult = responseResult(eventId, 'act', responseOptions)
  const parked = await parkDispatches(ctx, dispatches, snapshot, true, turnDecision(ctx, {
    source: 'act',
    dispatchId: call.id,
    actionHash: actionId,
    actionLabel: action?.label ?? null,
    description: reason,
    usedLlm: true,
  }), successResult)
  if (parked === 'no_lease') {
    return settleNoLease(ctx, true, 'lease expired before dispatch', reply.meta.provider)
  }
  if (parked === 'persistence_error') {
    return settlePersistenceError(
      ctx, true, 'could not persist dispatched turn',
    )
  }
  await recordParkedDispatches(scheduled)
  trace.toolCall('act', call.args, { dispatchId: call.id })
  return respond(trace, eventId, 'act', 'act', responseOptions)
  } finally {
    await releaseUnsettledSoulWork(ctx, scheduled)
  }
}

async function driveDecide(
  ctx: DecideCtx,
  options: {
    cause: SurvivalFallbackCause
    detail?: string
    usedLlm: boolean
    leaseHeld?: boolean
    prompt?: PromptState
    extras?: ScheduledDispatch[]
  },
): Promise<DecideResult> {
  const { event, scope, config, trace, deps } = ctx
  const recordedOutcome = survivalFallbackOutcome(options.cause)
  const causeDetail = survivalFallbackDetail(options.cause, options.detail)
  const { ports } = deps
  const eventId = event.event_id
  if (!options.leaseHeld && !await ports.acquireLease(scope, eventId, config.leaseTtlSeconds)) {
    return settleNoLease(ctx, options.usedLlm, 'lease unavailable before survival fallback')
  }

  const actions = event.available_actions_health.status === 'unavailable'
    ? []
    : event.available_actions
  trace.menu({ offered: actions.length, blocked: countBlocked(actions, config.blockedTools) })
  const top = bestAction(actions, event.sim_context, {
    threshold: config.actThreshold,
    comfort: config.comfortNeed,
    critical: config.criticalNeed,
    recentIds: await ports.recentActionIds(scope),
    extraBlocked: config.blockedTools,
  })
  if (top === null) {
    const decision = turnDecision(ctx, {
      source: 'fallback_no_actions',
      usedLlm: options.usedLlm,
    })
    const extras = options.extras ?? []
    const responseOptions = {
      usedLlm: options.usedLlm,
      error: causeDetail,
      toolCalls: extras.map((item) => item.call),
    }
    const successResult = responseResult(eventId, 'noop', responseOptions)
    let parked = false
    if (extras.length > 0) {
      const prompt = options.prompt ?? await promptState(
        ctx,
        event.game_time.abs_ticks,
        ctx.sim.memoryWindowStartTicks,
        ctx.sim.memoryCursorId,
      )
      const result = await parkDispatches(
        ctx, extras, prompt, false, decision, successResult,
      )
      if (result === 'no_lease') {
        return settleNoLease(ctx, options.usedLlm, 'lease expired before scheduled dispatch')
      }
      if (result === 'persistence_error') {
        return settlePersistenceError(
          ctx, options.usedLlm, `${causeDetail}; could not persist scheduled dispatches`,
        )
      }
      parked = true
      await recordParkedDispatches(extras)
    }
    if (!parked) {
      await ports.noteDecision(scope, decision, ingressSettlement(deps, successResult))
      await ports.releaseLease(scope, eventId)
    }
    return respond(trace, eventId, 'noop', 'no_actions', {
      ...responseOptions,
      toolCalls: parked ? responseOptions.toolCalls : [],
    })
  }
  if (await ports.consecutiveSameAction(scope, top.id) >= config.maxConsecutive) {
    const decision = turnDecision(ctx, {
      source: 'loop_guard',
      actionHash: top.id,
      actionLabel: top.label,
      usedLlm: options.usedLlm,
    })
    const extras = options.extras ?? []
    const responseOptions = {
      usedLlm: options.usedLlm,
      error: causeDetail,
      actionId: top.id,
      actionLabel: top.label,
      toolCalls: extras.map((item) => item.call),
    }
    const successResult = responseResult(eventId, 'loop_capped', responseOptions)
    let parked = false
    if (extras.length > 0) {
      const prompt = options.prompt ?? await promptState(
        ctx,
        event.game_time.abs_ticks,
        ctx.sim.memoryWindowStartTicks,
        ctx.sim.memoryCursorId,
      )
      const result = await parkDispatches(
        ctx, extras, prompt, false, decision, successResult,
      )
      if (result === 'no_lease') {
        return settleNoLease(ctx, options.usedLlm, 'lease expired before scheduled dispatch')
      }
      if (result === 'persistence_error') {
        return settlePersistenceError(
          ctx, options.usedLlm, `${causeDetail}; could not persist scheduled dispatches`,
        )
      }
      parked = true
      await recordParkedDispatches(extras)
    }
    if (!parked) {
      await ports.noteDecision(scope, decision, ingressSettlement(deps, successResult))
      await ports.releaseLease(scope, eventId)
    }
    return respond(trace, eventId, 'loop_capped', 'loop_guard', {
      ...responseOptions,
      toolCalls: parked ? responseOptions.toolCalls : [],
    })
  }

  const call = createActDispatch(
    top.id,
    '',
    event.sim_context['is_idle'] === false,
  )
  const prompt = options.prompt ?? await promptState(
    ctx,
    event.game_time.abs_ticks,
    ctx.sim.memoryWindowStartTicks,
    ctx.sim.memoryCursorId,
  )
  const dispatches = [
    ...(options.extras ?? []),
    { call, label: top.label, decisionUid: trace.decisionUid },
  ]
  const responseOptions = {
    usedLlm: options.usedLlm,
    error: causeDetail,
    actionId: top.id,
    actionLabel: top.label,
    toolCalls: dispatches.map((item) => item.call),
  }
  const successResult = responseResult(eventId, 'act', responseOptions)
  const parked = await parkDispatches(ctx, dispatches, prompt, true, turnDecision(ctx, {
      source: recordedOutcome,
      dispatchId: call.id,
      actionHash: top.id,
      actionLabel: top.label,
      usedLlm: options.usedLlm,
    }), successResult)
  if (parked === 'no_lease') {
    return settleNoLease(ctx, options.usedLlm, 'lease expired before survival dispatch')
  }
  if (parked === 'persistence_error') {
    return settlePersistenceError(
      ctx, options.usedLlm, `${causeDetail}; could not persist dispatched turn`,
    )
  }
  await recordParkedDispatches(options.extras ?? [])
  trace.toolCall('act', call.args, { dispatchId: call.id })
  return respond(trace, eventId, 'act', recordedOutcome, responseOptions)
}

async function parkDispatches(
  ctx: DecideCtx,
  dispatches: ScheduledDispatch[],
  prompt: PromptState,
  resumeAfterResult: boolean,
  primaryDecision?: DecisionRecord,
  response?: DecideResult,
): Promise<ParkResult> {
  if (dispatches.length === 0) return 'parked'
  const { event, sim, config, trace, deps, runIdentity, scope } = ctx
  const soulWork = dispatches.find((dispatch) => dispatch.soulWork !== undefined)?.soulWork
  if (!await deps.ports.renewLease(scope, event.event_id, config.leaseTtlSeconds)) {
    return 'no_lease'
  }
  const pendingToolCalls = dispatches.map((item) => {
    if (item.call.name === 'act') {
      return { ...item.call, label: item.label, decisionUid: item.decisionUid }
    }
    if (item.soulWork === undefined) {
      throw new Error('set_aspiration dispatch has no owning soul reflection')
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
    userId: deps.tenant.userId,
    scope: { playerId: scope[0], simId: scope[1] },
    trigger: event.type,
    provider: sim.provider ?? 'openrouter',
    model: sim.model ?? '',
    credentialKey: credentialKeyFor(sim.provider, config.credentialKey),
    baseUrl: config.baseUrl,
    maxTokens: config.maxTokens,
    leaseTtlSeconds: config.leaseTtlSeconds,
    pendingToolCalls,
    resumeAfterResult,
    prompt,
    policy: {
      actThreshold: config.actThreshold,
      comfortNeed: config.comfortNeed,
      criticalNeed: config.criticalNeed,
      maxConsecutive: config.maxConsecutive,
      maxLlmCallsPerHour: config.maxLlmCallsPerHour,
      budgetUsd: sim.budgetUsd,
      blockedTools: [...config.blockedTools],
    },
    record: {
      decisionUid: trace.decisionUid,
      sessionId: trace.sessionId,
      clock: trace.clock,
      runIdentity,
    },
    hop: 0,
  }
  const decisions = [
    ...dispatches.flatMap((dispatch) => dispatch.journal === undefined ? [] : [dispatch.journal]),
    ...(primaryDecision === undefined ? [] : [primaryDecision]),
  ]
  const settlement = response === undefined ? undefined : ingressSettlement(deps, response)
  let parked = await deps.ports.parkTurn(state, decisions, settlement, soulWork)
  // A transaction rollback is safe to retry with the exact staged state. This keeps the generated
  // dispatch UUID and soul output stable instead of paying for a second reflection generation.
  if (!parked) parked = await deps.ports.parkTurn(state, decisions, settlement, soulWork)
  if (parked && soulWork !== undefined) soulWork.settled = true
  return parked ? 'parked' : 'persistence_error'
}

async function releaseUnsettledSoulWork(
  ctx: DecideCtx,
  dispatches: readonly ScheduledDispatch[],
): Promise<void> {
  const work = dispatches.find((dispatch) => dispatch.soulWork !== undefined)?.soulWork
  if (work === undefined || work.settled) return
  work.settled = true
  await ctx.deps.ports.releaseScheduledWork(work.reservation)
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
    { upToAbsTicks: nowTicks, sinceAbsTicks: since, afterDecisionId: sinceDecisionId },
  )
  const ordinal = memoryStageOrdinal(event.sim_context['age'])
  return {
    soul: sim.soul ?? '',
    memories: formatMemories(currentStageView(
      await deps.ports.loadMemories(scope),
      ordinal,
      nowTicks,
    )),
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
  const reserved = await deps.ports.reserveScheduledWork(scope, nowTicks, {
    memoryIntervalTicks,
    soulIntervalTicks: Math.max(1, sim.soulReflectionIntervalDays) * DAY_TICKS,
    observedStage: ageOrdinal,
    claimOwner: event.event_id,
    claimTtlSeconds: Math.max(1, ctx.config.leaseTtlSeconds + 30),
    aspirationStage: TEEN_ORDINAL,
  })

  let stage = reserved.stage
  let hadFinalStagePeriod = stage?.phase === 'final_period' || stage?.phase === 'await_memory'
  const memoriesBefore = await deps.ports.loadMemories(scope)
  const visibleMemories = memoriesBefore.filter(
    (row) => row.absTicks <= nowTicks,
  )
  const memoryReservation = reserved.memory
    ?? (stage?.phase === 'final_period' ? stage : null)
  const memoryStage = stage?.fromStage ?? ageOrdinal ?? -1
  const spendLength = ctx.sameRequestSpendUsd.length
  const memoryCtx = { ...ctx, sameRequestSpendUsd: [...ctx.sameRequestSpendUsd] }
  const soulCtx = { ...ctx, sameRequestSpendUsd: [...ctx.sameRequestSpendUsd] }
  const memoryTask = memoryReservation === null
    ? Promise.resolve({ committed: false, stage: null })
    : runMemoryFlush(memoryCtx, apiKey, memoryReservation, memoryStage).catch(async (error) => {
      await deps.ports.releaseScheduledWork(memoryReservation)
      throw error
    })
  const soulTask = reserved.soul !== null
    ? runSoulReflection(soulCtx, apiKey, visibleMemories, reserved.soul).catch(async (error) => {
      await deps.ports.releaseScheduledWork(reserved.soul as ScheduleReservation)
      throw error
    })
    : Promise.resolve([])
  const [memoryResult, soulResult] = await Promise.allSettled([memoryTask, soulTask])
  ctx.sameRequestSpendUsd.push(
    ...memoryCtx.sameRequestSpendUsd.slice(spendLength),
    ...soulCtx.sameRequestSpendUsd.slice(spendLength),
  )
  const dispatches = soulResult.status === 'fulfilled' ? soulResult.value : []

  if (stage !== null) {
    if (stage.phase === 'await_memory') {
      if (memoryResult.status !== 'fulfilled' || !memoryResult.value.committed) {
        await deps.ports.releaseScheduledWork(stage)
        return dispatches
      }
      const waitingStage = stage
      try {
        stage = await deps.ports.advanceStageAfterMemory(scope, waitingStage)
      } catch (error) {
        await deps.ports.releaseScheduledWork(waitingStage)
        throw error
      }
      if (stage === null) {
        await deps.ports.releaseScheduledWork(waitingStage)
        return dispatches
      }
      hadFinalStagePeriod = true
    } else if (stage.phase === 'final_period') {
      if (memoryResult.status !== 'fulfilled' || !memoryResult.value.committed) return dispatches
      stage = memoryResult.value.stage
      if (stage === null) return dispatches
      hadFinalStagePeriod = true
    }

    // A previously failed regular flush may end before the observed age-up. Persist the remainder
    // as this same stage job's final-period phase before attempting its summary.
    if (stage.phase === 'final_period') {
      const finalStage = stage
      const remainder = await runMemoryFlush(ctx, apiKey, finalStage, finalStage.fromStage ?? -1)
        .catch(async (error) => {
          await deps.ports.releaseScheduledWork(finalStage)
          throw error
        })
      if (!remainder.committed || remainder.stage === null) return dispatches
      stage = remainder.stage
      hadFinalStagePeriod = true
    }

    const memoriesAfter = (await deps.ports.loadMemories(scope))
      .filter((row) => row.absTicks <= nowTicks)
    const summaryStage = stage
    await runStageSummary(ctx, apiKey, summaryStage, memoriesAfter, hadFinalStagePeriod)
      .catch(async (error) => {
        await deps.ports.releaseScheduledWork(summaryStage)
        throw error
      })
  }
  return dispatches
}

async function runMemoryFlush(
  ctx: DecideCtx,
  apiKey: string,
  reservation: ScheduleReservation,
  stageOrdinal: number,
): Promise<{ committed: boolean; stage: ScheduleReservation | null }> {
  const stage = memoryStageLabel(stageOrdinal) ?? 'adult'
  const start = reservation.kind === 'stage_transition'
    ? reservation.finalPeriodStartTicks
    : reservation.windowStartTicks
  const end = reservation.kind === 'stage_transition'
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
      afterDecisionId: reservation.kind === 'stage_transition'
        ? reservation.finalPeriodStartDecisionId
        : reservation.inputStartDecisionId,
      throughDecisionId: reservation.kind === 'stage_transition'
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
  const generated = await scheduledGenerate(
    ctx, apiKey, reservation, 'reflect_memory', generation,
  )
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
      const advanced = await ctx.deps.ports.commitStageFinalPeriod(
        ctx.scope, reservation, { stage, body: memory },
      )
      if (advanced === null) await ctx.deps.ports.releaseScheduledWork(reservation)
      return { committed: advanced !== null, stage: advanced }
    }
    const committed = await ctx.deps.ports.commitMemoryWork(
      ctx.scope, reservation, { stage, body: memory },
    )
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
  const active = activeAspiration(ctx.event.sim_context)
  const options = ambitionsFromContext(ctx.event.sim_context)
    .filter((option) => option.label !== active)
  const mayChoose = ageOrdinal === TEEN_ORDINAL
    && reservation.dependsOnWorkId !== null && options.length > 0
  const rememberedLife = formatMemories(periodMemories(memoriesBefore).filter(
    (row) => row.absTicks < reservation.windowEndTicks,
  ))
  const currentWindow = formatRecentLife(await ctx.deps.ports.recentLife(
    { playerId: ctx.scope[0], simId: ctx.scope[1] },
    {
      upToAbsTicks: reservation.windowEndTicks,
      sinceAbsTicks: reservation.inputStartTicks,
      afterDecisionId: reservation.inputStartDecisionId,
      throughDecisionId: reservation.inputEndDecisionId,
    },
  ))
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
      if (!await ctx.deps.ports.commitSoulWork(ctx.scope, reservation, soul)) {
        await ctx.deps.ports.releaseScheduledWork(reservation)
      }
    } catch (error) {
      await ctx.deps.ports.releaseScheduledWork(reservation)
      throw error
    }
    return []
  }
  const soulWork: StagedSoulWork = {
    scope: ctx.scope,
    reservation,
    soul,
    settled: false,
  }
  const option = options.find((item) => item.aspiration === call.args['aspiration'])
  const label = option?.label ?? String(call.args['aspiration'] ?? '')
  const actionLabel = `Choose aspiration: ${label}`
  return [{
    call,
    label: actionLabel,
    decisionUid: generated.trace.decisionUid,
    journal: {
      eventId: ctx.event.event_id,
      dispatchId: call.id,
      source: 'reflection_aspiration',
      idempotencyKey: `schedule:${reservation.workId}:${reservation.phase}:${call.id}`,
      trigger: 'reflect',
      actionHash: String(call.args['aspiration'] ?? ''),
      actionLabel,
      usedLlm: true,
      ...decisionClock(ctx.event),
    },
    soulWork,
    async afterPark() {
      generated.trace.toolCall('set_aspiration', call.args, { dispatchId: call.id })
    },
  }]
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
      if (await ctx.deps.ports.commitStageWork(ctx.scope, reservation, null)) return
    } catch (error) {
      await ctx.deps.ports.releaseScheduledWork(reservation)
      throw error
    }
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return
  }
  const priorOrdinal = MEMORY_STAGES.indexOf(stage)
  const priorStages = formatMemories(stageMemories(memoriesBefore).filter(
    (row) => MEMORY_STAGES.indexOf(row.stage as (typeof MEMORY_STAGES)[number]) < priorOrdinal,
  ))
  const periodNotes = formatMemories(periodMemoriesForStage(memoriesBefore, stage))
  const exactWindow = hasFinalPeriod
    ? ''
    : formatRecentLife(await ctx.deps.ports.recentLife(
      { playerId: ctx.scope[0], simId: ctx.scope[1] },
      {
        upToAbsTicks: transitionTicks,
        sinceAbsTicks: reservation.inputStartTicks,
        afterDecisionId: reservation.inputStartDecisionId,
        throughDecisionId: reservation.inputEndDecisionId,
      },
    ))
  const stageMaterial = [periodNotes, exactWindow]
    .filter(Boolean)
    .join('\n')
  const generation = buildGeneration({
    kind: 'stage_summary',
    prompt: { simContext: ctx.event.sim_context },
    phrase: STAGE_PHRASE[stage] ?? stage,
    priorStages,
    stagePeriods: stageMaterial,
  })
  const generated = await scheduledGenerate(
    ctx,
    apiKey,
    reservation,
    'reflect_stage',
    generation,
  )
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
    if (!await ctx.deps.ports.commitStageWork(ctx.scope, reservation, { stage, body: summary })) {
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
  const { event, sim, config, deps, runIdentity, scope } = ctx
  const requestId = `schedule:${reservation.workId}:${reservation.phase}`
  const body = {
    ...event,
    event_id: requestId,
    type: trigger,
    urgent: false,
    payload: {},
    available_actions: [],
  }
  const trace = new DecisionTrace(deps.recorder, body, { sessionId: ctx.trace.sessionId })
  trace.setRunIdentity(runIdentity)
  trace.begin()
  const admission = await admitGeneration({
    scope,
    requestId: event.event_id,
    budgetUsd: sim.budgetUsd,
    sameRequestSpendUsd: ctx.sameRequestSpendUsd,
    deadline: deps.deadline,
    leaseTtlSeconds: config.leaseTtlSeconds,
    spendSince: deps.ports.spendSince,
    renewLease: deps.ports.renewLease,
  })
  if (admission.kind === 'budget') {
    trace.decision('budget', { usedLlm: false, error: admission.error })
    return null
  }
  if (admission.kind === 'deadline') {
    trace.decision('reflect', { usedLlm: false, error: 'request deadline exhausted before reflection' })
    return null
  }
  if (admission.kind === 'no_lease') {
    trace.decision('no_lease', { usedLlm: false, error: 'lease expired before reflection' })
    return null
  }
  try {
    const reply = await deps.ports.generate(
      {
        provider: sim.provider ?? 'openrouter',
        model: sim.model as string,
        apiKey,
        ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      },
      {
        system: generation.system,
        messages: generation.messages,
        maxTokens: config.maxTokens,
        timeoutMs: admission.timeoutMs,
        runConfigDigest: runIdentity.configDigest,
        beginAttempt: (attempt) =>
          deps.ports.tryBeginLlmAttempt(scope, config.maxLlmCallsPerHour, attempt),
        finishAttempt: (attemptId, outcome, error) =>
          deps.ports.finishLlmAttempt(scope, attemptId, outcome, error),
        ...(tools === undefined ? {} : { tools }),
      },
    )
    if (reply.meta.costUsd !== null) ctx.sameRequestSpendUsd.push(reply.meta.costUsd)
    trace.llmCall({ ...reply.meta }, {
      promptLayers: generation.layers,
      messages: generation.messages,
      rawResponse: reply.rawResponse,
      responseText: safeJson({ text: reply.text, tool_calls: reply.toolCalls }),
    })
    trace.decision('reflect', { usedLlm: true, reason: reply.text?.trim() || null })
    return { reply, trace }
  } catch (error) {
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

interface Ambition {
  aspiration: string
  label: string
  category: string | null
}

function ambitionsFromContext(simContext: unknown): Ambition[] {
  const raw = recordValue(simContext)?.['aspiration_options']
  if (!Array.isArray(raw)) return []
  return raw.flatMap((value) => {
    const item = recordValue(value)
    const aspiration = stringValue(item?.['aspiration'])
    const label = stringValue(item?.['label'])
    return aspiration === null || label === null
      ? []
      : [{ aspiration, label, category: stringValue(item?.['category']) }]
  })
}

function activeAspiration(simContext: unknown): string | null {
  return stringValue(recordValue(recordValue(simContext)?.['aspiration'])?.['name'])
}

function buildSetAspirationTool(options: readonly Ambition[]) {
  return {
    name: 'set_aspiration',
    description: 'Commit to one aspiration from the available choices, or call nothing.',
    parameters: {
      type: 'object',
      properties: {
        aspiration: {
          type: 'string',
          enum: options.map((option) => option.aspiration),
          description: options.map((option) => `${option.aspiration} = ${option.label}`).join('; '),
        },
      },
      required: ['aspiration'],
    },
  } as const
}

function safeSetAspiration(
  toolCalls: readonly { id?: string; name?: string; args?: Record<string, unknown> }[],
  valid: ReadonlySet<string>,
): SetAspirationDispatch | null {
  const selected = toolCalls.find((call) =>
    call.name === 'set_aspiration'
    && valid.has(String(call.args?.['aspiration'] ?? '')),
  )
  return selected === undefined
    ? null
    : createSetAspirationDispatch(String(selected.args?.['aspiration'] ?? ''))
}

function decisionClock(
  event: GameEvent,
): Pick<DecisionRecord, 'absTicks' | 'simDay' | 'simHour' | 'causedBy'> {
  return {
    absTicks: event.game_time.abs_ticks,
    simDay: event.game_time.sim_day,
    simHour: event.game_time.sim_hour,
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
  const responseOptions = { usedLlm, provider, error }
  const result = responseResult(ctx.event.event_id, 'busy', responseOptions)
  await ctx.deps.ports.noteDecision(ctx.scope, turnDecision(ctx, {
    source: 'no_lease',
    usedLlm,
  }), ingressSettlement(ctx.deps, result))
  await ctx.deps.ports.releaseLease(ctx.scope, ctx.event.event_id)
  return respond(ctx.trace, ctx.event.event_id, 'busy', 'no_lease', responseOptions)
}

async function settlePersistenceError(
  ctx: DecideCtx,
  usedLlm: boolean,
  error: string,
): Promise<DecideResult> {
  await ctx.deps.ports.releaseLease(ctx.scope, ctx.event.event_id)
  ctx.trace.decision('error', { usedLlm, error })
  return errorEnvelope(200, 'INGRESS_FINALIZATION_FAILED', error, undefined, true)
}

interface IngressSignals {
  urgent: boolean
  menuTruncated: boolean
}

/** Project the one current ingress contract into prompt/pacing signals. */
function normalizeIngress(event: GameEvent): IngressSignals {
  return {
    urgent: event.urgent,
    menuTruncated: event.available_actions_health.status !== 'ready',
  }
}

export function runIdentityFor(sim: SimConfig, config: DecideConfig): RunIdentity {
  const identity = {
    provider: sim.provider,
    model: sim.model as string,
    codeVersion:
      process.env['SIMS4AI_CODE_VERSION']
      ?? process.env['VERCEL_GIT_COMMIT_SHA']
      ?? null,
    params: {
      budgetUsd: sim.budgetUsd,
      maxLlmCallsPerHour: config.maxLlmCallsPerHour,
      minResponseIntervalS: sim.minResponseIntervalS,
      memoryFlushIntervalDays: sim.memoryFlushIntervalDays,
      soulReflectionIntervalDays: sim.soulReflectionIntervalDays,
      actThreshold: config.actThreshold,
      comfortNeed: config.comfortNeed,
      criticalNeed: config.criticalNeed,
      maxConsecutive: config.maxConsecutive,
      leaseTtlSeconds: config.leaseTtlSeconds,
      dedupeTtlSeconds: config.dedupeTtlSeconds,
      maxTokens: config.maxTokens,
      blockedTools: [...config.blockedTools],
      baseUrlDigest: config.baseUrl === null
        ? null
        : createHash('sha256').update(config.baseUrl).digest('hex'),
    },
  }
  return { ...identity, configDigest: configDigest(identity) }
}

const brief = (error: unknown): string =>
  (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300)

const recordValue = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null

const stringValue = (value: unknown): string | null => typeof value === 'string' ? value : null

function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value, (_key, item: unknown) =>
      typeof item === 'number' && !Number.isFinite(item) ? null : item) ?? null
  } catch {
    return null
  }
}

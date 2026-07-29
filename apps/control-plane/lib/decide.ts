import { createHash } from 'node:crypto'
import { SIM_DAY_TICKS } from '../../../packages/db/clock'

import { z } from 'zod'

import type { Db } from '../../../packages/db/index'
import {
  acquireLease,
  advanceStageAfterMemory,
  claim,
  commitMemoryWork,
  commitSoulWork,
  commitStageWork,
  consecutiveSameAction,
  ExecutionRevokedError,
  ingressExecutionFence,
  prepareSchedules,
  recentActionIds,
  recordModHealth,
  recordTurn,
  releaseLease,
  releaseScheduledWork,
  runIdentity,
  reserveScheduledWork,
  resolveRun,
  ticksSinceLastDecision,
  type DecisionOutcome,
  type DecisionRecord,
  type EventRecord,
  type ExecutionFence,
  type IngressClaim,
  type IngressSettlement,
  type ReservedSchedules,
  type RunIdentity,
  type ScheduleReservation,
  type ScheduleState,
  type Scope,
  type SoulWorkCommit,
  type TurnRecord,
} from '../../../packages/db/index'
import { parkTurn as parkAgentTurn, type NewAgentState, type TurnDraft } from './agent'
import {
  buildSetAspirationTool,
  safeSetAspiration,
  type SetAspirationDispatch,
} from './aspiration'
import type { ActDispatch } from './actions'
import { asRecord } from './json'
import {
  providerCredential,
  type Tenant,
} from './auth'
import {
  decideBodyTurn,
  Faults,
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
  currentSoul,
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
  formatWhoYouAre,
  type GenerationSpec,
  type LifeMessage,
  type ModelFacingEvent,
} from './prompts'
import { formatRecentLife, lifeAsTurns, loadRecentLife, type LifeEntry } from './recent-life'
import type { RequestDeadline } from './request-deadline'
import {
  admitGeneration,
  defaultOperationalGenerationPorts,
} from './generation-admission'
import { TICKS_PER_SIM_MINUTE } from './sim-clock'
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
  // What THIS build's event bus actually carries. There is no "required" list: the vocabulary is
  // enumerated from the game's own enum, so a member a build does not emit is a fact about the
  // build, not a fault.
  subscribed_members: z.array(z.string()),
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

/** The one current event envelope. The mod has exactly one producer, so there is exactly one shape. */
export const gameEventSchema = z.object({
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
export type OperationalGameEvent = z.infer<typeof gameEventSchema>

export type EventResponseBody = WireResponse

interface ErrorResponseBody {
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

interface DecideConfig extends BodyDecisionPolicy {
  leaseTtlSeconds: number
  dedupeTtlSeconds: number
  maxTokens: number
  baseUrl: string | null
  credentialKey: string | null
}

const DEFAULT_CONFIG: DecideConfig = {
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

export function resolveConfig(sim: SimConfig): DecideConfig {
  const cfg = DEFAULT_CONFIG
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
  commitSoulWork(
    reservation: ScheduleReservation,
    soul: { stage: string; body: string },
  ): Promise<boolean>
  advanceStageAfterMemory(
    reservation: ScheduleReservation,
  ): Promise<ScheduleReservation | null>
  commitStageWork(
    reservation: ScheduleReservation,
    summary: { stage: string; body: string } | null,
  ): Promise<boolean>
  loadMemories(scope: Scope): Promise<MemoryRow[]>
  resolveRun(scope: Scope, identity: RunIdentity): Promise<string>
  recordModHealth(
    fence: ExecutionFence,
    runId: string,
    snapshot: Record<string, unknown>,
    healthy: boolean,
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
    turn?: TurnDraft,
    ingress?: IngressSettlement,
    soulWork?: SoulWorkCommit,
  ): Promise<boolean>
  recordTurn(
    fence: ExecutionFence,
    turn: TurnRecord,
    ingress?: IngressSettlement,
  ): Promise<void>
  ticksSinceLastDecision(scope: Scope, nowTicks: number): Promise<number | null>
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
    advanceStageAfterMemory: (reservation) => advanceStageAfterMemory(db, reservation),
    commitStageWork: (reservation, summary) => commitStageWork(db, reservation, summary),
    loadMemories: (scope) => loadMemories(db, { playerId: scope[0], simId: scope[1] }),
    resolveRun: (scope, identity) => resolveRun(db, scope, identity),
    recordModHealth: (fence, runId, snapshot, healthy) =>
      recordModHealth(db, fence, runId, snapshot, healthy),
    claim: (key, fence, ttl) => claim(db, key, fence, ttl),
    acquireLease: (fence, ttl) => acquireLease(db, fence, ttl),
    releaseLease: (fence) => releaseLease(db, fence),
    parkTurn: (state, turn, ingress, soulWork) =>
      parkAgentTurn(db, state, turn, ingress, soulWork),
    recentActionIds: (scope) => recentActionIds(db, scope),
    consecutiveSameAction: (scope, actionId) => consecutiveSameAction(db, scope, actionId),
    recordTurn: (fence, turn, ingress) => recordTurn(db, fence, turn, ingress),
    ticksSinceLastDecision: (scope, nowTicks) => ticksSinceLastDecision(db, scope, nowTicks),
    recentLife: (scope, opts) => loadRecentLife(db, scope, opts),
  }
}

export interface DecideDeps {
  ports: DecidePorts
  tenant: Tenant
  deadline: RequestDeadline
  ingress: IngressClaim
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

/**
 * §6 gate 4 — tempo and the busy heartbeat, the two unrecorded-noop refusals.
 *
 * This gate runs ABOVE the ingress claim, not merely above the recording boundary. The admitted
 * request is the currency a parked act chain resumes on (§2), so a refused world event must never
 * claim it: one background emission landing mid drill-down would sever the chain and re-pace the
 * Sim to one hop per interval. Refusing here leaves no row AND no admission move — the Sim simply
 * never saw the event.
 *
 * Tempo paces responses to RAW world events only. A continuation of the agent's own act chain is
 * not an event — it rides `/v1/tools/result` and never passes this gate — and the clock read here
 * counts only decisions that settled a real event (see `ticksSinceLastDecision`), so the whole
 * chain, up to and including the act it commits to, is paced as the one response it is to the
 * event it started from. In the SIM'S OWN TIME: a paused world schedules nothing, so pause
 * leaves no trace to perceive (§4).
 */
export async function tempoRefusal(
  event: OperationalGameEvent,
  tenant: Tenant,
  ports: Pick<DecidePorts, 'getSim' | 'ticksSinceLastDecision'>,
): Promise<DecideResult | null> {
  const playerId = event.scope.player_id
  const simId = event.scope.sim_id
  const sim = await ports.getSim(tenant.userId, { playerId, simId })
  // An unknown, disabled or re-epoched Sim is the claim path's refusal (§6 gate 3), never tempo's.
  if (sim === null || sim.status !== 'enabled' || sim.controlEpoch !== event.control_epoch) {
    return null
  }
  if (event.type === 'heartbeat' && event.sim_context['is_idle'] !== true) {
    return unrecordedNoop(event.event_id)
  }
  const interval = sim.minResponseIntervalSimMin
  if (event.urgent || event.type === 'queue_idle' || interval === null || interval <= 0) {
    return null
  }
  // Tempo runs on the SIM'S clock. An event with no clock cannot be paced — pass it through;
  // the per-hour call cap still binds spend, which is the wall clock's only job here.
  const nowTicks = event.sim_context.world.abs_ticks
  if (nowTicks === null) return null
  const delta = await ports.ticksSinceLastDecision([playerId, simId], nowTicks)
  if (delta === null) return null
  // A negative delta means the world clock went backwards — a save reload. The restored
  // timeline has genuinely waited; pacing from a future the reload undid would freeze the Sim.
  if (delta < 0) return null
  return delta < interval * TICKS_PER_SIM_MINUTE ? unrecordedNoop(event.event_id) : null
}

export async function decideEvent(
  event: OperationalGameEvent,
  deps: DecideDeps,
): Promise<DecideResult> {
  return runDecision(event, event.dedupe_key ?? deriveDedupeKey(event), deps)
}

async function runDecision(
  event: OperationalGameEvent,
  dedupeKey: string,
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

  // Filled in the moment the turn crosses its recording boundary. Before that there is no run to
  // hang a row on, and the receipt is settled by the ingress layer's own backstop instead.
  const started: { ctx: DecideCtx | null } = { ctx: null }
  try {
    return await authorizedDecide(event, dedupeKey, deps, scope, fence, started)
  } catch (error) {
    const message = brief(error)
    await releaseLeaseBestEffort(ports, fence)
    if (error instanceof ExecutionRevokedError) {
      return errorEnvelope(200, 'EXECUTION_REVOKED', message, undefined, true)
    }
    const result = errorEnvelope(200, 'DECISION_ERROR', message)
    const ctx = started.ctx
    if (ctx === null) return result
    try {
      await ctx.deps.ports.recordTurn(
        fence,
        turnRecord(ctx, [{
          outcome: 'error',
          idempotencyKey: `ingress-error:${eventId}`,
          error: message,
          ...decisionClock(event),
        }]),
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
  deps: DecideDeps,
  scope: Scope,
  fence: ExecutionFence,
  started: { ctx: DecideCtx | null },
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
  const config = resolveConfig(sim)

  // THE RECORDING BOUNDARY. Past ownership, status and tempo — which `tempoRefusal` already ran
  // above the ingress claim — everything this turn does — the event, its decisions, the calls it
  // pays for — commits together against one run.
  const ctx: DecideCtx = {
    event,
    scope,
    fence,
    sim,
    config,
    runId: await ports.resolveRun(scope, runIdentityFor(sim, config)),
    record: eventRecord(event, dedupeKey),
    companions: [],
    attempts: [],
    faults: new Faults(),
    deps,
  }
  started.ctx = ctx
  try {
    if (!await ports.recordModHealth(
      fence,
      ctx.runId,
      event.mod_health,
      event.mod_health.healthy,
    )) throw new ExecutionRevokedError()
  } catch (error) {
    if (error instanceof ExecutionRevokedError) throw error
    ctx.faults.note(`mod health persistence failed: ${brief(error)}`)
  }
  // A second entry against the same event: the game acted on its own and the Sim witnessed it.
  const witnessed = witnessedAutonomy(event)
  if (witnessed !== undefined) ctx.companions.push(witnessed)
  if (!event.sim_context.on_lot) {
    return settle(ctx, { outcome: 'off_lot' }, responseResult(eventId, 'off_lot'))
  }
  if (event.sim_context.world.game_speed > 1) {
    return settle(ctx, { outcome: 'fast_forward' }, responseResult(eventId, 'noop'))
  }
  const dedupe = await ports.claim(dedupeKey, fence, config.dedupeTtlSeconds)
  if (dedupe === 'revoked') throw new ExecutionRevokedError()
  if (dedupe === 'duplicate') {
    return settle(ctx, { outcome: 'deduped' }, responseResult(eventId, 'deduped'))
  }
  return modelDecide(ctx)
}

/** The complete replay input for this event: what happened, and what the Sim could do about it. */
function eventRecord(event: OperationalGameEvent, dedupeKey: string): EventRecord {
  const ctx = event.sim_context
  const clock = simClockFromContext(ctx)
  return {
    // The mod REUSES event_id on a retry, so it is an identifier, never a key.
    eventId: event.event_id,
    type: event.type,
    dedupeKey,
    onLot: ctx.on_lot,
    gameSpeed: ctx.world.game_speed,
    urgent: event.urgent,
    payload: event.payload,
    // Without the action space verbatim a recorded decision cannot be re-posed to another model,
    // because the set of things the Sim could even do is gone.
    actionMenu: event.available_actions,
    actionsHealth: {
      dialog: event.available_actions.dialog.health,
      dynamic: event.available_actions.dynamic.health,
    },
    // Who the Sim is, in the exact words the Sim is given — not a second, machine-shaped copy of
    // it. This used to be `stableStringify({traits, skills, relationships, career, age})`, which
    // meant identity existed twice: once as prose for the model and once as JSON for the record,
    // free to drift. The raw fields are already preserved verbatim one line below in
    // `simContext`, so nothing is lost by recording the prose — and the timeline now shows what
    // the Sim was actually told rather than a dump nobody ever said to it.
    characterSheet: formatWhoYouAre(ctx),
    simContext: ctx,
    absTicks: clock.absTicks,
    simDay: clock.simDay,
    simHour: clock.simHour,
  }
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

/** Bounded wire-to-semantic projection; the raw payload rides untouched on `game_event`. */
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
  const actor = asRecord(event.payload['actor'])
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

function witnessedAutonomy(event: OperationalGameEvent): DecisionRecord | undefined {
  if (event.payload['autonomous'] !== true) return undefined
  const actor = asRecord(event.payload['actor'])
  if (typeof actor?.['sim_id'] !== 'string' || actor['sim_id'] !== event.scope.sim_id) {
    return undefined
  }
  const label = stringValue(event.payload['what'])
  if (label === null || label.trim() === '') return undefined
  return {
    // Autopilot, like every other act the Sim did not deliberate: the bare label, no invented
    // reason. The game chose it, so it is something the Sim lived and every clock counts it.
    outcome: 'drive',
    idempotencyKey: `witnessed_autonomy:${event.event_id}`,
    actionId: event.type,
    actionLabel: label.trim(),
    description: null,
    ...decisionClock(event),
  }
}

interface DecideCtx {
  event: OperationalGameEvent
  scope: Scope
  fence: ExecutionFence
  sim: SimConfig
  config: DecideConfig
  /** The immutable run every row this turn writes belongs to. */
  runId: string
  record: EventRecord
  /** Entries for this same event that are not the turn's own outcome — witnessed autonomy. */
  companions: DecisionRecord[]
  /** Every physical model call this turn was admitted, in order. */
  attempts: string[]
  faults: Faults
  deps: DecideDeps
}

/** Everything this turn adds to the record, committed together or not at all. */
function turnRecord(ctx: DecideCtx, decisions: readonly DecisionRecord[]): TurnRecord {
  return {
    runId: ctx.runId,
    event: ctx.record,
    decisions: [...ctx.companions, ...decisions],
    attemptIds: ctx.attempts,
  }
}

/** Record the whole turn and settle the request's HTTP response in the same transaction. */
async function settle(
  ctx: DecideCtx,
  decision: DecisionRecord,
  result: DecideResult,
): Promise<DecideResult> {
  await ctx.deps.ports.recordTurn(
    ctx.fence,
    turnRecord(ctx, [turnDecision(ctx, decision)]),
    ingressSettlement(ctx.deps, result),
  )
  return result
}

interface PromptState {
  soul: string
  memories: string
  /** The lived past as the turns it was, bounded — see RECENT_LIFE_TURNS. */
  history: LifeMessage[]
  sinceAbsTicks: number | null
  sinceDecisionId: number | null
}

interface ScheduledDispatchBase {
  label: string
  journal?: DecisionRecord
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


async function modelDecide(ctx: DecideCtx): Promise<DecideResult> {
  const { event, scope, fence, sim, config, deps } = ctx
  const { ports } = deps
  if (!(await ports.acquireLease(
    fence,
    config.leaseTtlSeconds,
  ))) {
    return settleNoLease(ctx, 'lease unavailable before generation')
  }

  const nowTicks = event.sim_context.world.abs_ticks
  const ageOrdinal = memoryStageOrdinal(event.sim_context['age'])
  const schedules =
    nowTicks === null || nowTicks < 0
      ? null
      : await ports.prepareSchedules(fence, nowTicks, ageOrdinal)
  let snapshot = await promptState(
    ctx,
    nowTicks,
    schedules?.memoryWindowStartTicks ?? sim.memoryWindowStartTicks,
    schedules?.memoryCursorId ?? sim.memoryCursorId,
  )

  const credentialKey = credentialKeyFor(sim.provider, config.credentialKey)
  const apiKey = await ports.providerCredential(deps.tenant, credentialKey)
  if (!apiKey || !sim.model) {
    return initialBodyDecision(ctx, snapshot, apiKey, [])
  }

  const scheduled = await runSchedules(ctx, apiKey, nowTicks, schedules)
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
    if (stagedSoul !== undefined) snapshot = { ...snapshot, soul: stagedSoul.soul.body }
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
  const { event, sim, config, deps } = ctx
  const choice = await decideBodyTurn({
    fence: ctx.fence,
    context: event.sim_context,
    actions: event.available_actions,
    prompt: {
      soul: snapshot.soul,
      memories: snapshot.memories,
      history: snapshot.history,
    },
    event: modelFacingEvent(event),
    provider: sim.provider ?? 'openrouter',
    model: sim.model,
    apiKey,
    baseUrl: config.baseUrl,
    maxTokens: config.maxTokens,
    runId: ctx.runId,
    budgetUsd: sim.budgetUsd,
    deadline: deps.deadline,
    leaseTtlSeconds: config.leaseTtlSeconds,
    policy: config,
    preempt: event.sim_context.is_idle === false,
    unavailableDetail:
      'model unavailable: ' +
      (!sim.model
        ? 'no model'
        : 'no credential ' + credentialKeyFor(sim.provider, config.credentialKey)),
    onAttempt: (attemptId) => ctx.attempts.push(attemptId),
    noteError: ctx.faults.note,
    ports: deps.ports,
  })

  if (choice.kind === 'no_lease') {
    return settleNoLease(ctx, choice.error)
  }

  if (choice.kind === 'terminal') {
    const actionFields = choice.actionId === undefined
      ? {}
      : { actionId: choice.actionId, actionLabel: choice.actionLabel ?? null }
    const responseOptions = {
      provider: choice.provider,
      reply: choice.reply,
      toolCalls: extras.map((item) => item.call),
    }
    const success = responseResult(event.event_id, choice.wireDecision, responseOptions)
    const persisted = await persistTerminalTurn(
      ctx,
      extras,
      snapshot,
      turnDecision(ctx, {
        outcome: choice.outcome,
        ...actionFields,
        ...(choice.reply === '' ? {} : { description: choice.reply }),
        error: ctx.faults.joined(choice.error),
      }),
      success,
    )
    if (persisted === 'no_lease') {
      return settleNoLease(ctx, 'lease expired before scheduled dispatch', choice.provider)
    }
    if (persisted === 'persistence_error') {
      return settlePersistenceError(ctx, 'could not persist scheduled dispatches')
    }
    return success
  }

  const actionFields = {
    actionId: choice.call.args.action_id,
    actionLabel: choice.label || null,
  }
  const dispatches: ScheduledDispatch[] = [
    ...extras,
    { call: choice.call, label: choice.label },
  ]
  const responseOptions = {
    provider: choice.provider,
    reply: choice.reply,
    toolCalls: dispatches.map((item) => item.call),
  }
  const success = responseResult(event.event_id, 'act', responseOptions)
  const parked = await parkDispatches(
    ctx,
    dispatches,
    snapshot,
    turnDecision(ctx, {
      outcome: choice.outcome,
      dispatchId: choice.call.id,
      ...actionFields,
      ...(choice.reply === '' ? {} : { description: choice.reply }),
      error: ctx.faults.joined(choice.error),
    }),
    success,
  )
  if (parked === 'no_lease') {
    return settleNoLease(ctx, 'lease expired before dispatch', choice.provider)
  }
  if (parked === 'persistence_error') {
    return settlePersistenceError(ctx, 'could not persist dispatched turn')
  }
  return success
}

async function parkDispatches(
  ctx: DecideCtx,
  dispatches: ScheduledDispatch[],
  prompt: PromptState,
  primaryDecision?: DecisionRecord,
  response?: DecideResult,
): Promise<ParkResult> {
  if (dispatches.length === 0) return 'parked'
  const { event, sim, config, deps, scope } = ctx
  const soulWork = stagedSoulWork(dispatches)
  if (!(await deps.ports.renewLease(
    ctx.fence,
    config.leaseTtlSeconds,
  ))) {
    return 'no_lease'
  }
  const pendingToolCalls = dispatches.map((item) => (
    'soulWork' in item
      ? { ...item.call, label: item.label, jobId: item.soulWork.reservation.jobId }
      : { ...item.call, label: item.label }
  ))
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
    // Parked FIELD BY FIELD, never spread. The lived past is not parked — it is re-read from the
    // ledger on resume against these same window bounds, so a parked copy could only ever
    // disagree with it. Spreading `prompt` also defeats TypeScript's excess-property check, which
    // only fires on object literals: a field added to PromptState then reached the strict parked
    // schema at RUNTIME and failed every park.
    prompt: {
      soul: prompt.soul,
      memories: prompt.memories,
      sinceAbsTicks: prompt.sinceAbsTicks,
      sinceDecisionId: prompt.sinceDecisionId,
    },
    policy: {
      comfortNeed: config.comfortNeed,
      criticalNeed: config.criticalNeed,
      maxConsecutive: config.maxConsecutive,
      maxLlmCallsPerHour: config.maxLlmCallsPerHour,
      budgetUsd: sim.budgetUsd,
      blockedTools: [...config.blockedTools],
    },
    record: {
      clock: simClockFromContext(event.sim_context),
      runId: ctx.runId,
    },
    hop: 0,
  }
  const turn: TurnDraft = {
    event: ctx.record,
    decisions: [
      ...ctx.companions,
      ...dispatches.flatMap((d) => (d.journal === undefined ? [] : [d.journal])),
      ...(primaryDecision === undefined ? [] : [primaryDecision]),
    ],
    attemptIds: ctx.attempts,
  }
  const settlement = response === undefined ? undefined : ingressSettlement(deps, response)
  let parked = await deps.ports.parkTurn(state, turn, settlement, soulWork)
  // A failed acknowledgment can mean rollback or an ambiguous commit. The exact staged state lets
  // the transaction prove either its pending claim or its already-committed postcondition without
  // minting another dispatch UUID or paying for another reflection generation.
  if (!parked) parked = await deps.ports.parkTurn(state, turn, settlement, soulWork)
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
    return parkDispatches(ctx, dispatches, snapshot, decision, response)
  }
  await ctx.deps.ports.recordTurn(
    ctx.fence,
    turnRecord(ctx, [decision]),
    ingressSettlement(ctx.deps, response),
  )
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

async function promptState(
  ctx: DecideCtx,
  nowTicks: number | null,
  since: number | null,
  sinceDecisionId: number | null,
): Promise<PromptState> {
  const { event, scope, deps } = ctx
  const recent = await deps.ports.recentLife(
    { playerId: scope[0], simId: scope[1] },
    {
      upToAbsTicks: nowTicks,
      sinceAbsTicks: since,
      afterDecisionId: sinceDecisionId,
    },
  )
  const ordinal = memoryStageOrdinal(event.sim_context['age'])
  // One ordered scan yields both prompt layers: the soul is the newest valid `soul` row, and the
  // memories block is everything else.
  const memories = await deps.ports.loadMemories(scope)
  return {
    soul: currentSoul(memories),
    memories: formatMemories(currentStageView(memories, ordinal, nowTicks)),
    history: lifeAsTurns(recent),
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
  const memoryIntervalTicks = Math.max(1, sim.memoryFlushIntervalDays) * SIM_DAY_TICKS
  const reserved = await deps.ports.reserveScheduledWork(ctx.fence, nowTicks, {
    memoryIntervalTicks,
    soulIntervalTicks: Math.max(1, sim.soulReflectionIntervalDays) * SIM_DAY_TICKS,
    observedStage: ageOrdinal,
    claimTtlSeconds: Math.max(1, ctx.config.leaseTtlSeconds + 30),
    aspirationStage: TEEN_ORDINAL,
  })
  let memoriesBefore: MemoryRow[]
  try {
    memoriesBefore = await deps.ports.loadMemories(scope)
  } catch (error) {
    ctx.faults.note(`schedule memory load failed: ${brief(error)}`)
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
    ctx.faults.note(`memory/stage schedule failed: ${brief(memoryResult.reason)}`)
  }
  if (soulResult.status === 'rejected') {
    ctx.faults.note(`soul schedule failed: ${brief(soulResult.reason)}`)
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
  let outstandingMemory = reserved.memory
  // A stage transition owns no memory window of its own: it waits on an ordinary memory job it
  // spawned for the period it still owed.
  let hadFinalStagePeriod = stage?.phase === 'await_memory'
  try {
    const memoryStage = stage?.fromStage ?? ageOrdinal ?? -1
    const memoryCommitted = outstandingMemory !== null
      && await runMemoryFlush(ctx, apiKey, outstandingMemory, memoryStage)
    outstandingMemory = null

    if (stage === null) return
    if (stage.phase === 'await_memory') {
      if (!memoryCommitted) {
        await ctx.deps.ports.releaseScheduledWork(stage)
        outstandingStage = null
        return
      }
      const waitingStage = stage
      // Null means the dependency closed a window that still ends before the transition; the
      // remainder is another memory job the next reservation pass spawns.
      stage = await ctx.deps.ports.advanceStageAfterMemory(waitingStage)
      if (stage === null) {
        await ctx.deps.ports.releaseScheduledWork(waitingStage)
        outstandingStage = null
        return
      }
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
    const key = `${reservation.jobId}:${reservation.claimToken}`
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
): Promise<boolean> {
  const stage = memoryStageLabel(stageOrdinal) ?? 'adult'
  const start = reservation.windowStartTicks
  const end = reservation.windowEndTicks
  const recent = await ctx.deps.ports.recentLife(
    { playerId: ctx.scope[0], simId: ctx.scope[1] },
    {
      upToAbsTicks: end,
      sinceAbsTicks: start,
      afterDecisionId: reservation.inputStartDecisionId,
      throughDecisionId: reservation.inputEndDecisionId,
    },
  )
  const windowDays = Math.max(1, Math.ceil((end - start) / SIM_DAY_TICKS))
  const generation = buildGeneration({
    kind: 'period_memory',
    prompt: {
      simContext: ctx.event.sim_context,
      history: lifeAsTurns(recent),
    },
    days: windowDays,
  })
  const generated = await scheduledGenerate(ctx, apiKey, reservation, 'reflect_memory', generation)
  const memory = generated === null ? '' : capMemory(generated.text ?? '')
  if (memory === '') {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return false
  }
  try {
    const committed = await ctx.deps.ports.commitMemoryWork(reservation, {
      stage,
      body: memory,
    })
    if (!committed) await ctx.deps.ports.releaseScheduledWork(reservation)
    return committed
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
    ageOrdinal === TEEN_ORDINAL && reservation.dependsOnJobId !== null && options.length > 0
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
    currentSoul: currentSoul(memoriesBefore),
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
  const body = generated === null ? '' : capSoul(generated.text ?? '')
  if (body === '') {
    await ctx.deps.ports.releaseScheduledWork(reservation)
    return []
  }
  const soul = { stage: memoryStageLabel(ageOrdinal ?? -1) ?? 'adult', body }
  const call = mayChoose && generated !== null
    ? safeSetAspiration(generated.toolCalls, new Set(options.map((o) => o.aspiration)))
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
  const option = options.find((item) => item.aspiration === call.args['aspiration'])
  const label = option?.label ?? String(call.args['aspiration'] ?? '')
  return [
    {
      call,
      label: `Choose aspiration: ${label}`,
      // The one reflection that produces a visible dispatch, so the one that earns a row of its
      // own; every other reflection is attributed to its job through `llm_call.job_id`.
      journal: {
        outcome: 'reflect',
        dispatchId: call.id,
        idempotencyKey: `schedule:${reservation.jobId}:${reservation.phase}:${call.id}`,
        ...decisionClock(ctx.event),
      },
      soulWork: { reservation, soul, settled: false },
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
  const days = started === null ? 0 : (transitionTicks - started) / SIM_DAY_TICKS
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
  const summary = generated === null ? '' : capMemory(generated.text ?? '')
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

/**
 * One reflection generation, admitted through the same gates as the body's.
 *
 * A refusal earns a `decision` row of its own — the record has to survive it — carrying a
 * REFUSAL outcome, which is exactly what keeps it off the tempo clock, the loop guard, the
 * novelty damper and the memory cursor. A reflection that ANSWERS writes no decision: its text
 * lands in a `memory` row and its physical calls are attributed to the job by `llm_call.job_id`.
 */
async function scheduledGenerate(
  ctx: DecideCtx,
  apiKey: string,
  reservation: ScheduleReservation,
  trigger: string,
  generation: GenerationSpec,
  tools?: unknown,
): Promise<GenerateResult | null> {
  const { sim, config, deps } = ctx
  const refuse = (outcome: DecisionOutcome, error: string): null => {
    ctx.companions.push({
      outcome,
      idempotencyKey: `schedule:${reservation.jobId}:${reservation.phase}:${trigger}`,
      error,
      ...decisionClock(ctx.event),
    })
    return null
  }
  const admission = await admitGeneration({
    fence: ctx.fence,
    budgetUsd: sim.budgetUsd,
    deadline: deps.deadline,
    leaseTtlSeconds: config.leaseTtlSeconds,
    lifetimeSpend: deps.ports.lifetimeSpend,
    renewLease: deps.ports.renewLease,
  })
  if (admission.kind === 'budget') return refuse('budget', admission.error)
  if (admission.kind === 'deadline') {
    return refuse('deadline', 'request deadline exhausted before reflection')
  }
  if (admission.kind === 'no_lease') {
    return refuse('no_lease', 'lease expired before reflection')
  }
  try {
    return await deps.ports.generate({
      fence: ctx.fence,
      maxLlmCallsPerHour: config.maxLlmCallsPerHour,
      provider: {
        provider: sim.provider ?? 'openrouter',
        model: sim.model as string,
        apiKey,
        ...(config.baseUrl === null ? {} : { baseUrl: config.baseUrl }),
      },
      runId: ctx.runId,
      jobId: reservation.jobId,
      system: generation.system,
      messages: generation.messages,
      maxTokens: config.maxTokens,
      timeoutMs: admission.timeoutMs,
      ...(tools === undefined ? {} : { tools }),
    })
  } catch (error) {
    if (error instanceof ExecutionRevokedError) throw error
    if (error instanceof LlmCapacityExhaustedError) {
      return refuse('capacity', 'per-hour model-call cap reached')
    }
    ctx.faults.note(`reflection generation failed: ${brief(error)}`)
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
function turnDecision(ctx: DecideCtx, fields: DecisionRecord): DecisionRecord {
  return {
    idempotencyKey: `turn:${ctx.event.event_id}`,
    ...decisionClock(ctx.event),
    ...fields,
  }
}

async function settleNoLease(
  ctx: DecideCtx,
  error: string,
  provider = 'drive',
): Promise<DecideResult> {
  if (ctx.event.urgent || ctx.event.type === 'queue_idle') {
    // Retryable: the mod re-presents the same immutable event and it is recorded then, once.
    return errorEnvelope(
      200,
      'DECISION_BUSY',
      error,
      'retry the same immutable event',
      true,
    )
  }
  return settle(
    ctx,
    { outcome: 'no_lease', error: ctx.faults.joined(error) },
    responseResult(ctx.event.event_id, 'busy', { provider }),
  )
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

/**
 * The record itself could not be written, so nothing is recorded here — a second attempt against
 * the same broken write path buys nothing. The response is retryable and the receipt is released,
 * so the mod re-presents the event and the whole turn is recorded when the path recovers.
 */
async function settlePersistenceError(
  ctx: DecideCtx,
  error: string,
): Promise<DecideResult> {
  await releaseLeaseBestEffort(
    ctx.deps.ports,
    ctx.fence,
  )
  return errorEnvelope(200, 'INGRESS_FINALIZATION_FAILED', error, undefined, true)
}

export function runIdentityFor(sim: SimConfig, config: DecideConfig): RunIdentity {
  const identity = {
    provider: sim.provider,
    model: sim.model as string,
    codeVersion: process.env['SIMS4AI_CODE_VERSION'] ?? null,
    params: {
      budgetUsd: sim.budgetUsd,
      maxLlmCallsPerHour: config.maxLlmCallsPerHour,
      minResponseIntervalSimMin: sim.minResponseIntervalSimMin,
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
  return runIdentity(identity)
}

const brief = (error: unknown): string =>
  (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300)

const stringValue = (value: unknown): string | null => (typeof value === 'string' ? value : null)

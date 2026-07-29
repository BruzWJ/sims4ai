import { describe, expect, it } from 'vitest'

import { agentStateSchema, type NewAgentState } from '../agent'
import type { SimConfig } from '../control'
import type {
  DecisionRecord,
  EventRecord,
  ExecutionFence,
  IngressClaim,
  IngressSettlement,
  ScheduleReservation,
  SoulWorkCommit,
  TurnRecord,
} from '../../../../packages/db/index'
import {
  credentialKeyFor,
  decideEvent,
  deriveDedupeKey,
  gameEventSchema,
  projectStateChange,
  resolveConfig,
  tempoRefusal,
  type DecideDeps,
  type DecidePorts,
  type EventResponseBody,
  type OperationalGameEvent,
} from '../decide'
import { LlmCapacityExhaustedError } from '../llm'
import { createRequestDeadline } from '../request-deadline'
import {
  CAPTURE_SEQUENCE,
  CAPTURE_SESSION_ID,
  EAT,
  GAME_EVENT,
  NAP,
  SELL_APPLE,
  actCall,
  availableActions,
  gameEvent,
} from './game-event.fixture'
import { replyWithMeta } from './llm.fixture'

const reply = replyWithMeta({
  costUsd: '0.00002',
  rawUsage: { cost: '0.00002' },
})
const SERVE_FOOD_ID = 'f'.repeat(64)

const simConfig = (over: Partial<SimConfig> = {}): SimConfig => ({
  userId: 'user-1',
  playerId: 'player-00000000000000000000000000000001',
  simId: '1',
  simName: 'Bella',
  householdId: 'house-1',
  householdName: 'Goth',
  status: 'enabled',
  controlEpoch: 0,
  admittedCaptureSessionId: null,
  admittedCaptureSequence: null,
  admittedRequestId: null,
  provider: 'openrouter',
  model: 'requested/model',
  maxLlmCallsPerHour: null,
  minResponseIntervalSimMin: null,
  memoryFlushIntervalDays: 7,
  soulReflectionIntervalDays: 7,
  budgetUsd: null,
  memoryFlushPeriod: 0,
  soulReflectionPeriod: 0,
  memoryWindowStartTicks: 0,
  memoryCursorId: 0,
  soulReflectionAtTicks: 0,
  memoryStage: 3,
  stageStartTicks: 0,
  params: {},
  ...over,
})

const event = (over: Record<string, unknown> = {}): OperationalGameEvent => gameEvent({
    available_actions: availableActions([EAT, NAP]),
    ...over,
  }) as OperationalGameEvent

const executionFence = (
  over: Partial<ExecutionFence> = {},
): ExecutionFence => ({
  scope: ['player-00000000000000000000000000000001', '1'],
  controlEpoch: 0,
  captureSessionId: CAPTURE_SESSION_ID,
  captureSequence: CAPTURE_SEQUENCE,
  requestId: GAME_EVENT.event_id,
  ...over,
})

const ingressClaim = (
  over: Partial<IngressClaim> = {},
): IngressClaim => ({
  kind: 'event',
  userId: 'user-1',
  playerId: 'player-00000000000000000000000000000001',
  simId: '1',
  requestId: GAME_EVENT.event_id,
  requestHash: 'a'.repeat(64),
  captureSessionId: CAPTURE_SESSION_ID,
  captureSequence: CAPTURE_SEQUENCE,
  controlEpoch: 0,
  token: '00000000-0000-4000-8000-000000000402',
  ...over,
})

const RUN_ID = '01900000-0000-7000-8000-0000000000aa'
const MEMORY_JOB_ID = '01900000-0000-7000-8000-000000000100'
const SOUL_JOB_ID = '01900000-0000-7000-8000-000000000200'
const STAGE_JOB_ID = '01900000-0000-7000-8000-000000000300'
const ASPIRATION_STAGE_JOB_ID = '01900000-0000-7000-8000-000000000202'

const scheduleReservation = (
  over: Partial<ScheduleReservation> = {},
): ScheduleReservation => ({
  jobId: MEMORY_JOB_ID,
  claimToken: '01900000-0000-7000-8000-000000000101',
  fence: executionFence(),
  lane: 'memory',
  phase: 'generate',
  windowStartTicks: 0,
  windowEndTicks: 8 * 2_160_000,
  inputStartTicks: 0,
  inputStartDecisionId: 0,
  inputEndDecisionId: 10,
  period: 1,
  fromStage: null,
  toStage: null,
  stageStartedTicks: null,
  transitionTicks: null,
  dependsOnJobId: null,
  attemptCount: 1,
  ...over,
})

/** Everything one turn committed, whichever primitive committed it. */
interface Committed {
  via: 'recordTurn' | 'parkTurn'
  event: EventRecord | undefined
  decisions: readonly DecisionRecord[]
  attemptIds: readonly string[]
  ingress: IngressSettlement | undefined
}

interface Harness {
  deps: DecideDeps
  ports: DecidePorts
  log: string[]
  committed: () => Committed[]
  parked: () => NewAgentState | null
  /** Every decision this turn recorded, in commit order. */
  decisions: () => DecisionRecord[]
  /** The turn's OWN settlement — the one entry keyed on the admitted event. */
  decision: (eventId?: string) => DecisionRecord | undefined
}

function harness(
  overrides: Partial<DecidePorts> = {},
  config: SimConfig = simConfig(),
): Harness {
  const log: string[] = []
  const committed: Committed[] = []
  let parkedState: NewAgentState | null = null
  const record = (
    via: Committed['via'],
    turn: Partial<TurnRecord> | undefined,
    ingress: IngressSettlement | undefined,
  ) => {
    committed.push({
      via,
      event: turn?.event,
      decisions: turn?.decisions ?? [],
      attemptIds: turn?.attemptIds ?? [],
      ingress,
    })
  }
  const base: DecidePorts = {
    getSim: async () => config,
    providerCredential: async () => 'secret',
    resolveRun: async () => RUN_ID,
    prepareSchedules: async () => ({
      memoryPeriod: config.memoryFlushPeriod ?? 0,
      memoryWindowStartTicks: config.memoryWindowStartTicks ?? 0,
      memoryCursorId: config.memoryCursorId,
      soulPeriod: config.soulReflectionPeriod ?? 0,
      soulReflectionAtTicks: config.soulReflectionAtTicks ?? 0,
    }),
    reserveScheduledWork: async (fence, nowTicks, options) => {
      const stageDue = options.observedStage !== null && config.memoryStage !== null
        && options.observedStage > config.memoryStage
      // A stage transition owns no window of its own: when the stage it is leaving has unflushed
      // life in it, it SPAWNS an ordinary memory job and waits on that.
      const needsFinal = stageDue && config.stageStartTicks !== null
        && nowTicks - config.stageStartTicks >= options.memoryIntervalTicks
      const spawned = needsFinal
        ? scheduleReservation({
          fence,
          windowStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          windowEndTicks: nowTicks,
          inputStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          period: (config.memoryFlushPeriod ?? 0) + 1,
        })
        : null
      const stage = stageDue
        ? scheduleReservation({
          fence,
          jobId: STAGE_JOB_ID,
          claimToken: '01900000-0000-7000-8000-000000000301',
          lane: 'stage',
          phase: spawned === null ? 'stage_summary' : 'await_memory',
          windowStartTicks: config.stageStartTicks ?? nowTicks,
          windowEndTicks: nowTicks,
          inputStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          fromStage: config.memoryStage,
          toStage: options.observedStage,
          stageStartedTicks: config.stageStartTicks,
          transitionTicks: nowTicks,
          period: null,
          dependsOnJobId: spawned?.jobId ?? null,
        })
        : null
      const cadenceMemory = stage === null
        && (config.memoryWindowStartTicks ?? nowTicks) + options.memoryIntervalTicks <= nowTicks
        ? scheduleReservation({
          fence,
          windowStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          windowEndTicks: nowTicks,
          inputStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          period: (config.memoryFlushPeriod ?? 0) + 1,
        })
        : null
      const aspirationStageJobId =
        config.memoryStage === options.aspirationStage && config.stageStartTicks === nowTicks
          ? ASPIRATION_STAGE_JOB_ID
          : null
      const soulDue =
        (config.soulReflectionAtTicks ?? nowTicks) + options.soulIntervalTicks <= nowTicks
        || aspirationStageJobId !== null
      const soul = soulDue
        ? scheduleReservation({
          fence,
          jobId: SOUL_JOB_ID,
          claimToken: '01900000-0000-7000-8000-000000000201',
          lane: 'soul',
          windowStartTicks: config.soulReflectionAtTicks ?? nowTicks,
          windowEndTicks: nowTicks,
          inputStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          period: (config.soulReflectionPeriod ?? 0) + 1,
          dependsOnJobId: aspirationStageJobId,
        })
        : null
      return { memory: spawned ?? cadenceMemory, soul, stage }
    },
    releaseScheduledWork: async () => {},
    commitMemoryWork: async () => true,
    commitSoulWork: async () => true,
    advanceStageAfterMemory: async (reservation) => ({
      ...reservation,
      phase: 'stage_summary',
    }),
    commitStageWork: async () => true,
    loadMemories: async () => [],
    recordModHealth: async () => true,
    claim: async () => 'ok',
    acquireLease: async () => true,
    releaseLease: async () => {},
    renewLease: async () => true,
    parkTurn: async (state, turn, ingress) => {
      // The REAL parkTurn validates against this strict schema and, on failure, logs and returns
      // false — so a malformed state strands the dispatch SILENTLY and the Sim's chain just stops.
      // A stub that accepted anything is how a spread `PromptState` shipped an unrecognized-key
      // rejection to production with every suite green. The stub owes the same contract.
      const valid = agentStateSchema.safeParse(state)
      if (!valid.success) {
        throw new Error(
          `parkTurn was handed a state the real one would refuse: ${valid.error.issues
            .map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
        )
      }
      parkedState = state
      record('parkTurn', turn, ingress)
      return true
    },
    recordTurn: async (_fence, turn, ingress) => { record('recordTurn', turn, ingress) },
    recentActionIds: async () => [],
    consecutiveSameAction: async () => 0,
    ticksSinceLastDecision: async () => null,
    recentLife: async () => [],
    lifetimeSpend: async () => '0',
    generate: async () => reply(),
  }
  const merged = { ...base, ...overrides }
  const ports = Object.fromEntries(Object.entries(merged).map(([name, fn]) => [
    name,
    (...args: unknown[]) => {
      log.push(name)
      return (fn as (...values: unknown[]) => unknown)(...args)
    },
  ])) as unknown as DecidePorts
  const decisions = () => committed.flatMap((entry) => [...entry.decisions])
  return {
    ports,
    log,
    committed: () => committed,
    parked: () => parkedState,
    decisions,
    decision: (eventId = '00000000-0000-4000-8000-000000000401') =>
      decisions().find((entry) => entry.idempotencyKey === `turn:${eventId}`),
    deps: {
      ports,
      tenant: { userId: 'user-1' },
      deadline: createRequestDeadline(60_000),
      ingress: ingressClaim(),
    },
  }
}

const wire = (result: Awaited<ReturnType<typeof decideEvent>>): EventResponseBody =>
  result.body as EventResponseBody
const admittedDeps = (h: Harness, admitted: OperationalGameEvent): DecideDeps => ({
  ...h.deps,
  ingress: ingressClaim({
    requestId: admitted.event_id,
    controlEpoch: admitted.control_epoch,
    captureSessionId: admitted.capture_session_id,
    captureSequence: admitted.capture_sequence,
    playerId: admitted.scope.player_id,
    simId: admitted.scope.sim_id,
  }),
})
const decisions = (h: Harness): DecisionRecord[] => h.decisions()
const witnessedIn = (h: Harness): DecisionRecord | undefined => h.decisions().find(
  (entry) => entry.idempotencyKey?.startsWith('witnessed_autonomy:'),
)
const decision = (
  h: Harness, eventId = '00000000-0000-4000-8000-000000000401',
): DecisionRecord | undefined => h.decision(eventId)

describe('pure decision helpers', () => {
  it('accepts only the exact current event envelope', () => {
    expect(gameEventSchema.parse(GAME_EVENT)).toMatchObject({
      event_id: '00000000-0000-4000-8000-000000000401',
      available_actions: structuredClone(GAME_EVENT.available_actions),
      mod_health: { healthy: true, player_identity: { healthy: true } },
    })
    expect(gameEventSchema.safeParse({ ...GAME_EVENT, ts: null }).success).toBe(false)
    const withoutHealth: Record<string, unknown> = { ...GAME_EVENT }
    delete withoutHealth['mod_health']
    expect(gameEventSchema.safeParse(withoutHealth).success).toBe(false)
    const withoutUrgency: Record<string, unknown> = { ...GAME_EVENT }
    delete withoutUrgency['urgent']
    expect(gameEventSchema.safeParse(withoutUrgency).success).toBe(false)
    for (const field of ['capture_session_id', 'capture_sequence']) {
      const missing: Record<string, unknown> = { ...GAME_EVENT }
      delete missing[field]
      expect(gameEventSchema.safeParse(missing).success).toBe(false)
    }
    for (const captureSequence of ['0', '01', '-1', 1]) {
      expect(gameEventSchema.safeParse({
        ...GAME_EVENT,
        capture_sequence: captureSequence,
      }).success).toBe(false)
    }
    expect(gameEventSchema.safeParse({
      ...GAME_EVENT,
      capture_session_id: 'capture-session',
    }).success).toBe(false)
    expect(gameEventSchema.safeParse({ ...GAME_EVENT, urgent: 1 }).success).toBe(false)
    expect(gameEventSchema.safeParse({ ...GAME_EVENT, unexpected: true }).success).toBe(false)
    expect(gameEventSchema.safeParse({ ...GAME_EVENT, dedupe_key: '' }).success).toBe(false)
    expect(gameEventSchema.safeParse({ ...GAME_EVENT, dedupe_key: null }).success).toBe(false)
  })

  it('accepts the exact current clock and rejects noncanonical values', () => {
    expect(gameEventSchema.safeParse(event({
      sim_context: {
        world: { day: 0, sim_time: '00:00', abs_ticks: 0, game_speed: 1 },
      },
    })).success).toBe(true)
    expect(gameEventSchema.safeParse(event({
      sim_context: {
        world: {
          day: 6, sim_time: '23:59', abs_ticks: Number.MAX_SAFE_INTEGER, game_speed: 1,
          pack_clock_detail: 'preserved',
        },
      },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      sim_context: {
        world: { day: null, sim_time: null, abs_ticks: null, game_speed: 1 },
      },
    })).success).toBe(true)

    expect(gameEventSchema.safeParse(event({
      sim_context: {
        world: { day: '6', sim_time: '09:00', abs_ticks: 900, game_speed: 1 },
      },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      sim_context: {
        world: { day: 7, sim_time: '09:00', abs_ticks: 900, game_speed: 1 },
      },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      sim_context: { world: { sim_time: '24:00' } },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      sim_context: { world: { abs_ticks: Number.MAX_SAFE_INTEGER + 1 } },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      sim_context: { world: { game_speed: Number.POSITIVE_INFINITY } },
    })).success).toBe(false)
  })

  it('accepts only exact canonical wire identities', () => {
    expect(gameEventSchema.safeParse(event({
      scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
    })).success).toBe(true)
    for (const scope of [
      { player_id: '  player-00000000000000000000000000000001', sim_id: '1' },
      { player_id: 'player-00000000000000000000000000000001 ', sim_id: '1' },
      { player_id: 'player-00000000000000000000000000000001', sim_id: ' 1' },
      { player_id: 'player-00000000000000000000000000000001', sim_id: '1 ' },
      { player_id: '0', sim_id: '1' },
      { player_id: 'player-00000000000000000000000000000001', sim_id: '0' },
      { player_id: 1, sim_id: '1' },
    ]) {
      expect(gameEventSchema.safeParse(event({ scope })).success).toBe(false)
    }
    // There is no scopeless sentinel: `sim_id: '0'` fails the ONE strict envelope, so an event
    // with no Sim is a malformed request rather than something a Sim lived. ARCHITECTURE.md §8.
    for (const simId of ['0', '00', ' 0', '0 ', 0]) {
      expect(gameEventSchema.safeParse(gameEvent({
        scope: {
          player_id: 'player-00000000000000000000000000000001',
          sim_id: simId,
        },
        sim_context: { sim_id: simId },
      })).success).toBe(false)
    }
  })

  it('accepts only a canonical UUID event identity', () => {
    expect(gameEventSchema.safeParse(event()).success).toBe(true)
    for (const eventId of [
      'event-1',
      ' 00000000-0000-4000-8000-000000000401',
      '00000000-0000-4000-8000-000000000401 ',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase(),
      401,
    ]) {
      expect(gameEventSchema.safeParse(event({ event_id: eventId })).success).toBe(false)
    }
  })

  it('derives one open-ended dedupe shape for every event type', () => {
    const parsed = gameEventSchema.parse(event({ type: 'unknown_pack_event' }))
    expect(deriveDedupeKey(parsed)).toBe('unknown_pack_event:1:3:9')
  })

  it('projects known and future dynamic state events through one person-facing path', () => {
    const changes = [
      projectStateChange('BillsDelivered', {}),
      projectStateChange('TestEvent.BuffBegan', { buff: { name: 'Starving' } }),
      projectStateChange('SkillLevelChange', { skill: { name: 'Cooking', level: 4 } }),
      projectStateChange('RelationshipBitAdded', { relationship: { name: 'Close Friend' } }),
      projectStateChange('UnknownFutureEvent', { surprise: 'A strange breeze' }),
    ]

    expect(changes.map((item) => item.change)).toEqual([
      'Bills delivered',
      'Feeling began',
      'Skill level changed',
      'Relationship detail added',
      'Unknown future',
    ])
    expect(changes[1]?.details).toContain('Feeling name: Starving.')
    expect(changes[2]?.details).toEqual(['Skill level: 4.', 'Skill name: Cooking.'])
    expect(new Set(changes.map((item) => item.change)).size).toBe(5)
  })

  it('keeps emergency meaning while removing substrate, flags, and identifiers', () => {
    const projected = projectStateChange('SimDeathTypeSet', {
      urgent: true,
      event_id: '00000000-0000-4000-8000-000000000410',
      debug: true,
      emergency: 'fire',
      motive: { name: 'starving' },
      _private: 'game mod player',
    })
    const text = JSON.stringify(projected)

    expect(text).toContain('Fire')
    expect(text).toContain('Starving')
    expect(text).not.toMatch(/SimDeathTypeSet|00000000-0000-4000-8000-000000000410|urgent|truncated|_private/i)
    expect(text).not.toMatch(/\b(?:game|sim|player|mod|npc|simulation)\b/i)
  })

  it('bounds dynamic payload depth, count, and prose without serializing objects', () => {
    const projected = projectStateChange('UnknownPackStateEvent', {
      alpha: 'x'.repeat(5_000),
      beta: { first: 1, second: 2, deeper: { hidden: 'never' } },
      gamma: ['one', 'two', 'three'],
      delta: { raw: { object: { never: 'serialized' } } },
      epsilon: Number.POSITIVE_INFINITY,
    })

    expect(projected.details.length).toBeLessThanOrEqual(4)
    expect(projected.details.every((detail) => detail.length <= 120)).toBe(true)
    expect(projected.details.join(' ')).not.toContain('[object Object]')
    expect(projected.details.join(' ')).not.toContain('serialized')
    expect(projected.details.join(' ')).not.toContain('hidden')
  })

  it('accepts only numeric behavior settings from the current params contract', () => {
    const resolved = resolveConfig(simConfig({
      maxLlmCallsPerHour: 9,
      params: { critical_need: 12, max_tokens: '900' },
    }))
    expect(resolved.criticalNeed).toBe(12)
    expect(resolved.maxTokens).toBe(512)
    expect(resolved.maxLlmCallsPerHour).toBe(9)
  })

  it('selects a provider-specific credential unless explicitly overridden', () => {
    expect(credentialKeyFor('openrouter', null)).toBe('OPENROUTER_API_KEY')
    expect(credentialKeyFor('together-ai', null)).toBe('TOGETHER_AI_API_KEY')
    expect(credentialKeyFor('groq', 'PRIVATE_KEY')).toBe('PRIVATE_KEY')
  })
})

describe('pre-record gates', () => {
  it('starts work only from the exact ingress execution admitted before decision gates', async () => {
    const h = harness()
    await decideEvent(event(), h.deps)
    expect(h.log.indexOf('getSim')).toBeLessThan(h.log.indexOf('recordModHealth'))
    expect(h.log.indexOf('getSim')).toBeLessThan(h.log.indexOf('claim'))
  })

  it('rejects an event that does not match its admitted ingress execution', async () => {
    const h = harness()
    h.deps.ingress = ingressClaim({ captureSequence: '2' })

    await expect(decideEvent(event(), h.deps)).rejects.toThrow(
      'decision event does not match its admitted ingress execution',
    )
    expect(h.committed()).toEqual([])
    expect(h.log).not.toContain('recordModHealth')
  })

  it('records nothing at all when the Sim lookup crashes before the recording boundary', async () => {
    const h = harness({
      getSim: async () => { throw new Error('Sim lookup failed') },
    })
    const result = await decideEvent(event(), h.deps)
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ error: { code: 'DECISION_ERROR' } })
    // There is no run to hang a row on yet, so the ingress layer's own backstop settles it.
    expect(h.committed()).toEqual([])
    expect(h.log).not.toContain('resolveRun')
  })

  it('leaves unknown and non-enabled roster Sims completely inert', async () => {
    for (const config of [null, simConfig({ status: 'paused' }), simConfig({ status: 'unconfigured' })]) {
      const h = harness({ getSim: async () => config })
      const result = await decideEvent(event(), h.deps)
      expect(result.status).toBe(200)
      expect(wire(result).decision).toBe('noop')
      expect(h.committed()).toEqual([])
      expect(h.log).not.toContain('claim')
      expect(h.log).not.toContain('generate')
      expect(h.log).not.toContain('recordModHealth')
    }
  })
})

describe('the pre-claim tempo gate (§6 gate 4)', () => {
  const tenant = { userId: 'user-1' }

  it('refuses a routine event inside the interval without consuming anything', async () => {
    const h = harness(
      { ticksSinceLastDecision: async () => 29 * 1500 },
      simConfig({ minResponseIntervalSimMin: 30 }),
    )
    const refusal = await tempoRefusal(event({ type: 'mood_changed' }), tenant, h.ports)

    expect(refusal).not.toBeNull()
    expect(refusal?.status).toBe(200)
    expect(refusal?.provider).toBe('drive')
    expect(wire(refusal!)).toMatchObject({ decision: 'noop', tool_calls: [] })
    // The gate read the Sim and the clock and touched NOTHING else: no claim, no record, no run —
    // so the admitted request a parked act chain resumes on stays current.
    expect(h.log).toEqual(['getSim', 'ticksSinceLastDecision'])
    expect(h.committed()).toEqual([])
  })

  it('passes an elapsed interval, a never-lived Sim, and an unpaced Sim', async () => {
    for (const [config, since] of [
      [simConfig({ minResponseIntervalSimMin: 30 }), 31 * 1500],
      [simConfig({ minResponseIntervalSimMin: 30 }), null],
      [simConfig(), 1],
    ] as const) {
      const h = harness({ ticksSinceLastDecision: async () => since }, config)
      await expect(
        tempoRefusal(event({ type: 'mood_changed' }), tenant, h.ports),
      ).resolves.toBeNull()
      // An unpaced Sim never even reads the clock.
      if (config.minResponseIntervalSimMin === null) {
        expect(h.log).toEqual(['getSim'])
      }
    }
  })

  it('treats a backward clock as elapsed — a save reload must never freeze the Sim', async () => {
    // abs_ticks went backwards: the Sim is living a restored timeline that has genuinely
    // waited. Pacing it from a future the reload undid would refuse every event until the
    // clock re-passed the old point.
    const h = harness(
      { ticksSinceLastDecision: async () => -90_000 },
      simConfig({ minResponseIntervalSimMin: 30 }),
    )
    await expect(
      tempoRefusal(event({ type: 'mood_changed' }), tenant, h.ports),
    ).resolves.toBeNull()
  })

  it('passes an event that carries no clock instead of guessing with ours', async () => {
    // Tempo runs on the SIM'S clock; without one there is nothing to pace with. The per-hour
    // call cap still binds spend — that is the wall clock's only job.
    const h = harness(
      { ticksSinceLastDecision: async () => { throw new Error('must not be read') } },
      simConfig({ minResponseIntervalSimMin: 30 }),
    )
    const clockless = event({ type: 'mood_changed' })
    clockless.sim_context.world.abs_ticks = null
    await expect(tempoRefusal(clockless, tenant, h.ports)).resolves.toBeNull()
    expect(h.log).toEqual(['getSim'])
  })

  it('drops a mid-action heartbeat before the claim, without reading the clock', async () => {
    const h = harness()
    const refusal = await tempoRefusal(event({
      type: 'heartbeat',
      sim_context: { age: 'Age.TEEN', is_idle: false, needs: { hunger: 50 } },
    }), tenant, h.ports)

    expect(wire(refusal!).decision).toBe('noop')
    expect(h.log).toEqual(['getSim'])
    expect(h.committed()).toEqual([])
  })

  it('paces routine events but lets explicit urgency and queue-idle through to decide', async () => {
    const config = simConfig({ minResponseIntervalSimMin: 30 })
    for (const [raw, admitted] of [
      [event({ type: 'mood_changed' }), false],
      [event({ type: 'mood_changed', payload: { urgent: true } }), false],
      [event({ type: 'mood_changed', urgent: true }), true],
      [event(), true],
    ] as const) {
      const h = harness({ ticksSinceLastDecision: async () => 1 }, config)
      const refusal = await tempoRefusal(raw, tenant, h.ports)
      // The route claims ingress and decides only when the gate returned null.
      if (refusal === null) await decideEvent(raw, h.deps)
      expect(refusal === null).toBe(admitted)
      expect(h.log.includes('generate')).toBe(admitted)
      if (!admitted) expect(h.committed()).toEqual([])
    }
  })

  it('leaves unknown, disabled and re-epoched Sims to the claim path', async () => {
    for (const config of [
      null,
      simConfig({ status: 'paused', minResponseIntervalSimMin: 30 }),
      simConfig({ minResponseIntervalSimMin: 30, controlEpoch: 9 }),
    ]) {
      const h = harness({
        getSim: async () => config,
        ticksSinceLastDecision: async () => 1,
      })
      await expect(
        tempoRefusal(event({ type: 'mood_changed' }), tenant, h.ports),
      ).resolves.toBeNull()
      expect(h.log).toEqual(['getSim'])
    }
  })

  it('propagates a crashed clock read so ingress can refuse it without claiming', async () => {
    const h = harness({
      ticksSinceLastDecision: async () => { throw new Error('tempo lookup failed') },
    }, simConfig({ minResponseIntervalSimMin: 30 }))
    await expect(
      tempoRefusal(event({ type: 'mood_changed' }), tenant, h.ports),
    ).rejects.toThrow('tempo lookup failed')
    // The clock is read before any claim or recording boundary, so nothing was consumed.
    expect(h.committed()).toEqual([])
    expect(h.log).not.toContain('resolveRun')
  })
})

describe('recorded gates', () => {
  it('commits the event, its decisions and the request receipt in ONE transaction', async () => {
    const h = harness()
    await decideEvent(event(), h.deps)

    // One write, not four: a crash can never leave a settled request with no narration.
    expect(h.committed()).toHaveLength(1)
    const [turn] = h.committed()
    expect(turn?.event).toMatchObject({ type: 'queue_idle', urgent: false })
    expect(turn?.decisions).toHaveLength(1)
    expect(turn?.ingress?.claim).toEqual(h.deps.ingress)
  })

  it.each([
    [{ sim_context: { on_lot: false } }, 'off_lot'],
    [{ sim_context: { world: { game_speed: 3 } } }, 'fast_forward'],
  ])('records %s as %s', async (change, outcome) => {
    const h = harness()
    await decideEvent(event(change), h.deps)
    expect(decision(h)?.outcome).toBe(outcome)
    expect(h.log).not.toContain('generate')
  })

  it('records a duplicate after the cheap world gates', async () => {
    const h = harness({ claim: async () => 'duplicate' })
    await decideEvent(event(), h.deps)
    expect(decision(h)?.outcome).toBe('deduped')
  })

  it('admits distinct queue-idle dispatches in one Sim-hour and dedupes a replay', async () => {
    const claimed = new Set<string>()
    const keys: string[] = []
    const h = harness({
      claim: async (key) => {
        keys.push(key)
        if (claimed.has(key)) return 'duplicate'
        claimed.add(key)
        return 'ok'
      },
    })
    const first = event({
      event_id: '00000000-0000-4000-8000-000000000411',
      capture_sequence: '11',
      dedupe_key: 'queue_idle:dispatch-1',
      payload: { caused_by: 'dispatch-1' },
    })
    await decideEvent(first, admittedDeps(h, first))
    const second = event({
      event_id: '00000000-0000-4000-8000-000000000412',
      capture_sequence: '12',
      dedupe_key: 'queue_idle:dispatch-2',
      payload: { caused_by: 'dispatch-2' },
    })
    await decideEvent(second, admittedDeps(h, second))
    const replay = event({
      event_id: '00000000-0000-4000-8000-000000000413',
      capture_sequence: '13',
      dedupe_key: 'queue_idle:dispatch-1',
      payload: { caused_by: 'dispatch-1' },
    })
    await decideEvent(replay, admittedDeps(h, replay))

    expect(keys).toEqual([
      'queue_idle:dispatch-1',
      'queue_idle:dispatch-2',
      'queue_idle:dispatch-1',
    ])
    expect(h.log.filter((entry) => entry === 'generate')).toHaveLength(2)
    expect(decision(h, '00000000-0000-4000-8000-000000000411')?.outcome).toBe('noop')
    expect(decision(h, '00000000-0000-4000-8000-000000000412')?.outcome).toBe('noop')
    expect(decision(h, '00000000-0000-4000-8000-000000000413')?.outcome).toBe('deduped')
  })

  it('journals only the scoped Sim\'s witnessed engine-autonomy act', async () => {
    const h = harness({
      generate: async () => { throw new Error('provider unavailable') },
    })
    const witnessed = event({
      event_id: '00000000-0000-4000-8000-000000000414',
      capture_sequence: '14',
      type: SERVE_FOOD_ID,
      payload: {
        autonomous: true,
        actor: { sim_id: '1', name: 'Bella Goth' },
        what: 'Serve dinner',
      },
    })
    await decideEvent(witnessed, admittedDeps(h, witnessed))

    // Autopilot, like every other act the Sim did not deliberate: the bare label and no invented
    // reason. The game chose it, so it is something the Sim LIVED and every clock counts it.
    expect(witnessedIn(h)).toMatchObject({
      outcome: 'drive',
      idempotencyKey: 'witnessed_autonomy:00000000-0000-4000-8000-000000000414',
      actionId: SERVE_FOOD_ID,
      actionLabel: 'Serve dinner',
      description: null,
      absTicks: 42,
    })
  })

  it('keeps another Sim\'s autonomous act as event context without adding it to RECENT LIFE', async () => {
    const h = harness()
    await decideEvent(event({
      type: SERVE_FOOD_ID,
      payload: {
        autonomous: true,
        actor: { sim_id: '2', name: 'Mortimer Goth' },
        what: 'Serve dinner',
      },
    }), h.deps)
    expect(witnessedIn(h)).toBeUndefined()
  })

  it('keeps busy and paced autonomy outside the journal, then journals admitted events once', async () => {
    const autonomy = {
      autonomous: true,
      actor: { sim_id: '1', name: 'Bella Goth' },
      what: 'Serve dinner',
    }
    const cases: Array<{
      raw: OperationalGameEvent
      paced?: boolean
      expected: number
    }> = [
      {
        raw: event({ type: 'heartbeat', payload: autonomy, sim_context: { is_idle: false } }),
        expected: 0,
      },
      { raw: event({ type: 'mood_changed', payload: autonomy }), paced: true, expected: 0 },
      {
        raw: event({
          type: SERVE_FOOD_ID, payload: autonomy, sim_context: { on_lot: false },
        }),
        expected: 1,
      },
      {
        raw: event({
          type: SERVE_FOOD_ID, payload: autonomy,
          sim_context: { world: { game_speed: 3 } },
        }),
        expected: 1,
      },
      { raw: event({ type: SERVE_FOOD_ID, payload: autonomy }), expected: 1 },
    ]
    for (const testCase of cases) {
      const h = harness({
        ticksSinceLastDecision: async () => 1,
      }, simConfig({ minResponseIntervalSimMin: testCase.paced ? 30 : null }))
      // The route runs §6 gate 4 above the ingress claim; only a passed event reaches decide.
      const refusal = await tempoRefusal(testCase.raw, h.deps.tenant, h.ports)
      if (refusal === null) await decideEvent(testCase.raw, h.deps)
      expect(decisions(h).filter(
        (entry) => entry.idempotencyKey?.startsWith('witnessed_autonomy:'),
      )).toHaveLength(testCase.expected)
      if (testCase.paced) expect(h.committed()).toEqual([])
    }
  })
})

describe('lease-loss settlement', () => {
  const expectTerminalSettlement = (
    h: Harness,
    result: Awaited<ReturnType<typeof decideEvent>>,
  ) => {
    expect(wire(result).tool_calls).toEqual([])
    // `no_lease` is one of the server's OWN refusals: it gets a row so the record survives it,
    // and every clock that paces the Sim excludes it by predicate.
    expect(decisions(h)).toEqual([
      expect.objectContaining({
        idempotencyKey: 'turn:00000000-0000-4000-8000-000000000401',
        outcome: 'no_lease',
      }),
    ])
  }

  it('settles an unavailable initial lease before any generation', async () => {
    const h = harness({ acquireLease: async () => false })
    const result = await decideEvent(event({ type: 'mood_changed' }), h.deps)

    expectTerminalSettlement(h, result)
    expect(wire(result).decision).toBe('busy')
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('parkTurn')
  })

  it.each([
    ['urgent', event({ type: 'fire_started', urgent: true })],
    ['queue_idle', event({
      type: 'queue_idle',
      payload: { caused_by: '00000000-0000-4000-8000-000000000111' },
    })],
  ])('leaves a lossless %s event retryable when the lease is unavailable', async (_lane, input) => {
    const h = harness({ acquireLease: async () => false })

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await decideEvent(input, h.deps)
      expect(result.body).toMatchObject({
        error: { code: 'DECISION_BUSY', retryable: true },
      })
    }
    expect(h.committed()).toEqual([])
    expect(h.log).not.toContain('generate')
  })

  it('settles lease loss at the pre-generation renewal', async () => {
    const h = harness({ renewLease: async () => false })
    const result = await decideEvent(event({ type: 'mood_changed' }), h.deps)

    expectTerminalSettlement(h, result)
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('parkTurn')
  })

  it('distinguishes park-time lease loss from persistence failure', async () => {
    let renewals = 0
    const lost = harness({
      renewLease: async () => { renewals += 1; return renewals === 1 },
      generate: async (options) => reply({
        text: 'I eat because I am hungry.',
        toolCalls: [{
          id: 'eat-now',
          ...actCall(options, EAT.label, 'I eat because I am hungry.'),
        }],
      }),
    })
    const lostResult = await decideEvent(event({ type: 'mood_changed' }), lost.deps)
    expectTerminalSettlement(lost, lostResult)
    expect(lost.log).not.toContain('parkTurn')

    const failed = harness({
      parkTurn: async () => false,
      generate: async (options) => reply({
        text: 'I eat because I am hungry.',
        toolCalls: [{
          id: 'eat-now',
          ...actCall(options, EAT.label, 'I eat because I am hungry.'),
        }],
      }),
    })
    const failedResult = await decideEvent(event(), failed.deps)
    expect(failedResult.body).toMatchObject({
      error: { code: 'INGRESS_FINALIZATION_FAILED', retryable: true },
    })
    // The transaction rolled back, so nothing about the turn is visible — but the physical model
    // call is already its own committed row, with a NULL decision, which is exactly right.
    expect(failed.decisions()).toEqual([])
    expect(failed.log).toContain('parkTurn')
  })
})

describe('one model-first loop', () => {
  it('keeps an unavailable action diagnostic while presenting no action tool', async () => {
    const detail = 'potential_interactions unavailable'
    let toolsOffered = true
    const actions = availableActions([])
    actions.dynamic.health = { status: 'unavailable', reasons: [detail] }
    const h = harness({
      generate: async (options) => {
        toolsOffered = options.tools !== undefined
        return reply()
      },
    })

    const result = await decideEvent(event({
      available_actions: actions,
    }), h.deps)

    expect(wire(result)).toMatchObject({ decision: 'noop', tool_calls: [] })
    expect(toolsOffered).toBe(false)
    expect(decision(h)?.error).toBe(`action choices unavailable: ${detail}`)
  })

  it('persists and dispatches a life-management action through act', async () => {
    let tools: string[] = []
    let answered = ''
    const h = harness({
      generate: async (options) => {
        tools = ((options.tools ?? []) as { name: string }[]).map((tool) => tool.name)
        const call = actCall(options, SELL_APPLE.label, 'I sell the apple.')
        answered = call.args.doing
        return reply({
          text: 'I sell the apple because I no longer need it.',
          toolCalls: [call],
        })
      },
    })

    const result = await decideEvent(event({
      available_actions: availableActions([EAT, NAP, SELL_APPLE]),
    }), h.deps)

    expect(tools).toEqual(['act'])
    // The model answered by NAMING the thing; everything the Sim's record, its recency and its
    // loop guard key on is the durable id those words resolved back to — which the model never
    // sees, never utters, and cannot guess.
    expect(answered).toBe(`${SELL_APPLE.label} — ${SELL_APPLE.target}`)
    expect(answered).not.toContain(SELL_APPLE.id)
    expect(wire(result)).toMatchObject({
      decision: 'act',
      tool_calls: [{
        name: 'act', args: { action_id: SELL_APPLE.id },
      }],
    })
    const parked = h.parked()
    expect(parked?.pendingToolCalls[0]).toMatchObject({
      name: 'act', label: SELL_APPLE.label,
    })
    expect(parked?.userId).toBe('user-1')
    expect(parked?.pendingToolCalls[0]?.id).toBe(wire(result).tool_calls[0]?.id)
    expect(parked?.pendingToolCalls[0]?.id).toMatch(/^[0-9a-f-]{36}$/)
    // The parked state carries the run ID it started under, not a configuration to re-derive.
    expect(parked?.record.runId).toBe(RUN_ID)
    expect(decision(h)).toMatchObject({
      outcome: 'act',
      actionId: SELL_APPLE.id,
      actionLabel: SELL_APPLE.label,
      description: 'I sell the apple.',
    })
  })

  it('never routes a life-management entry through dynamic survival', async () => {
    const h = harness({ providerCredential: async () => null })
    const result = await decideEvent(event({
      available_actions: availableActions([SELL_APPLE]),
      sim_context: { needs: { hunger: 5 } },
    }), h.deps)

    expect(wire(result)).toMatchObject({ decision: 'noop', tool_calls: [] })
    expect(h.parked()).toBeNull()
  })

  it.each(['lifetimeSpend', 'renewLease'] as const)(
    'keeps a thrown %s admission failure outside provider fallback',
    async (failedPort) => {
      const failure = new Error(`${failedPort} unavailable`)
      const overrides: Partial<DecidePorts> = failedPort === 'lifetimeSpend'
        ? { lifetimeSpend: async () => { throw failure } }
        : { renewLease: async () => { throw failure } }
      const h = harness(
        overrides,
        simConfig({ budgetUsd: failedPort === 'lifetimeSpend' ? '1.00' : null }),
      )
      const ingress: IngressClaim = {
        kind: 'event',
        userId: 'user-1',
        playerId: 'player-00000000000000000000000000000001',
        simId: '1',
        requestId: '00000000-0000-4000-8000-000000000401',
        requestHash: 'a'.repeat(64),
        captureSessionId: CAPTURE_SESSION_ID,
        captureSequence: CAPTURE_SEQUENCE,
        controlEpoch: 0,
        token: '01900000-0000-7000-8000-000000000301',
      }
      h.deps.ingress = ingress

      const result = await decideEvent(event(), h.deps)

      expect(result).toEqual({
        status: 200,
        provider: null,
        body: {
          error: {
            code: 'DECISION_ERROR',
            message: `Error: ${failedPort} unavailable`,
          },
        },
      })
      expect(h.log).toContain(failedPort)
      expect(h.log).toContain('releaseLease')
      expect(h.log).not.toContain('generate')
      expect(h.log).not.toContain('parkTurn')
      // One transaction: the error entry and the receipt that settles the HTTP response.
      expect(h.committed()).toEqual([expect.objectContaining({
        via: 'recordTurn',
        decisions: [expect.objectContaining({
          outcome: 'error',
          idempotencyKey: 'ingress-error:00000000-0000-4000-8000-000000000401',
          error: `Error: ${failedPort} unavailable`,
        })],
        ingress: {
          claim: ingress,
          response: {
            responseText: JSON.stringify(result.body),
            status: 200,
            provider: null,
          },
        },
      })])
      expect(h.decisions()[0]).not.toHaveProperty('description')
      expect(h.decisions()[0]).not.toHaveProperty('actionLabel')
    },
  )

  it('records a rate-cap no-action only when no matching dynamic action exists', async () => {
    const h = harness({
      generate: async () => { throw new LlmCapacityExhaustedError(0) },
    })
    await decideEvent(event({ available_actions: availableActions([]) }), h.deps)
    expect(decisions(h)).toHaveLength(1)
    expect(decision(h)).toMatchObject({
      outcome: 'no_actions',
      error: 'per-hour model-call cap reached; fallback:rate_cap',
    })
    expect(decision(h)?.description).toBeUndefined()
    expect(decision(h)?.actionId).toBeUndefined()
  })
})

describe('safe dispatch and durable continuation', () => {
  it('records rejection for an action that was never on the menu', async () => {
      const reason = 'I go.'
      const h = harness({
        // A complete, well-formed call for something never offered: refused, not run.
        generate: async () => reply({
          text: 'I try.',
          toolCalls: [{ name: 'act', args: { doing: 'Teleport — Anywhere', reason } }],
        }),
        releaseLease: async () => { throw new Error('lease cleanup failed') },
      })

      const result = await decideEvent(event(), h.deps)

      expect(wire(result)).toMatchObject({ decision: 'noop', reply: reason, tool_calls: [] })
      expect(decision(h)).toMatchObject({
        outcome: 'rejected_action', description: reason,
      })
      expect(decision(h)).not.toHaveProperty('actionId')
      expect(h.log).toContain('releaseLease')
      expect(h.parked()).toBeNull()
    })

  it('does not return an action when its durable continuation cannot be parked', async () => {
    const h = harness({
      parkTurn: async () => false,
      generate: async (options) => reply({
        text: 'I am going to eat.',
        toolCalls: [{
          id: 'tool-1',
          ...actCall(options, EAT.label, 'I eat because I am hungry.'),
        }],
      }),
    })
    const result = await decideEvent(event(), h.deps)

    expect(result.body).toMatchObject({
      error: { code: 'INGRESS_FINALIZATION_FAILED', retryable: true },
    })
    expect(h.log).toContain('releaseLease')
    // The record itself could not be written, so nothing is recorded — the response is retryable
    // and the mod re-presents the same immutable event.
    expect(h.decisions()).toEqual([])
  })
})

describe('request-wide generation deadline', () => {
  it('delivers only an action whose continuation was parked before the cutoff', async () => {
    const now = 1_000
    let suppliedTimeout = 0
    const h = harness({
      generate: async (options) => {
        suppliedTimeout = options.timeoutMs
        return reply({
          text: 'I eat because I am hungry.',
          toolCalls: [{
            id: 'before-cutoff',
            ...actCall(options, EAT.label, 'I eat because I am hungry.'),
          }],
        })
      },
    })
    h.deps.deadline = createRequestDeadline(100, () => now)

    const result = await decideEvent(event(), h.deps)

    expect(suppliedTimeout).toBe(100)
    expect(wire(result).tool_calls).toHaveLength(1)
    expect(h.parked()?.pendingToolCalls[0]?.id).toBe(wire(result).tool_calls[0]?.id)
    expect(h.log).not.toContain('releaseLease')
  })

  it('falls through from a provider timeout to a parked survival action', async () => {
    let now = 1_000
    const h = harness({
      generate: async (options) => {
        expect(options.timeoutMs).toBe(100)
        now += 101
        throw new DOMException('request deadline', 'TimeoutError')
      },
    })
    h.deps.deadline = createRequestDeadline(100, () => now)

    const result = await decideEvent(event(), h.deps)

    expect(wire(result).tool_calls).toMatchObject([
      { name: 'act', args: { action_id: NAP.id } },
    ])
    expect(h.parked()?.pendingToolCalls[0]).toMatchObject({
      label: NAP.label,
    })
    expect(h.log).not.toContain('releaseLease')
    expect(decision(h)).toMatchObject({ outcome: 'drive', actionId: NAP.id })
  })

  it('runs coincident schedules in parallel and uses survival after the shared cutoff', async () => {
    const DAY = 2_160_000
    let now = 1_000
    let generations = 0
    const released: ScheduleReservation[] = []
    const h = harness({
      releaseScheduledWork: async (reservation) => { released.push(reservation) },
      generate: async () => {
        generations += 1
        now += 100
        throw new DOMException('request deadline', 'TimeoutError')
      },
    }, simConfig({
      memoryWindowStartTicks: 0,
      memoryFlushPeriod: 0,
      soulReflectionAtTicks: 0,
      soulReflectionPeriod: 0,
    }))
    h.deps.deadline = createRequestDeadline(100, () => now)

    const result = await decideEvent(event({
      sim_context: { world: { day: 1, sim_time: '00:00', abs_ticks: 8 * DAY } },
    }), h.deps)

    expect(generations).toBe(2)
    expect(new Set(released.map((reservation) => reservation.lane))).toEqual(new Set(['memory', 'soul']))
    expect(wire(result).tool_calls).toMatchObject([
      { name: 'act', args: { action_id: NAP.id } },
    ])
    expect(h.parked()?.pendingToolCalls[0]).toMatchObject({ args: { action_id: NAP.id } })
    expect(h.log).not.toContain('releaseLease')
  })
})

describe('independent scheduled memory', () => {
  it('skips only scheduled work for a stale capture and still makes the ordinary decision', async () => {
    const h = harness({
      prepareSchedules: async () => null,
      reserveScheduledWork: async () => {
        throw new Error('stale captures must not reserve scheduled work')
      },
    })

    const result = await decideEvent(event(), h.deps)

    expect(h.log).toContain('generate')
    expect(h.log).not.toContain('reserveScheduledWork')
    expect(result.status).toBe(200)
  })

  const DAY = 2_160_000

  const ageUpEvent = (nowTicks: number) => event({
    sim_context: {
      age: 'Age.TEEN', is_idle: true, needs: { hunger: 60 },
      world: { day: 1, sim_time: '00:00', abs_ticks: nowTicks },
    },
  })
  const teenEvent = (nowTicks: number, over: Record<string, unknown> = {}) => event({
    sim_context: {
      age: 'Age.TEEN', is_idle: true, needs: { hunger: 60 },
      world: { day: 1, sim_time: '00:00', abs_ticks: nowTicks },
      aspiration_options: [{ aspiration: 'creative', label: 'Creative', category: null }],
    },
    ...over,
  })
  const teenConfig = (nowTicks: number) => simConfig({
    memoryStage: 3, stageStartTicks: nowTicks,
    memoryWindowStartTicks: nowTicks, soulReflectionAtTicks: 0,
  })
  const aspirationReply = (id = 'asp-1', text = 'I want to make things.') => reply({
    text, toolCalls: [{ id, name: 'set_aspiration', args: { aspiration: 'creative' } }],
  })

  it('runs a due memory flush without running an undued soul reflection', async () => {
    const writes: unknown[] = []
    let calls = 0
    const h = harness({
      commitMemoryWork: async (reservation, memory) => {
        writes.push({ kind: 'period', period: reservation.period, ...memory })
        return true
      },
      generate: async () => {
        calls += 1
        return calls === 1 ? reply({ text: 'I cooked and met Nina.' }) : reply()
      },
    }, simConfig({
      memoryFlushPeriod: 0,
      soulReflectionPeriod: 2,
      soulReflectionAtTicks: 2 * DAY,
    }))
    await decideEvent(event({
      sim_context: { world: { day: 1, sim_time: '00:00', abs_ticks: 8 * DAY } },
    }), h.deps)
    expect(h.log).toContain('reserveScheduledWork')
    expect(writes).toMatchObject([{ kind: 'period', period: 1 }])
    expect(calls).toBe(2)
  })

  it('runs coincident schedules in parallel and attributes every attempt to the turn', async () => {
    let scheduledStarted = 0
    let calls = 0
    const jobs: (string | null | undefined)[] = []
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    const h = harness({
      generate: async (options) => {
        calls += 1
        jobs.push(options.jobId)
        options.onAttempt?.(String(calls))
        const prompt = options.messages[0]?.content ?? ''
        if (prompt.includes('days of your life') || prompt.includes('noticed about yourself')) {
          scheduledStarted += 1
          // Neither reflection may finish before the other starts: they run concurrently.
          if (scheduledStarted === 2) release()
          await barrier
        }
        return reply({ text: 'I remember enough.' })
      },
    }, simConfig({ budgetUsd: '1.0000' }))
    const result = await decideEvent(event({
      sim_context: { world: { day: 1, sim_time: '00:00', abs_ticks: 8 * DAY } },
    }), h.deps)
    expect(scheduledStarted).toBe(2)
    // Two reflections plus the ordinary body turn.
    expect(calls).toBe(3)
    // A reflection's calls are attributed to its JOB; only the body's belong to the decision.
    expect(jobs.filter((job) => job != null).sort()).toEqual([MEMORY_JOB_ID, SOUL_JOB_ID].sort())
    expect(jobs.filter((job) => job == null)).toHaveLength(1)
    expect(wire(result)).toMatchObject({ decision: 'noop', reply: 'I remember enough.' })
    // Both reflections and the body turn commit together, in the ONE transaction that also
    // settles the request's receipt.
    expect(h.committed()).toHaveLength(1)
    expect(h.committed()[0]?.via).toBe('recordTurn')
    // ONLY the body's attempt is attributed to the decision. A reflection that answers writes no
    // decision at all — its text lands in a `memory` row and its calls carry `llm_call.job_id`.
    expect(h.committed()[0]?.attemptIds).toEqual(['3'])
  })

  it('admits each coincident schedule against the cumulative budget and releases both claims', async () => {
    const released: ScheduleReservation[] = []
    const h = harness({
      lifetimeSpend: async () => '1.00',
      releaseScheduledWork: async (reservation) => { released.push(reservation) },
    }, simConfig({ budgetUsd: '1.00' }))

    const result = await decideEvent(event({
      sim_context: { world: { day: 1, sim_time: '00:00', abs_ticks: 8 * DAY } },
    }), h.deps)

    expect(h.log).not.toContain('generate')
    expect(new Set(released.map((reservation) => reservation.lane)))
      .toEqual(new Set(['memory', 'soul']))
    // A refused reflection earns a row of its OWN, carrying a refusal outcome — which is what
    // keeps it off the tempo clock, the loop guard, the novelty damper and the memory cursor.
    expect(decisions(h).filter(
      (entry) => entry.idempotencyKey?.startsWith('schedule:'),
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcome: 'budget' }),
      expect.objectContaining({ outcome: 'budget' }),
    ]))
    expect(wire(result).tool_calls).toMatchObject([
      { name: 'act', args: { action_id: NAP.id } },
    ])
    expect(h.parked()?.pendingToolCalls[0]).toMatchObject({ args: { action_id: NAP.id } })
    // The Sim DID act, so the turn's own outcome is the autopilot one and every clock counts it.
    expect(decision(h)).toMatchObject({ outcome: 'drive', actionId: NAP.id })
  })

  it.each(['provider error', 'blank output', 'rate denial'] as const)(
    'releases the same memory reservation after %s',
    async (failure) => {
      const released: string[] = []
      let commits = 0
      let scheduledGenerations = 0
      const h = harness({
        releaseScheduledWork: async (reservation) => { released.push(reservation.jobId) },
        commitMemoryWork: async () => { commits += 1; return true },
        generate: async (options) => {
          if (failure === 'rate denial') throw new LlmCapacityExhaustedError(0)
          if ((options.messages[0]?.content ?? '').includes('days of your life')) {
            scheduledGenerations += 1
            if (failure === 'provider error') throw new Error('provider down')
            if (failure === 'blank output') return reply({ text: '   ' })
          }
          return reply()
        },
      }, simConfig({ soulReflectionAtTicks: 8 * DAY }))

      await decideEvent(event({
        sim_context: { world: { day: 1, sim_time: '00:00', abs_ticks: 8 * DAY } },
      }), h.deps)

      expect(released).toEqual([MEMORY_JOB_ID])
      expect(commits).toBe(0)
      expect(scheduledGenerations).toBe(failure === 'rate denial' ? 0 : 1)
    },
  )

  it('feeds RECENT LIFE the whole unflushed period with no count limit', async () => {
    const reads: { sinceAbsTicks?: number | null; upToAbsTicks: number | null }[] = []
    const h = harness({ recentLife: async (_scope, options) => { reads.push(options); return [] } })
    await decideEvent(event({
      sim_context: { world: { day: 2, sim_time: '00:00', abs_ticks: 3 * DAY } },
    }), h.deps)
    expect(reads[0]).toEqual({
      upToAbsTicks: 3 * DAY,
      sinceAbsTicks: 0,
      afterDecisionId: 0,
    })
    expect(reads[0]).not.toHaveProperty('limit')
  })

  it('writes no stage summary for a stage lived one day or less', async () => {
    const writes: unknown[] = []
    let stagePrompts = 0
    const h = harness({
      commitStageWork: async (_reservation, summary) => {
        if (summary !== null) writes.push({ kind: 'stage', ...summary })
        return true
      },
      generate: async (options) => {
        if ((options.messages[0]?.content ?? '').includes('part of your life is over')) stagePrompts += 1
        return reply({ text: 'I let this moment pass.' })
      },
    }, simConfig({
      memoryStage: 2,
      stageStartTicks: 0,
      memoryWindowStartTicks: DAY,
      soulReflectionAtTicks: DAY,
    }))

    await decideEvent(ageUpEvent(DAY), h.deps)

    expect(stagePrompts).toBe(0)
    expect(writes).toEqual([])
  })

  it('writes only a stage summary when the stage exceeds one day but not a flush interval', async () => {
    const writes: { kind?: string }[] = []
    const now = 2 * DAY
    const h = harness({
      recentLife: async () => [{
        ts: 1,
        actionLabel: 'Played chess',
        description: null,
        reason: null,
        action: null,
        causedBy: null,
        status: 'acted',
        simDay: 1,
        simHour: 1,
      }],
      commitStageWork: async (_reservation, summary) => {
        if (summary !== null) writes.push({ kind: 'stage', ...summary })
        return true
      },
      generate: async (options) => (options.messages[0]?.content ?? '')
        .includes('part of your life is over')
        ? reply({ text: 'I learned to enjoy quiet competitions.' })
        : reply(),
    }, simConfig({
      memoryStage: 2,
      stageStartTicks: 0,
      memoryWindowStartTicks: now,
      soulReflectionAtTicks: now,
    }))

    await decideEvent(ageUpEvent(now), h.deps)

    expect(writes).toMatchObject([{ kind: 'stage' }])
  })

  it('spawns the owed period as a memory job the stage waits on, and stops if it fails', async () => {
    const writes: { kind?: string; period?: number | null }[] = []
    const released: string[] = []
    let stagePrompts = 0
    const now = 8 * DAY
    const h = harness({
      releaseScheduledWork: async (reservation) => { released.push(reservation.lane) },
      commitMemoryWork: async (reservation, memory) => {
        writes.push({ kind: 'period', period: reservation.period, ...memory })
        return true
      },
      commitStageWork: async (_reservation, summary) => {
        if (summary !== null) writes.push({ kind: 'stage', ...summary })
        return true
      },
      generate: async (options) => {
        const prompt = options.messages[0]?.content ?? ''
        if (prompt.includes('part of your life is over')) stagePrompts += 1
        // The period the stage still owes comes back blank, so it never commits — and the stage
        // transition it is a dependency of must not proceed on a window that was never closed.
        return prompt.includes('days of your life') ? reply({ text: '   ' }) : reply()
      },
    }, simConfig({
      memoryStage: 2,
      stageStartTicks: 0,
      memoryWindowStartTicks: 0,
      soulReflectionAtTicks: now,
      budgetUsd: '1.0000',
    }))

    await decideEvent(ageUpEvent(now), h.deps)

    expect(writes).toEqual([])
    expect(stagePrompts).toBe(0)
    expect(released).toEqual(expect.arrayContaining(['memory', 'stage']))
    expect(h.log).not.toContain('advanceStageAfterMemory')
  })

  it('advances the stage past the period it spawned, once that dependency commits', async () => {
    const writes: { kind?: string; period?: number | null }[] = []
    const now = 8 * DAY
    const h = harness({
      commitMemoryWork: async (reservation, memory) => {
        writes.push({ kind: 'period', period: reservation.period, ...memory })
        return true
      },
      commitStageWork: async (_reservation, summary) => {
        if (summary !== null) writes.push({ kind: 'stage', ...summary })
        return true
      },
      generate: async (options) => {
        const prompt = options.messages[0]?.content ?? ''
        if (prompt.includes('days of your life')) return reply({ text: 'I made a close friend.' })
        if (prompt.includes('part of your life is over')) {
          return reply({ text: 'Friendship became important to me.' })
        }
        return reply()
      },
    }, simConfig({
      memoryStage: 2,
      stageStartTicks: 0,
      memoryWindowStartTicks: 0,
      soulReflectionAtTicks: now,
    }))

    await decideEvent(ageUpEvent(now), h.deps)

    expect(h.log).toContain('advanceStageAfterMemory')
    expect(writes).toMatchObject([{ kind: 'period', period: 1 }, { kind: 'stage' }])
  })

  it('offers aspiration only during teen reflection and never latches before game success', async () => {
    const now = 8 * DAY
    const generate: DecidePorts['generate'] = async (options) =>
      options.tools === undefined ? reply() : aspirationReply()
    const blocked = harness({ commitStageWork: async () => false, generate }, simConfig({
      memoryStage: 2, stageStartTicks: now,
      memoryWindowStartTicks: now, soulReflectionAtTicks: 0,
    }))
    expect(wire(await decideEvent(teenEvent(now), blocked.deps)).tool_calls
      .some((call) => call.name === 'set_aspiration')).toBe(false)
    expect(blocked.log).toContain('commitStageWork')

    const h = harness({ generate }, teenConfig(now))
    const result = await decideEvent(teenEvent(now), h.deps)
    expect(wire(result).tool_calls.some((call) => call.name === 'set_aspiration')).toBe(true)
    expect(wire(result).tool_calls.some((call) => call.name === 'act')).toBe(false)
    expect(h.parked()?.pendingToolCalls[0]).toMatchObject({
      name: 'set_aspiration',
      jobId: SOUL_JOB_ID,
    })
    // The aspiration write is the pending turn, so its lease remains held until the result arrives.
    expect(h.log).not.toContain('releaseLease')
    // The one reflection that produces a visible dispatch is the one that earns a row of its own.
    expect(decisions(h).some((entry) => entry.outcome === 'reflect')).toBe(true)
  })

  it('keeps a scheduled aspiration dispatch when the ordinary drive layer has no action', async () => {
    const now = 8 * DAY
    const h = harness({
      generate: async (options) => {
        if (options.tools !== undefined) {
          return aspirationReply()
        }
        throw new Error('ordinary provider call failed')
      },
    }, teenConfig(now))

    const result = await decideEvent(
      teenEvent(now, { available_actions: availableActions([]) }),
      h.deps,
    )

    expect(wire(result).tool_calls).toMatchObject([{
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'set_aspiration',
    }])
  })

  it('uses the staged reflected soul in the ordinary prompt and pending transaction', async () => {
    const now = 8 * DAY
    let parkedSoul: SoulWorkCommit | undefined
    const h = harness({
      parkTurn: async (_state, _turn, _ingress, soulWork) => {
        parkedSoul = soulWork
        return true
      },
      generate: async (options) => Array.isArray(options.tools)
        && options.tools[0]?.name === 'set_aspiration'
        ? aspirationReply(
          'provider-reflection', 'I discover that making beautiful things matters to me.',
        )
        : reply({ text: 'I let this moment pass.', toolCalls: [] }),
    }, teenConfig(now))

    await decideEvent(teenEvent(now), h.deps)

    expect(parkedSoul?.soul.body).toBe('I discover that making beautiful things matters to me.')
    expect(parkedSoul?.reservation.lane).toBe('soul')
    // A reflected aspiration must not become committed schedule state before its game dispatch
    // is durable, so the commit rides inside the parked turn's own transaction.
    expect(h.log).not.toContain('commitSoulWork')
  })

  it.each([false, true])(
    'preserves a staged aspiration when later stage work fails (cleanup fails: %s)',
    async (cleanupFails) => {
      const now = 8 * DAY
      const stage = scheduleReservation({
        jobId: STAGE_JOB_ID,
        claimToken: '01900000-0000-7000-8000-000000000301',
        lane: 'stage',
        phase: 'stage_summary',
        period: null,
        fromStage: 2,
        toStage: 3,
        stageStartedTicks: 0,
        transitionTicks: now,
      })
      const soul = scheduleReservation({
        jobId: SOUL_JOB_ID,
        claimToken: '01900000-0000-7000-8000-000000000201',
        lane: 'soul',
        dependsOnJobId: stage.jobId,
      })
      const released: string[] = []
      let parkedSoul: SoulWorkCommit | undefined
      let parkedState: NewAgentState | undefined
      const h = harness({
        reserveScheduledWork: async () => ({ memory: null, stage, soul }),
        releaseScheduledWork: async (reservation) => {
          released.push(reservation.jobId)
          if (cleanupFails && reservation.lane === 'stage') {
            throw new Error('stage cleanup failed')
          }
        },
        commitStageWork: async () => { throw new Error('stage commit failed') },
        parkTurn: async (state, _turn, _ingress, soulWork) => {
          parkedState = state
          parkedSoul = soulWork
          return true
        },
        generate: async (options) => Array.isArray(options.tools)
          && options.tools[0]?.name === 'set_aspiration'
          ? aspirationReply()
          : reply({ text: 'I keep making things.', toolCalls: [] }),
      }, simConfig({
        memoryStage: 2,
        stageStartTicks: 0,
        memoryWindowStartTicks: now,
        soulReflectionAtTicks: 0,
      }))

      const result = await decideEvent(teenEvent(now), h.deps)

      expect(result.status).toBe(200)
      expect(wire(result).tool_calls).toMatchObject([{ name: 'set_aspiration' }])
      expect(parkedState?.pendingToolCalls).toMatchObject([{ name: 'set_aspiration' }])
      expect(parkedSoul).toMatchObject({
        reservation: { jobId: soul.jobId },
        soul: { body: 'I want to make things.' },
      })
      expect(released).toContain(stage.jobId)
      expect(released).not.toContain(soul.jobId)
    },
  )

  it('replaces colliding provider ids with distinct server UUIDs across soul and ordinary lanes', async () => {
    const now = 8 * DAY
    const h = harness({
      generate: async (options) => Array.isArray(options.tools)
        && options.tools[0]?.name === 'set_aspiration'
        ? aspirationReply('call_0')
        : reply({
          text: 'I eat because I am hungry.',
          toolCalls: [{
            id: 'call_0',
            ...actCall(options, EAT.label, 'I eat because I am hungry.'),
          }],
        }),
    }, teenConfig(now))

    const result = await decideEvent(teenEvent(now), h.deps)

    const calls = wire(result).tool_calls
    expect(calls.map((call) => call.name)).toEqual(['set_aspiration', 'act'])
    expect(calls.map((call) => call.id)).toHaveLength(2)
    expect(new Set(calls.map((call) => call.id)).size).toBe(2)
    expect(calls.every((call) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(call.id))).toBe(true)
    expect(calls.some((call) => call.id === 'call_0')).toBe(false)
    expect(h.parked()?.pendingToolCalls.map((call) => call.id).sort())
      .toEqual(calls.map((call) => call.id).sort())
  })

  it('records no scheduled game write when parking and cleanup both fail', async () => {
    const dispatchedAt: number[] = []
    const now = 8 * DAY
    const h = harness({
      parkTurn: async (state) => {
        dispatchedAt.push(state.dispatchedAtMs)
        return false
      },
      releaseScheduledWork: async () => { throw new Error('scheduled cleanup failed') },
      generate: async (options) => options.tools === undefined
        ? reply()
        : aspirationReply(),
    }, teenConfig(now))

    const result = await decideEvent(teenEvent(now), h.deps)

    expect(result.body).toMatchObject({
      error: { code: 'INGRESS_FINALIZATION_FAILED', retryable: true },
    })
    // The whole turn rolled back, so no reflect entry became visible.
    expect(h.decisions()).toEqual([])
    // Retried once against the exact staged state, so no second dispatch UUID is minted and no
    // second reflection generation is paid for.
    expect(h.log.filter((name) => name === 'parkTurn')).toHaveLength(2)
    expect(new Set(dispatchedAt).size).toBe(1)
    expect(h.log).toContain('releaseScheduledWork')
    expect(h.log).not.toContain('commitSoulWork')
  })
})

describe('the record one turn writes', () => {
  it('carries the complete replay input: the event, its action space, and the Sim\'s own state', async () => {
    const h = harness()
    await decideEvent(event(), h.deps)

    const recorded = h.committed()[0]?.event
    expect(recorded).toMatchObject({
      type: 'queue_idle',
      urgent: false,
      onLot: true,
      absTicks: 42,
      simDay: 3,
      simHour: 9,
    })
    // The single most important replay input: without the verbatim action space, a recorded
    // decision cannot be re-posed to another model — the set of things the Sim COULD do is gone.
    expect(recorded?.actionMenu).toMatchObject({
      dynamic: { entries: [{ id: EAT.id }, { id: NAP.id }] },
    })
    expect(recorded?.simContext).toMatchObject({ sim_id: '1' })
    expect(recorded?.characterSheet).toEqual(expect.any(String))
  })

  it('attributes every physical attempt this turn paid for to the decision it produced', async () => {
    const h = harness({
      generate: async (options) => {
        options.onAttempt?.('11')
        return reply()
      },
    })
    await decideEvent(event(), h.deps)

    expect(h.committed()[0]?.attemptIds).toEqual(['11'])
  })
})

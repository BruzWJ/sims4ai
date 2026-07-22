import { describe, expect, it } from 'vitest'

import type { NewAgentState } from '../agent'
import type { SimConfig } from '../control'
import type {
  DecisionRecord as OperationalDecisionRecord,
  IngressClaim,
  IngressSettlement,
  ScheduleReservation,
  SoulWorkCommit,
} from '../../../../packages/db/ledger'
import {
  credentialKeyFor,
  decideEvent,
  deriveDedupeKey,
  gameEventSchema,
  projectStateChange,
  resolveConfig,
  type DecideDeps,
  type DecidePorts,
  type EventResponseBody,
} from '../decide'
import { LlmCapacityExhaustedError, type CallMeta, type GenerateResult } from '../llm'
import type { DecisionRecord, LlmCallRecord, ResearchRecord } from '../recording/models'
import type { RecordSink } from '../recording/sink'
import { QueueRecorder, type Recorder } from '../recording/writer'
import { createRequestDeadline } from '../request-deadline'
import { GAME_EVENT } from './game-event.fixture'

class FakeRecorder implements Recorder {
  readonly enabled = true
  readonly records: ResearchRecord[] = []
  emit(record: ResearchRecord): void { this.records.push(record) }
  stats() {
    return {
      queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
      running: false, startError: null,
    }
  }
  async start(): Promise<void> {}
  async close(): Promise<void> {}
}

const META: CallMeta = {
  provider: 'openrouter',
  model: 'served/model',
  generationId: 'generation-1',
  finishReason: 'stop',
  latencyMs: 10,
  attempt: 1,
  usage: {
    promptTokens: 20,
    completionTokens: 5,
    totalTokens: 25,
    reasoningTokens: 0,
    cachedPromptTokens: 0,
  },
  costUsd: '0.00002',
  reasoningText: null,
  rawUsage: { cost: '0.00002' },
}

const reply = (over: Partial<GenerateResult> = {}): GenerateResult => ({
  text: 'I let this moment pass.',
  toolCalls: [],
  rawResponse: { id: 'raw-1' },
  meta: META,
  ...over,
})

const simConfig = (over: Partial<SimConfig> = {}): SimConfig => ({
  userId: 'user-1',
  playerId: 'player-00000000000000000000000000000001',
  simId: '1',
  simName: 'Bella',
  householdId: 'house-1',
  householdName: 'Goth',
  status: 'enabled',
  provider: 'openrouter',
  model: 'requested/model',
  maxLlmCallsPerHour: null,
  minResponseIntervalS: null,
  memoryFlushIntervalDays: 7,
  soulReflectionIntervalDays: 7,
  budgetUsd: null,
  soul: null,
  memoryFlushPeriod: 0,
  soulReflectionPeriod: 0,
  memoryWindowStartTicks: 0,
  memoryCursorId: 0,
  soulReflectionAtTicks: 0,
  memoryStage: 3,
  stageStartTicks: 0,
  aspirationSet: false,
  params: {},
  ...over,
})

const EAT = {
  id: 'eat', label: 'Eat Leftovers', target: 'Fridge',
  category: 'object', commodities: ['hunger'], social: false,
}
const NAP = {
  id: 'nap', label: 'Nap', target: 'Bed',
  category: 'object', commodities: ['energy'], social: false,
}
const DRINK_PLASMA = {
  id: 'drink-plasma', label: 'Drink Plasma', target: 'Plasma Pack',
  category: 'object', commodities: ['vampire_power'], social: false,
}

const baseSimContext: Record<string, unknown> = {
  sim_name: 'Bella',
  age: 'Age.TEEN',
  mood: { name: 'Fine', intensity: 0 },
  needs: { hunger: 60, energy: 60 },
  traits: [],
  skills: {},
  relationships: [],
  career: null,
  location: { current: 'area 1' },
  on_lot: true,
  is_idle: true,
  world: { day: 3, sim_time: '09:00', abs_ticks: 42, game_speed: 1 },
}

const event = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  const contextOverride = typeof over['sim_context'] === 'object'
      && over['sim_context'] !== null && !Array.isArray(over['sim_context'])
    ? over['sim_context'] as Record<string, unknown>
    : {}
  const worldOverride = typeof contextOverride['world'] === 'object'
      && contextOverride['world'] !== null && !Array.isArray(contextOverride['world'])
    ? contextOverride['world'] as Record<string, unknown>
    : {}
  return {
    event_id: '00000000-0000-4000-8000-000000000401',
    type: 'queue_idle',
    scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
    ts: 1_700_000_000,
    game_time: { sim_day: 3, sim_hour: 9, abs_ticks: 42 },
    on_lot: true,
    game_speed: 1,
    payload: {},
    available_actions: [EAT, NAP],
    available_actions_health: { status: 'ready', reasons: [] },
    mod_health: {
      zone_generation: 1,
      active: true,
      healthy: true,
      components: {
        world_hook: { installed: true, healthy: true, errors: [] },
        state_bus: {
          zone_generation: 1,
          installed: true,
          healthy: true,
          required_members: ['BuffBeganEvent'],
          registered_members: ['BuffBeganEvent'],
          missing_members: [],
          counters: { handled: 0, emitted: 0, filtered: 0 },
          errors: [],
        },
        heartbeat: { installed: true, healthy: true, errors: [] },
      },
      player_identity: {
        healthy: true, source: 'account_id', path: 'client.account.id', error: null,
      },
      errors: [],
    },
    ...over,
    sim_context: {
      ...baseSimContext,
      ...contextOverride,
      world: { ...(baseSimContext['world'] as Record<string, unknown>), ...worldOverride },
    },
  }
}

const scheduleReservation = (
  over: Partial<ScheduleReservation> = {},
): ScheduleReservation => ({
  workId: '01900000-0000-7000-8000-000000000100',
  claimToken: '01900000-0000-7000-8000-000000000101',
  lane: 'memory',
  kind: 'memory_period',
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
  finalPeriodStartTicks: null,
  finalPeriodEndTicks: null,
  finalPeriodStartDecisionId: 0,
  finalPeriodEndDecisionId: 10,
  dependsOnWorkId: null,
  attemptCount: 1,
  ...over,
})

interface Harness {
  deps: DecideDeps
  ports: DecidePorts
  log: string[]
  recorder: FakeRecorder
  parked: () => NewAgentState | null
  operational: () => OperationalDecisionRecord[]
}

function harness(
  overrides: Partial<DecidePorts> = {},
  config: SimConfig = simConfig(),
): Harness {
  const log: string[] = []
  const recorder = new FakeRecorder()
  const operational: OperationalDecisionRecord[] = []
  let parkedState: NewAgentState | null = null
  const base: DecidePorts = {
    verifyOwnership: async () => ({ ok: true }),
    getSim: async () => config,
    providerCredential: async () => 'secret',
    prepareSchedules: async () => ({
      memoryPeriod: config.memoryFlushPeriod ?? 0,
      memoryWindowStartTicks: config.memoryWindowStartTicks ?? 0,
      memoryCursorId: config.memoryCursorId,
      soulPeriod: config.soulReflectionPeriod ?? 0,
      soulReflectionAtTicks: config.soulReflectionAtTicks ?? 0,
    }),
    reserveScheduledWork: async (_scope, nowTicks, options) => {
      const stageDue = options.observedStage !== null && config.memoryStage !== null
        && options.observedStage > config.memoryStage
      const needsFinal = stageDue && config.stageStartTicks !== null
        && nowTicks - config.stageStartTicks >= options.memoryIntervalTicks
      const stage = stageDue
        ? scheduleReservation({
          lane: 'stage',
          kind: 'stage_transition',
          phase: needsFinal ? 'final_period' : 'stage_summary',
          windowStartTicks: config.stageStartTicks ?? nowTicks,
          windowEndTicks: nowTicks,
          inputStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          fromStage: config.memoryStage,
          toStage: options.observedStage,
          stageStartedTicks: config.stageStartTicks,
          transitionTicks: nowTicks,
          finalPeriodStartTicks: needsFinal ? config.memoryWindowStartTicks ?? nowTicks : null,
          finalPeriodEndTicks: needsFinal ? nowTicks : null,
          period: needsFinal ? (config.memoryFlushPeriod ?? 0) + 1 : null,
        })
        : null
      const memory = stage === null
        && (config.memoryWindowStartTicks ?? nowTicks) + options.memoryIntervalTicks <= nowTicks
        ? scheduleReservation({
          windowStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          windowEndTicks: nowTicks,
          inputStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          period: (config.memoryFlushPeriod ?? 0) + 1,
        })
        : null
      const soulDue = (config.soulReflectionAtTicks ?? nowTicks) + options.soulIntervalTicks <= nowTicks
        || stage?.toStage === options.aspirationStage
      const soul = soulDue
        ? scheduleReservation({
          workId: '01900000-0000-7000-8000-000000000200',
          claimToken: '01900000-0000-7000-8000-000000000201',
          lane: 'soul',
          kind: 'soul_reflection',
          windowStartTicks: config.soulReflectionAtTicks ?? nowTicks,
          windowEndTicks: nowTicks,
          inputStartTicks: config.memoryWindowStartTicks ?? nowTicks,
          period: (config.soulReflectionPeriod ?? 0) + 1,
        })
        : null
      return { memory, soul, stage }
    },
    releaseScheduledWork: async () => {},
    commitMemoryWork: async () => true,
    commitSoulWork: async () => true,
    commitStageFinalPeriod: async (_scope, reservation) => ({
      ...reservation,
      phase: 'stage_summary',
    }),
    advanceStageAfterMemory: async (_scope, reservation) => ({
      ...reservation,
      phase: 'stage_summary',
    }),
    commitStageWork: async () => true,
    loadMemories: async () => [],
    recordModHealth: async () => {},
    claim: async () => 'ok',
    acquireLease: async () => true,
    releaseLease: async () => {},
    renewLease: async () => true,
    parkTurn: async (state, decisions = []) => {
      parkedState = state
      operational.push(...decisions)
      return true
    },
    recentActionIds: async () => [],
    consecutiveSameAction: async () => 0,
    noteDecision: async (_scope, record) => { operational.push(record) },
    tryBeginLlmAttempt: async () => '1',
    finishLlmAttempt: async () => {},
    secondsSinceLastDecision: async () => null,
    recentLife: async () => [],
    spendSince: async () => '0',
    generate: async (_provider, options) => {
      const attemptId = await options.beginAttempt({
        provider: 'openrouter', model: 'model-a', providerConfigDigest: 'p'.repeat(64),
        runConfigDigest: options.runConfigDigest, retryOrdinal: 1,
      })
      if (attemptId === null) throw new LlmCapacityExhaustedError(0)
      await options.finishAttempt(attemptId, 'ok', null)
      return reply()
    },
  }
  const merged = { ...base, ...overrides }
  const ports = Object.fromEntries(Object.entries(merged).map(([name, fn]) => [
    name,
    (...args: unknown[]) => {
      log.push(name)
      return (fn as (...values: unknown[]) => unknown)(...args)
    },
  ])) as unknown as DecidePorts
  return {
    ports,
    recorder,
    log,
    parked: () => parkedState,
    operational: () => operational,
    deps: {
      ports,
      recorder,
      tenant: { userId: 'user-1' },
      deadline: createRequestDeadline(60_000),
    },
  }
}

const wire = (result: Awaited<ReturnType<typeof decideEvent>>): EventResponseBody =>
  result.body as EventResponseBody
const firstAct = (result: Awaited<ReturnType<typeof decideEvent>>) => {
  const call = wire(result).tool_calls[0]
  if (call?.name !== 'act') throw new Error('expected act dispatch')
  return call
}
const decisions = (h: Harness): DecisionRecord[] => h.recorder.records.filter(
  (record): record is DecisionRecord => record.kind === 'decision',
)
const decision = (h: Harness, requestId = '00000000-0000-4000-8000-000000000401'): DecisionRecord | undefined =>
  decisions(h).find((record) => record.requestId === requestId)

describe('pure decision helpers', () => {
  it('accepts only the exact current event envelope', () => {
    expect(gameEventSchema.parse(GAME_EVENT)).toMatchObject({
      event_id: '00000000-0000-4000-8000-000000000401',
      available_actions_health: { status: 'ready', reasons: [] },
      mod_health: { healthy: true, player_identity: { healthy: true } },
    })
    expect(gameEventSchema.safeParse({ ...GAME_EVENT, ts: null }).success).toBe(false)
    const withoutHealth: Record<string, unknown> = { ...GAME_EVENT }
    delete withoutHealth['mod_health']
    expect(gameEventSchema.safeParse(withoutHealth).success).toBe(false)
    expect(gameEventSchema.safeParse({ ...GAME_EVENT, unexpected: true }).success).toBe(false)
  })

  it('accepts the exact current clock and rejects noncanonical values', () => {
    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: 0, sim_hour: 0, abs_ticks: 0 },
      sim_context: {
        world: { day: 0, sim_time: '00:00', abs_ticks: 0, game_speed: 1 },
      },
    })).success).toBe(true)
    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: 6, sim_hour: 23, abs_ticks: Number.MAX_SAFE_INTEGER },
      sim_context: {
        world: {
          day: 6, sim_time: '23:59', abs_ticks: Number.MAX_SAFE_INTEGER, game_speed: 1,
          pack_clock_detail: 'preserved',
        },
      },
    })).success).toBe(true)
    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: null, sim_hour: null, abs_ticks: null },
      sim_context: {
        world: { day: null, sim_time: null, abs_ticks: null, game_speed: 1 },
      },
    })).success).toBe(true)

    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: '6', sim_hour: 9, abs_ticks: 900 },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: 7, sim_hour: 9, abs_ticks: 900 },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: -1, sim_hour: 9, abs_ticks: 900 },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: 6, sim_hour: 24, abs_ticks: 900 },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: 6, sim_hour: -1, abs_ticks: 900 },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: 6, sim_hour: 9, abs_ticks: 0.5 },
    })).success).toBe(false)
    expect(gameEventSchema.safeParse(event({
      game_time: { sim_day: 6, sim_hour: 9, abs_ticks: Number.MAX_SAFE_INTEGER + 1 },
    })).success).toBe(false)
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
    expect(gameEventSchema.safeParse(event({ game_speed: Number.POSITIVE_INFINITY })).success)
      .toBe(false)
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
  it('verifies player ownership before reading or recording the Sim', async () => {
    const h = harness()
    await decideEvent(event(), h.deps)
    expect(h.log.indexOf('verifyOwnership')).toBeLessThan(h.log.indexOf('getSim'))
    expect(h.log.indexOf('getSim')).toBeLessThan(h.log.indexOf('claim'))
  })

  it('returns 403 with no record for a foreign player', async () => {
    const h = harness({
      verifyOwnership: async () => ({ ok: false, reason: 'owned_by_another_tenant' }),
    })
    const result = await decideEvent(event(), h.deps)
    expect(result.status).toBe(403)
    expect(h.recorder.records).toEqual([])
    expect(h.log).not.toContain('getSim')
  })

  it('returns an unrecorded HTTP-200 error envelope when ownership lookup crashes', async () => {
    const h = harness({
      verifyOwnership: async () => { throw new Error('ownership database unavailable') },
    })
    const result = await decideEvent(event(), h.deps)
    expect(result.status).toBe(200)
    expect(result.body).toEqual({
      error: {
        code: 'OWNERSHIP_UNAVAILABLE',
        message: 'Error: ownership database unavailable',
        retryable: true,
      },
    })
    expect(h.recorder.records).toEqual([])
    expect(h.log).not.toContain('getSim')
  })

  it('records a nullable-run error after ownership when Sim lookup crashes', async () => {
    const h = harness({
      getSim: async () => { throw new Error('Sim lookup failed') },
    })
    const result = await decideEvent(event(), h.deps)
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ error: { code: 'DECISION_ERROR' } })
    expect(decision(h)?.outcome).toBe('error')
    expect(h.recorder.records.every((record) => record.runIdentity === undefined)).toBe(true)
    expect(h.operational()).toContainEqual(expect.objectContaining({ source: 'ingress_error' }))
  })

  it('records the immutable run identity when pacing lookup crashes', async () => {
    const h = harness({
      secondsSinceLastDecision: async () => { throw new Error('tempo lookup failed') },
    }, simConfig({ minResponseIntervalS: 30 }))
    const result = await decideEvent(event({ type: 'mood_changed' }), h.deps)
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ error: { code: 'DECISION_ERROR' } })
    expect(decision(h)?.outcome).toBe('error')
    expect(h.recorder.records.every((record) =>
      record.runIdentity?.model === 'requested/model'
      && record.runIdentity.configDigest !== '',
    )).toBe(true)
  })

  it('leaves unknown and non-enabled roster Sims completely inert', async () => {
    for (const config of [null, simConfig({ status: 'paused' }), simConfig({ status: 'unconfigured' })]) {
      const h = harness({ getSim: async () => config })
      const result = await decideEvent(event(), h.deps)
      expect(result.status).toBe(200)
      expect(wire(result).decision).toBe('noop')
      expect(h.recorder.records).toEqual([])
      expect(h.log).not.toContain('claim')
      expect(h.log).not.toContain('generate')
      expect(h.log).not.toContain('recordModHealth')
      expect(h.log).not.toContain('noteDecision')
    }
  })

  it('drops a mid-action heartbeat without recording it', async () => {
    const h = harness()
    const result = await decideEvent(event({
      type: 'heartbeat',
      sim_context: { age: 'Age.TEEN', is_idle: false, needs: { hunger: 50 } },
    }), h.deps)
    expect(wire(result).decision).toBe('noop')
    expect(h.recorder.records).toEqual([])
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('recordModHealth')
    expect(h.log).not.toContain('claim')
    expect(h.log).not.toContain('noteDecision')
  })

  it('paces routine events but lets explicit urgency and queue-idle bypass tempo', async () => {
    const config = simConfig({ minResponseIntervalS: 30 })
    const routine = harness({ secondsSinceLastDecision: async () => 1 }, config)
    await decideEvent(event({ type: 'mood_changed' }), routine.deps)
    expect(routine.log).not.toContain('generate')
    expect(routine.recorder.records).toEqual([])
    expect(routine.log).not.toContain('recordModHealth')
    expect(routine.log).not.toContain('claim')
    expect(routine.log).not.toContain('noteDecision')

    for (const raw of [
      event({ type: 'mood_changed', payload: { urgent: true } }),
      event(),
    ]) {
      const urgent = harness({ secondsSinceLastDecision: async () => 1 }, config)
      await decideEvent(raw, urgent.deps)
      expect(urgent.log).toContain('generate')
    }
  })
})

describe('recorded gates', () => {
  it('does not await a stalled research writer on the decision path', async () => {
    let unblock = () => {}
    const blocked = new Promise<void>((resolve) => { unblock = resolve })
    const sink: RecordSink = {
      connect: async () => {},
      write: async () => blocked,
      close: async () => {},
    }
    const recorder = new QueueRecorder(sink, { batchSize: 1, flushIntervalMs: 1 })
    await recorder.start()
    const h = harness()
    h.deps.recorder = recorder
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        decideEvent(event(), h.deps),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('decision waited for research writer')), 1000)
        }),
      ])
      expect(result.status).toBe(200)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      unblock()
      await recorder.close(2000)
    }
  })

  it.each([
    [{ on_lot: false }, 'off_lot'],
    [{ game_speed: 3 }, 'fast_forward'],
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
    await decideEvent(event({
      event_id: '00000000-0000-4000-8000-000000000411',
      dedupe_key: 'queue_idle:dispatch-1',
      payload: { caused_by: 'dispatch-1' },
    }), h.deps)
    await decideEvent(event({
      event_id: '00000000-0000-4000-8000-000000000412',
      dedupe_key: 'queue_idle:dispatch-2',
      payload: { caused_by: 'dispatch-2' },
    }), h.deps)
    await decideEvent(event({
      event_id: '00000000-0000-4000-8000-000000000413',
      dedupe_key: 'queue_idle:dispatch-1',
      payload: { caused_by: 'dispatch-1' },
    }), h.deps)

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
    const records: OperationalDecisionRecord[] = []
    const h = harness({
      noteDecision: async (_scope, record) => { records.push(record) },
      generate: async () => { throw new Error('provider unavailable') },
    })
    await decideEvent(event({
      event_id: '00000000-0000-4000-8000-000000000414',
      type: 'aop:serve_food',
      payload: {
        autonomous: true,
        actor: { sim_id: '1', name: 'Bella Goth' },
        what: 'Serve dinner',
      },
    }), h.deps)

    expect(records.find((record) => record.source === 'witnessed_autonomy')).toMatchObject({
      eventId: '00000000-0000-4000-8000-000000000414',
      source: 'witnessed_autonomy',
      idempotencyKey: 'witnessed_autonomy:00000000-0000-4000-8000-000000000414',
      actionHash: 'aop:serve_food',
      actionLabel: 'Serve dinner',
      usedLlm: false,
      absTicks: 42,
    })
  })

  it('keeps another Sim\'s autonomous act as event context without adding it to RECENT LIFE', async () => {
    const records: OperationalDecisionRecord[] = []
    const h = harness({
      noteDecision: async (_scope, record) => { records.push(record) },
    })
    await decideEvent(event({
      type: 'aop:serve_food',
      payload: {
        autonomous: true,
        actor: { sim_id: '2', name: 'Mortimer Goth' },
        what: 'Serve dinner',
      },
    }), h.deps)
    expect(records.some((record) => record.source === 'witnessed_autonomy')).toBe(false)
  })

  it('keeps busy and paced autonomy outside the journal, then journals admitted events once', async () => {
    const autonomy = {
      autonomous: true,
      actor: { sim_id: '1', name: 'Bella Goth' },
      what: 'Serve dinner',
    }
    const cases: Array<{
      raw: Record<string, unknown>
      paced?: boolean
      expected: number
    }> = [
      {
        raw: event({ type: 'heartbeat', payload: autonomy, sim_context: { is_idle: false } }),
        expected: 0,
      },
      { raw: event({ type: 'mood_changed', payload: autonomy }), paced: true, expected: 0 },
      { raw: event({ type: 'aop:serve_food', payload: autonomy, on_lot: false }), expected: 1 },
      { raw: event({ type: 'aop:serve_food', payload: autonomy, game_speed: 3 }), expected: 1 },
      { raw: event({ type: 'aop:serve_food', payload: autonomy }), expected: 1 },
    ]
    for (const testCase of cases) {
      const records: OperationalDecisionRecord[] = []
      const h = harness({
        noteDecision: async (_scope, record) => { records.push(record) },
        secondsSinceLastDecision: async () => 1,
      }, simConfig({ minResponseIntervalS: testCase.paced ? 30 : null }))
      await decideEvent(testCase.raw, h.deps)
      expect(records.filter((record) => record.source === 'witnessed_autonomy'))
        .toHaveLength(testCase.expected)
      if (testCase.paced) {
        expect(h.log).not.toContain('noteDecision')
      }
    }
  })

  it('surfaces an unavailable exact-action menu instead of treating it as a healthy empty menu', async () => {
    const h = harness()
    const result = await decideEvent(event({
      available_actions: [],
      available_actions_health: {
        status: 'unavailable',
        reasons: ['potential_interactions unavailable'],
      },
    }), h.deps)
    expect(wire(result).decision).toBe('noop')
    expect(decision(h)).toMatchObject({
      outcome: 'noop',
      error: 'action menu unavailable: potential_interactions unavailable',
    })
    expect(h.log).toContain('generate')
  })

  it('rejects a zero Sim identity before touching tenancy', async () => {
    const h = harness()
    const result = await decideEvent(
      event({ scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '0' } }), h.deps,
    )
    expect(result).toMatchObject({ status: 400, body: { error: { code: 'INVALID_EVENT' } } })
    expect(decisions(h)).toEqual([])
    expect(h.log).not.toContain('verifyOwnership')
  })
})

describe('lease-loss settlement', () => {
  const expectTerminalSettlement = (
    h: Harness,
    result: Awaited<ReturnType<typeof decideEvent>>,
    source: 'no_lease',
  ) => {
    expect(wire(result).tool_calls).toEqual([])
    expect(decisions(h).filter((record) => record.outcome === 'no_lease')).toHaveLength(1)
    expect(h.operational()).toEqual([
      expect.objectContaining({
        eventId: '00000000-0000-4000-8000-000000000401',
        idempotencyKey: 'turn:00000000-0000-4000-8000-000000000401',
        source,
      }),
    ])
  }

  it('settles an unavailable initial lease before any generation', async () => {
    const h = harness({ acquireLease: async () => false })
    const result = await decideEvent(event(), h.deps)

    expectTerminalSettlement(h, result, 'no_lease')
    expect(wire(result).decision).toBe('busy')
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('parkTurn')
  })

  it('settles lease loss at the pre-generation renewal', async () => {
    const h = harness({ renewLease: async () => false })
    const result = await decideEvent(event(), h.deps)

    expectTerminalSettlement(h, result, 'no_lease')
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('parkTurn')
  })

  it('distinguishes park-time lease loss from persistence failure', async () => {
    let renewals = 0
    const lost = harness({
      renewLease: async () => { renewals += 1; return renewals === 1 },
      generate: async () => reply({
        text: 'I eat because I am hungry.',
        toolCalls: [{
          id: 'eat-now', name: 'act',
          args: { action_id: 'eat', reason: 'I eat because I am hungry.' },
        }],
      }),
    })
    const lostResult = await decideEvent(event(), lost.deps)
    expectTerminalSettlement(lost, lostResult, 'no_lease')
    expect(lost.log).not.toContain('parkTurn')

    const failed = harness({
      parkTurn: async () => false,
      generate: async () => reply({
        text: 'I eat because I am hungry.',
        toolCalls: [{
          id: 'eat-now', name: 'act',
          args: { action_id: 'eat', reason: 'I eat because I am hungry.' },
        }],
      }),
    })
    const failedResult = await decideEvent(event(), failed.deps)
    expect(failedResult.body).toMatchObject({
      error: { code: 'INGRESS_FINALIZATION_FAILED', retryable: true },
    })
    expect(failed.operational()).toEqual([])
    expect(decisions(failed).filter((record) => record.outcome === 'error')).toHaveLength(1)
    expect(failed.log).toContain('parkTurn')
  })
})

describe('one model-first loop', () => {
  it('does not spend rate capacity when the provider credential is missing', async () => {
    const h = harness({ providerCredential: async () => null })
    const result = await decideEvent(event({ available_actions: [] }), h.deps)

    expect(wire(result).tool_calls).toEqual([])
    expect(h.log).not.toContain('tryBeginLlmAttempt')
    expect(h.log).not.toContain('generate')
    expect(h.log).toContain('releaseLease')
    expect(decision(h)).toMatchObject({
      outcome: 'no_actions',
      error: 'fallback:model_unavailable',
    })
  })

  it('asks the model for an idle heartbeat', async () => {
    const h = harness()
    await decideEvent(event({ type: 'heartbeat' }), h.deps)
    expect(h.log).toContain('generate')
    expect(decision(h)?.outcome).toBe('noop')
  })

  it('keeps a noncritical model noop instead of overwriting it with drive', async () => {
    const h = harness({ generate: async () => reply({ text: 'I want to stay here.' }) })
    const result = await decideEvent(event(), h.deps)
    expect(wire(result).tool_calls).toEqual([])
    expect(decision(h)?.outcome).toBe('noop')
  })

  it('uses drive after a model noop only when a visible motive is critical', async () => {
    const h = harness({ generate: async () => reply({ text: 'I would rather wait.' }) })
    const result = await decideEvent(event({
      sim_context: { age: 'Age.TEEN', is_idle: true, needs: { hunger: 5 } },
    }), h.deps)
    expect(firstAct(result).args.action_id).toBe('eat')
    expect(decision(h)?.outcome).toBe('drive')
    expect(decision(h)?.usedLlm).toBe(true)
  })

  it('matches a critical multiword motive to its canonical action commodity', async () => {
    const h = harness({ tryBeginLlmAttempt: async () => null })
    const result = await decideEvent(event({
      sim_context: {
        age: 'Age.YOUNGADULT', is_idle: true,
        needs: { vampire_power: 5, hunger: 60 },
      },
      available_actions: [EAT, DRINK_PLASMA],
    }), h.deps)
    expect(firstAct(result).args.action_id).toBe('drink-plasma')
    expect(decision(h)?.outcome).toBe('budget')
  })

  it('falls through to drive when the provider errors', async () => {
    const h = harness({ generate: async () => { throw new Error('provider down') } })
    const result = await decideEvent(event({
      sim_context: { age: 'Age.TEEN', is_idle: true, needs: { hunger: 5 } },
    }), h.deps)
    expect(wire(result).tool_calls).toHaveLength(1)
    expect(decision(h)?.outcome).toBe('drive')
    expect(h.recorder.records.some((record) =>
      record.kind === 'llm_call')).toBe(false)
  })

  it('records provider failure as the cause when its fallback menu has no action', async () => {
    const h = harness({ generate: async () => { throw new Error('provider down') } })
    const result = await decideEvent(event(), h.deps)

    expect(wire(result).tool_calls).toEqual([])
    expect(decision(h)).toMatchObject({
      outcome: 'no_actions',
      error: 'fallback:provider_error',
    })
    expect(h.recorder.records.some((record) => record.kind === 'llm_call')).toBe(false)
  })

  it('records budget while still dispatching the survival action', async () => {
    const h = harness({ spendSince: async () => '5.00' }, simConfig({ budgetUsd: '5.00' }))
    const result = await decideEvent(event({
      sim_context: { age: 'Age.TEEN', is_idle: true, needs: { hunger: 5 } },
    }), h.deps)
    expect(h.log).not.toContain('generate')
    expect(firstAct(result).args.action_id).toBe('eat')
    expect(decision(h)?.outcome).toBe('budget')
  })

  it('records cumulative budget as the cause when no survival action is executable', async () => {
    const h = harness({ spendSince: async () => '5.00' }, simConfig({ budgetUsd: '5.00' }))
    const result = await decideEvent(event(), h.deps)

    expect(wire(result).tool_calls).toEqual([])
    expect(h.log).not.toContain('generate')
    expect(decision(h)).toMatchObject({
      outcome: 'no_actions',
      error: 'fallback:budget: cumulative USD budget reached',
    })
  })

  it.each([
    ['not-a-cost', '5.00', 'invalid spent accounting decimal'],
    ['0', '', 'invalid budget accounting decimal'],
  ])(
    'fails closed before generation for malformed accounting values %s / %s',
    async (spent, budget, error) => {
      const h = harness({ spendSince: async () => spent }, simConfig({ budgetUsd: budget }))
      const result = await decideEvent(event(), h.deps)

      expect(wire(result).tool_calls).toEqual([])
      expect(h.log).not.toContain('generate')
      expect(decision(h)).toMatchObject({
        outcome: 'no_actions',
        error: `fallback:budget: ${error}`,
      })
    },
  )

  it.each(['spendSince', 'renewLease'] as const)(
    'keeps a thrown %s admission failure outside provider fallback',
    async (failedPort) => {
      const failure = new Error(`${failedPort} unavailable`)
      const captured: {
        record: OperationalDecisionRecord
        settlement?: IngressSettlement
      }[] = []
      const overrides: Partial<DecidePorts> = {
        noteDecision: async (_scope, record, settlement) => {
          captured.push({
            record,
            ...(settlement === undefined ? {} : { settlement }),
          })
        },
        ...(failedPort === 'spendSince'
          ? { spendSince: async () => { throw failure } }
          : { renewLease: async () => { throw failure } }),
      }
      const h = harness(
        overrides,
        simConfig({ budgetUsd: failedPort === 'spendSince' ? '1.00' : null }),
      )
      const ingress: IngressClaim = {
        kind: 'event',
        userId: 'user-1',
        playerId: 'player-00000000000000000000000000000001',
        simId: '1',
        requestId: '00000000-0000-4000-8000-000000000401',
        requestHash: 'a'.repeat(64),
        token: '01900000-0000-7000-8000-000000000301',
        receivedAt: 1_700_000_000,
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
      expect(h.log).not.toContain('tryBeginLlmAttempt')
      expect(h.log).not.toContain('parkTurn')
      expect(h.recorder.records.some((record) => record.kind === 'llm_call')).toBe(false)
      expect(decisions(h)).toEqual([
        expect.objectContaining({
          outcome: 'error', usedLlm: false, error: `Error: ${failedPort} unavailable`,
        }),
      ])
      expect(captured).toEqual([{
        record: expect.objectContaining({ source: 'ingress_error' }),
        settlement: {
          claim: ingress,
          response: {
            responseText: JSON.stringify(result.body),
            status: 200,
            provider: null,
          },
        },
      }])
      expect(captured[0]?.record).not.toHaveProperty('description')
      expect(captured[0]?.record).not.toHaveProperty('actionLabel')
    },
  )

  it('records every budget/drive no-action response in the operational clock', async () => {
    const notes: OperationalDecisionRecord[] = []
    const h = harness({
      tryBeginLlmAttempt: async () => null,
      noteDecision: async (_scope, record) => { notes.push(record) },
    })
    await decideEvent(event(), h.deps)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ source: 'fallback_no_actions', usedLlm: false })
    expect(notes[0]?.description).toBeUndefined()
    expect(notes[0]?.actionHash).toBeUndefined()
    expect(decision(h)).toMatchObject({
      outcome: 'no_actions',
      error: 'fallback:rate_cap',
    })
  })
})

describe('safe dispatch and durable continuation', () => {
  it('requires a nonblank model reason without misclassifying it as an unoffered action', async () => {
    const notes: OperationalDecisionRecord[] = []
    const h = harness({
      noteDecision: async (_scope, record) => { notes.push(record) },
      generate: async () => reply({
        text: 'I try.',
        toolCalls: [{ id: 'bad-1', name: 'act', args: { action_id: 'eat' } }],
      }),
    })
    const result = await decideEvent(event(), h.deps)
    expect(wire(result).tool_calls).toEqual([])
    expect(wire(result).decision).toBe('error')
    expect(decision(h)).toMatchObject({
      outcome: 'error',
      error: 'act call missing authored reason',
    })
    expect(notes).toMatchObject([{ source: 'malformed_generation', usedLlm: true }])
    expect(h.log).toContain('releaseLease')
    expect(h.parked()).toBeNull()
  })

  it('treats blank noop prose as malformed generation', async () => {
    const h = harness({ generate: async () => reply({ text: '   ', toolCalls: [] }) })
    const result = await decideEvent(event(), h.deps)
    expect(wire(result).tool_calls).toEqual([])
    expect(wire(result).decision).toBe('error')
    expect(decision(h)).toMatchObject({
      outcome: 'error',
      error: 'noop missing authored sentence',
    })
  })

  it('does not replace critical malformed output with a survival action', async () => {
    const h = harness({
      generate: async () => reply({
        text: 'I try.',
        toolCalls: [{ id: 'bad-critical-reason', name: 'act', args: { action_id: 'eat' } }],
      }),
    })
    const result = await decideEvent(event({
      sim_context: { age: 'Age.TEEN', is_idle: true, needs: { hunger: 5 } },
    }), h.deps)
    expect(wire(result).tool_calls).toEqual([])
    expect(wire(result).decision).toBe('error')
    expect(decision(h)).toMatchObject({
      outcome: 'error',
      error: 'act call missing authored reason',
    })
    expect(h.log).toContain('releaseLease')
    expect(h.parked()).toBeNull()
  })

  it('records rejected_action only for an explicit unoffered action id', async () => {
    const notes: OperationalDecisionRecord[] = []
    const h = harness({
      noteDecision: async (_scope, record) => { notes.push(record) },
      generate: async () => reply({
        text: 'I try.',
        toolCalls: [{
          id: 'bad-2', name: 'act',
          args: { action_id: 'teleport', reason: 'I go.' },
        }],
      }),
    })
    const result = await decideEvent(event(), h.deps)
    expect(wire(result).tool_calls).toEqual([])
    expect(wire(result).decision).toBe('noop')
    expect(wire(result).reply).toBe('I go.')
    expect(decision(h)).toMatchObject({
      outcome: 'rejected_action',
      reason: 'I go.',
    })
    expect(notes).toMatchObject([{ description: 'I go.', usedLlm: true }])
    expect(h.log).toContain('releaseLease')
    expect(h.parked()).toBeNull()
  })

  it('does not replace a critical rejected action with a survival action', async () => {
    const h = harness({
      generate: async () => reply({
        text: 'I teleport for food.',
        toolCalls: [{
          id: 'bad-critical', name: 'act',
          args: { action_id: 'teleport', reason: 'I teleport for food.' },
        }],
      }),
    })
    const result = await decideEvent(event({
      sim_context: { age: 'Age.TEEN', is_idle: true, needs: { hunger: 5 } },
    }), h.deps)
    expect(wire(result).tool_calls).toEqual([])
    expect(wire(result).decision).toBe('noop')
    expect(decision(h)?.outcome).toBe('rejected_action')
    expect(h.log).toContain('releaseLease')
    expect(h.parked()).toBeNull()
  })

  it('parks owner, policy, run identity, and dispatch before returning an act', async () => {
    const h = harness({
      generate: async () => reply({
        text: 'I am going to eat.',
        toolCalls: [{
          id: 'tool-1', name: 'act',
          args: { action_id: 'eat', reason: 'I eat because I am hungry.' },
        }],
      }),
    })
    const result = await decideEvent(event(), h.deps)
    expect(wire(result).tool_calls).toHaveLength(1)
    expect(h.log.indexOf('parkTurn')).toBeLessThan(h.log.indexOf('releaseLease') < 0 ? Infinity : h.log.indexOf('releaseLease'))
    const state = h.parked()
    expect(state?.userId).toBe('user-1')
    expect(state?.pendingToolCalls[0]?.id).toBe(wire(result).tool_calls[0]?.id)
    expect(state?.pendingToolCalls[0]?.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(state?.record.runIdentity.params).toMatchObject({
      memoryFlushIntervalDays: 7,
      soulReflectionIntervalDays: 7,
      criticalNeed: 20,
    })
    expect(state?.record.runIdentity.params).not.toHaveProperty('credential')
    expect(decision(h)?.reason).toBe('I eat because I am hungry.')
  })

  it('does not return an action when its durable continuation cannot be parked', async () => {
    const h = harness({
      parkTurn: async () => false,
      generate: async () => reply({
        text: 'I am going to eat.',
        toolCalls: [{
          id: 'tool-1', name: 'act',
          args: { action_id: 'eat', reason: 'I eat because I am hungry.' },
        }],
      }),
    })
    const result = await decideEvent(event(), h.deps)

    expect(result.body).toMatchObject({
      error: { code: 'INGRESS_FINALIZATION_FAILED', retryable: true },
    })
    expect(h.log).toContain('releaseLease')
    expect(decision(h)?.outcome).toBe('error')
  })
})

describe('request-wide generation deadline', () => {
  it('delivers only an action whose continuation was parked before the cutoff', async () => {
    const now = 1_000
    let suppliedTimeout = 0
    const h = harness({
      generate: async (_provider, options) => {
        suppliedTimeout = options.timeoutMs
        return reply({
          text: 'I eat because I am hungry.',
          toolCalls: [{
            id: 'before-cutoff', name: 'act',
            args: { action_id: 'eat', reason: 'I eat because I am hungry.' },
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

  it('settles a provider timeout without leaving an action or pending turn the mod never saw', async () => {
    let now = 1_000
    const h = harness({
      generate: async (_provider, options) => {
        expect(options.timeoutMs).toBe(100)
        now += 101
        throw new DOMException('request deadline', 'TimeoutError')
      },
    })
    h.deps.deadline = createRequestDeadline(100, () => now)

    const result = await decideEvent(event(), h.deps)

    expect(wire(result).tool_calls).toEqual([])
    expect(h.parked()).toBeNull()
    expect(h.log).toContain('releaseLease')
    expect(h.operational()).toEqual([
      expect.objectContaining({ source: 'fallback_no_actions', idempotencyKey: 'turn:00000000-0000-4000-8000-000000000401' }),
    ])
    expect(decision(h)).toMatchObject({ outcome: 'no_actions', usedLlm: true })
  })

  it('runs coincident schedules in parallel but blocks the ordinary call after the shared cutoff', async () => {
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
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: 8 * DAY },
    }), h.deps)

    expect(generations).toBe(2)
    expect(new Set(released.map((reservation) => reservation.lane))).toEqual(new Set(['memory', 'soul']))
    expect(wire(result).tool_calls).toEqual([])
    expect(h.parked()).toBeNull()
    expect(h.log).toContain('releaseLease')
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
    game_time: { sim_day: 1, sim_hour: 0, abs_ticks: nowTicks },
    sim_context: { age: 'Age.TEEN', is_idle: true, needs: { hunger: 60 } },
  })

  it('runs a due memory flush without running an undued soul reflection', async () => {
    const writes: unknown[] = []
    let calls = 0
    const h = harness({
      commitMemoryWork: async (_scope, reservation, memory) => {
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
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: 8 * DAY },
    }), h.deps)
    expect(h.log).toContain('reserveScheduledWork')
    expect(writes).toMatchObject([{ kind: 'period', period: 1 }])
    expect(calls).toBe(2)
  })

  it('starts coincident memory and soul calls before either output is consumed', async () => {
    let scheduledStarted = 0
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    const h = harness({
      generate: async (_provider, options) => {
        const prompt = options.messages[0]?.content ?? ''
        if (prompt.includes('days of your life') || prompt.includes('noticed about yourself')) {
          scheduledStarted += 1
          if (scheduledStarted === 2) release()
          await barrier
        }
        return reply({ text: 'I remember enough.' })
      },
    })
    await decideEvent(event({
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: 8 * DAY },
    }), h.deps)
    expect(scheduledStarted).toBe(2)
  })

  it('admits each coincident schedule against the cumulative budget and releases both claims', async () => {
    const released: ScheduleReservation[] = []
    const h = harness({
      spendSince: async () => '1.00',
      releaseScheduledWork: async (reservation) => { released.push(reservation) },
    }, simConfig({ budgetUsd: '1.00' }))

    const result = await decideEvent(event({
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: 8 * DAY },
    }), h.deps)

    expect(h.log).not.toContain('generate')
    expect(new Set(released.map((reservation) => reservation.lane)))
      .toEqual(new Set(['memory', 'soul']))
    expect(decisions(h).filter((record) => record.requestId.startsWith('schedule:')))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ outcome: 'budget', usedLlm: false }),
        expect.objectContaining({ outcome: 'budget', usedLlm: false }),
      ]))
    expect(wire(result).tool_calls).toEqual([])
    expect(decision(h)).toMatchObject({ outcome: 'no_actions', usedLlm: false })
  })

  it('rechecks the ordinary generation after scheduled work consumes the remaining budget', async () => {
    let spendReads = 0
    let generations = 0
    const committed: string[] = []
    const h = harness({
      spendSince: async () => (++spendReads === 1 ? '0' : '1.00'),
      commitMemoryWork: async (_scope, _reservation, memory) => {
        committed.push(memory.body)
        return true
      },
      generate: async () => {
        generations += 1
        return reply({ text: 'I remember cooking with Nina.' })
      },
    }, simConfig({
      budgetUsd: '1.00',
      soulReflectionAtTicks: 8 * DAY,
    }))

    const result = await decideEvent(event({
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: 8 * DAY },
    }), h.deps)

    expect(spendReads).toBe(2)
    expect(generations).toBe(1)
    expect(committed).toEqual(['I remember cooking with Nina.'])
    expect(wire(result).tool_calls).toEqual([])
    expect(decision(h)).toMatchObject({ outcome: 'no_actions', usedLlm: false })
  })

  it.each(['provider error', 'blank output', 'rate denial'] as const)(
    'releases the same memory reservation after %s',
    async (failure) => {
      const released: string[] = []
      let commits = 0
      let scheduledGenerations = 0
      const h = harness({
        releaseScheduledWork: async (reservation) => { released.push(reservation.workId) },
        commitMemoryWork: async () => { commits += 1; return true },
        tryBeginLlmAttempt: async () => failure === 'rate denial' ? null : '1',
        generate: async (_provider, options) => {
          const attemptId = await options.beginAttempt({
            provider: 'openrouter', model: 'model-a', providerConfigDigest: 'p'.repeat(64),
            runConfigDigest: options.runConfigDigest, retryOrdinal: 1,
          })
          if (attemptId === null) {
            throw new LlmCapacityExhaustedError(0)
          }
          if ((options.messages[0]?.content ?? '').includes('days of your life')) {
            scheduledGenerations += 1
            if (failure === 'provider error') throw new Error('provider down')
            if (failure === 'blank output') {
              await options.finishAttempt(attemptId, 'ok', null)
              return reply({ text: '   ' })
            }
          }
          await options.finishAttempt(attemptId, 'ok', null)
          return reply()
        },
      }, simConfig({ soulReflectionAtTicks: 8 * DAY }))

      await decideEvent(event({
        game_time: { sim_day: 1, sim_hour: 0, abs_ticks: 8 * DAY },
      }), h.deps)

      expect(released).toEqual(['01900000-0000-7000-8000-000000000100'])
      expect(commits).toBe(0)
      expect(scheduledGenerations).toBe(failure === 'rate denial' ? 0 : 1)
    },
  )

  it('feeds RECENT LIFE the whole unflushed period with no count limit', async () => {
    const reads: { sinceAbsTicks?: number | null; upToAbsTicks: number | null }[] = []
    const h = harness({ recentLife: async (_scope, options) => { reads.push(options); return [] } })
    await decideEvent(event({
      game_time: { sim_day: 2, sim_hour: 0, abs_ticks: 3 * DAY },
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
      commitStageWork: async (_scope, _reservation, summary) => {
        if (summary !== null) writes.push({ kind: 'stage', ...summary })
        return true
      },
      generate: async (_provider, options) => {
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
      commitStageWork: async (_scope, _reservation, summary) => {
        if (summary !== null) writes.push({ kind: 'stage', ...summary })
        return true
      },
      generate: async (_provider, options) => (options.messages[0]?.content ?? '')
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

  it('writes a final period before the stage summary after at least one flush interval', async () => {
    const writes: { kind?: string }[] = []
    const now = 8 * DAY
    const h = harness({
      commitStageFinalPeriod: async (_scope, reservation, memory) => {
        writes.push({ kind: 'period', ...memory })
        return { ...reservation, phase: 'stage_summary' }
      },
      commitStageWork: async (_scope, _reservation, summary) => {
        if (summary !== null) writes.push({ kind: 'stage', ...summary })
        return true
      },
      generate: async (_provider, options) => {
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

    expect(writes).toMatchObject([{ kind: 'period' }, { kind: 'stage' }])
  })

  it('offers aspiration only during teen reflection and never latches before game success', async () => {
    const parkedState: { value: NewAgentState | null } = { value: null }
    const h = harness({
      parkTurn: async (state) => { parkedState.value = state; return true },
      generate: async (_provider, options) => options.tools === undefined
        ? reply()
        : reply({
          text: 'I want to make things.',
          toolCalls: [{ id: 'asp-1', name: 'set_aspiration', args: { aspiration: 'creative' } }],
        }),
    }, simConfig({ soulReflectionPeriod: 0 }))
    const result = await decideEvent(event({
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: 8 * DAY },
      sim_context: {
        age: 'Age.TEEN', is_idle: true, needs: { hunger: 60 },
        aspiration_options: [{ aspiration: 'creative', label: 'Creative' }],
      },
    }), h.deps)
    expect(wire(result).tool_calls.some((call) => call.name === 'set_aspiration')).toBe(true)
    expect(wire(result).tool_calls.some((call) => call.name === 'act')).toBe(false)
    expect(parkedState.value?.resumeAfterResult).toBe(false)
    // The aspiration write is the pending turn, so its lease remains held until the result arrives.
    expect(h.log).not.toContain('releaseLease')
    expect(h.log).not.toContain('markAspirationSet')
    expect(decisions(h).some((record) => record.outcome === 'reflect')).toBe(true)
    expect(decision(h)?.outcome).toBe('error')
  })

  it('keeps a scheduled aspiration dispatch when the ordinary drive layer has no action', async () => {
    const now = 8 * DAY
    const h = harness({
      generate: async (_provider, options) => {
        if (options.tools !== undefined) {
          return reply({
            text: 'I want to make things.',
            toolCalls: [{ id: 'asp-1', name: 'set_aspiration', args: { aspiration: 'creative' } }],
          })
        }
        throw new Error('ordinary provider call failed')
      },
    }, simConfig({ memoryWindowStartTicks: now, soulReflectionAtTicks: 0 }))

    const result = await decideEvent(event({
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: now },
      available_actions: [],
      sim_context: {
        age: 'Age.TEEN', is_idle: true, needs: { hunger: 60 },
        aspiration_options: [{ aspiration: 'creative', label: 'Creative' }],
      },
    }), h.deps)

    expect(wire(result).tool_calls).toMatchObject([{
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'set_aspiration',
    }])
    expect(h.parked()?.resumeAfterResult).toBe(false)
  })

  it('uses the staged reflected soul in the ordinary prompt and pending transaction', async () => {
    const now = 8 * DAY
    let parkedSoul: SoulWorkCommit | undefined
    const h = harness({
      parkTurn: async (_state, _decisions, _ingress, soulWork) => {
        parkedSoul = soulWork
        return true
      },
      generate: async (_provider, options) => Array.isArray(options.tools)
        && options.tools[0]?.name === 'set_aspiration'
        ? reply({
          text: 'I discover that making beautiful things matters to me.',
          toolCalls: [{
            id: 'provider-reflection',
            name: 'set_aspiration',
            args: { aspiration: 'creative' },
          }],
        })
        : reply({ text: 'I let this moment pass.', toolCalls: [] }),
    }, simConfig({ memoryWindowStartTicks: now, soulReflectionAtTicks: 0 }))

    await decideEvent(event({
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: now },
      sim_context: {
        age: 'Age.TEEN', is_idle: true, needs: { hunger: 60 },
        aspiration_options: [{ aspiration: 'creative', label: 'Creative' }],
      },
    }), h.deps)

    expect(parkedSoul?.soul).toBe('I discover that making beautiful things matters to me.')
    expect(parkedSoul?.reservation.kind).toBe('soul_reflection')
    expect(h.log).not.toContain('commitSoulWork')
  })

  it('replaces colliding provider ids with distinct server UUIDs across soul and ordinary lanes', async () => {
    const now = 8 * DAY
    const h = harness({
      generate: async (_provider, options) => Array.isArray(options.tools)
        && options.tools[0]?.name === 'set_aspiration'
        ? reply({
          text: 'I want to make things.',
          toolCalls: [{ id: 'call_0', name: 'set_aspiration', args: { aspiration: 'creative' } }],
        })
        : reply({
          text: 'I eat because I am hungry.',
          toolCalls: [{
            id: 'call_0', name: 'act',
            args: { action_id: 'eat', reason: 'I eat because I am hungry.' },
          }],
        }),
    }, simConfig({ memoryWindowStartTicks: now, soulReflectionAtTicks: 0 }))

    const result = await decideEvent(event({
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: now },
      sim_context: {
        age: 'Age.TEEN', is_idle: true, needs: { hunger: 60 },
        aspiration_options: [{ aspiration: 'creative', label: 'Creative' }],
      },
    }), h.deps)

    const calls = wire(result).tool_calls
    expect(calls.map((call) => call.name).sort()).toEqual(['act', 'set_aspiration'])
    expect(calls.map((call) => call.id)).toHaveLength(2)
    expect(new Set(calls.map((call) => call.id)).size).toBe(2)
    expect(calls.every((call) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(call.id))).toBe(true)
    expect(calls.some((call) => call.id === 'call_0')).toBe(false)
    expect(h.parked()?.pendingToolCalls.map((call) => call.id).sort())
      .toEqual(calls.map((call) => call.id).sort())
  })

  it('does not journal a scheduled game write that could not be parked', async () => {
    const triggers: (string | null | undefined)[] = []
    const now = 8 * DAY
    const h = harness({
      parkTurn: async () => false,
      noteDecision: async (_scope, options) => { triggers.push(options.trigger) },
      generate: async (_provider, options) => options.tools === undefined
        ? reply()
        : reply({
          text: 'I want to make things.',
          toolCalls: [{ id: 'asp-1', name: 'set_aspiration', args: { aspiration: 'creative' } }],
        }),
    }, simConfig({ memoryWindowStartTicks: now, soulReflectionAtTicks: 0 }))

    const result = await decideEvent(event({
      game_time: { sim_day: 1, sim_hour: 0, abs_ticks: now },
      sim_context: {
        age: 'Age.TEEN', is_idle: true, needs: { hunger: 60 },
        aspiration_options: [{ aspiration: 'creative', label: 'Creative' }],
      },
    }), h.deps)

    expect(result.body).toMatchObject({
      error: { code: 'INGRESS_FINALIZATION_FAILED', retryable: true },
    })
    expect(triggers).not.toContain('reflect')
    expect(h.log.filter((name) => name === 'parkTurn')).toHaveLength(2)
    expect(h.log).toContain('releaseScheduledWork')
    expect(h.log).not.toContain('commitSoulWork')
    expect(h.recorder.records.some((record) =>
      record.kind === 'tool_call' && record.name === 'set_aspiration')).toBe(false)
  })
})

describe('research fidelity', () => {
  it('stores exact layers, final EVENT message, raw response, and served accounting', async () => {
    const h = harness()
    await decideEvent(event(), h.deps)
    const call = h.recorder.records.find((record): record is LlmCallRecord =>
      record.kind === 'llm_call')
    expect(call?.model).toBe('served/model')
    expect(call?.costUsd).toBe('0.00002')
    expect(call?.promptLayers?.body).toContain('EVENT')
    expect(call?.messages?.body).toContain('EVENT')
    expect(call?.rawResponse?.body).toContain('raw-1')
  })
})

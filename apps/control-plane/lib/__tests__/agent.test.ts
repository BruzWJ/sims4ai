import { describe, expect, it } from 'vitest'

import {
  agentStateSchema,
  parseAgentState,
  resumeTurn,
  validateToolResults,
  type AgentState,
  type PendingClaim,
  type ResumeDeps,
  type ResumeOutcome,
  type ResumePorts,
} from '../agent'
import { LlmCapacityExhaustedError, type CallMeta, type GenerateResult } from '../llm'
import type { DecisionRecord as OperationalDecision } from '../../../../packages/db/ledger'
import type { LlmCallRecord, ResearchRecord, ToolCallRecord } from '../recording/models'
import type { Recorder } from '../recording/writer'
import { createRequestDeadline } from '../request-deadline'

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
  generationId: 'generation-2',
  finishReason: 'stop',
  latencyMs: 9,
  attempt: 1,
  usage: {
    promptTokens: 10,
    completionTokens: 4,
    totalTokens: 14,
    reasoningTokens: 0,
    cachedPromptTokens: 0,
  },
  costUsd: '0.00001',
  reasoningText: null,
  rawUsage: { cost: '0.00001' },
}

const reply = (over: Partial<GenerateResult> = {}): GenerateResult => ({
  text: 'I let the moment settle.',
  toolCalls: [],
  rawResponse: { id: 'raw-2' },
  meta: META,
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

const parked = (over: Partial<AgentState> = {}): AgentState => agentStateSchema.parse({
  requestId: 'event-1',
  userId: 'user-1',
  scope: { playerId: 'player-1', simId: 'sim-1' },
  provider: 'openrouter',
  model: 'requested/model',
  credentialKey: 'OPENROUTER_API_KEY',
  baseUrl: null,
  maxTokens: 512,
  leaseTtlSeconds: 120,
  activeRequestSpend: {},
  pendingToolCalls: [{
    id: '00000000-0000-4000-8000-000000000001',
    name: 'act',
    args: { action_id: 'eat', reason: 'I eat because I am hungry.', preempt: false },
    label: 'Eat Leftovers',
    decisionUid: 'decision-1',
  }],
  resumeAfterResult: true,
  prompt: {
    soul: 'I value calm.', memories: 'I moved here.', recentJournal: '',
    sinceAbsTicks: 0, sinceDecisionId: 0,
  },
  policy: {
    actThreshold: 20,
    comfortNeed: 55,
    criticalNeed: 20,
    maxConsecutive: 8,
    maxLlmCallsPerHour: 40,
    budgetUsd: null,
    blockedTools: [],
  },
  record: {
    sessionId: null,
    clock: { simDay: 2, simHour: 9, absTicks: 500 },
    runIdentity: {
      provider: 'openrouter', model: 'requested/model', configDigest: 'd'.repeat(64), params: {},
      codeVersion: null,
    },
  },
  hop: 0,
  ...over,
})

const ASPIRATION_WORK_ID = '00000000-0000-4000-8000-000000000004'
const PRIOR_DECISION_UID = '00000000-0000-4000-8000-000000000098'
const aspirationParked = (): AgentState => parked({
  resumeAfterResult: false,
  pendingToolCalls: [{
    id: '00000000-0000-4000-8000-000000000001', name: 'set_aspiration',
    args: { aspiration: 'creative' },
    label: 'Creative', decisionUid: 'decision-1', workId: ASPIRATION_WORK_ID,
  }],
})

interface Harness {
  deps: ResumeDeps
  log: string[]
  recorder: FakeRecorder
  generated: {
    system: string
    messages: { role: string; content: string }[]
    hasTools: boolean
    actionIds: string[]
  }[]
  reparked: () => AgentState | null
  settledDecision: () => OperationalDecision | null
}

function harness(
  overrides: Partial<ResumePorts> = {},
  state: AgentState = parked(),
): Harness {
  const log: string[] = []
  const recorder = new FakeRecorder()
  const generated: Harness['generated'] = []
  let next: AgentState | null = null
  let decision: OperationalDecision | null = null
  const claim: PendingClaim = {
    requestId: state.requestId,
    userId: state.userId,
    token: '01900000-0000-7000-8000-000000000099',
    version: 0,
    resultKey: 'result-key',
    state,
  }
  const base: ResumePorts = {
    claimParked: async (_requestId, userId, results) => {
      if (userId !== state.userId) return { kind: 'forbidden' }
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
      return { kind: 'claimed', claim, results: validated.results }
    },
    settleParked: async (_claim, value, _outcome, record) => {
      next = value
      decision = record
      return true
    },
    releaseParkedClaim: async () => {},
    parkedReceipt: async () => null,
    providerCredential: async () => 'secret',
    simStatus: async () => 'enabled',
    recentLife: async () => [],
    tryBeginLlmAttempt: async () => '1',
    finishLlmAttempt: async () => {},
    lifetimeSpend: async () => '0',
    recentActionIds: async () => [],
    consecutiveSameAction: async () => 0,
    recordDecisionOutcome: async () => {},
    renewLease: async () => true,
    releaseLease: async () => {},
    generate: async (_provider, options) => {
      const attemptId = await options.beginAttempt({
        provider: 'openrouter', model: 'model-a', providerConfigDigest: 'p'.repeat(64),
        runConfigDigest: options.runConfigDigest, retryOrdinal: 1,
      })
      if (attemptId === null) throw new LlmCapacityExhaustedError(0)
      await options.finishAttempt(attemptId, 'ok', null)
      generated.push({
        system: options.system,
        messages: options.messages,
        hasTools: options.tools !== undefined,
        actionIds: ((options.tools ?? []) as {
          parameters: { properties: { action_id?: { enum?: string[] } } }
        }[]).flatMap((tool) => tool.parameters.properties.action_id?.enum ?? []),
      })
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
  ])) as unknown as ResumePorts
  return {
    deps: {
      ports,
      recorder,
      tenant: { userId: 'user-1' },
      deadline: createRequestDeadline(60_000),
    },
    log,
    recorder,
    generated,
    reparked: () => next,
    settledDecision: () => decision,
  }
}

const resultWorld = { day: null, sim_time: null, abs_ticks: null, game_speed: 1 }
const idleResult = (context: Record<string, unknown> = {}) => {
  const worldOverride = typeof context['world'] === 'object'
      && context['world'] !== null && !Array.isArray(context['world'])
    ? context['world'] as Record<string, unknown>
    : {}
  return {
    '00000000-0000-4000-8000-000000000001': {
      status: 'acted',
      action_id: 'eat',
      label: 'Eat Leftovers',
      available_actions: [EAT, NAP],
      available_actions_health: { status: 'ready', reasons: [] },
      sim_context: {
        sim_name: 'Bella',
        age: 'Age.TEEN',
        mood: { name: 'Fine', intensity: 0 },
        needs: { hunger: 60 },
        traits: [],
        skills: {},
        relationships: [],
        career: null,
        location: { current: 'area 1' },
        on_lot: true,
        ...context,
        is_idle: true,
        world: { ...resultWorld, ...worldOverride },
      },
    },
  }
}

const busyResult = () => ({
  '00000000-0000-4000-8000-000000000001': {
    status: 'acted',
    action_id: 'eat',
    label: 'Eat Leftovers',
  },
})

const idleAspirationResult = () => ({
  '00000000-0000-4000-8000-000000000001': {
    status: 'acted',
    aspiration: 'creative',
    available_actions: [EAT, NAP],
    available_actions_health: { status: 'ready', reasons: [] },
    sim_context: {
      sim_name: 'Bella',
      age: 'Age.TEEN',
      mood: { name: 'Fine', intensity: 0 },
      is_idle: true,
      needs: { hunger: 60 },
      traits: [],
      skills: {},
      relationships: [],
      career: null,
      location: { current: 'area 1' },
      on_lot: true,
      world: resultWorld,
    },
  },
})

async function settledOutcome(
  requestId: string,
  results: Record<string, unknown>,
  deps: ResumeDeps,
): Promise<ResumeOutcome> {
  const result = await resumeTurn(requestId, results, deps)
  if (result.kind !== 'settled' && result.kind !== 'replay') {
    throw new Error(`expected settled result, received ${result.kind}`)
  }
  return result.outcome
}

const storedOutcome = (over: Partial<ResumeOutcome> = {}): ResumeOutcome => ({
  reply: '',
  provider: 'drive',
  toolCalls: [],
  decision: 'noop',
  settlementReceipt: {
    receiptId: '00000000-0000-4000-8000-000000000090',
    requestId: 'event-1',
    resultFingerprint: 'a'.repeat(64),
    dispatchIds: ['00000000-0000-4000-8000-000000000001'],
  },
  ...over,
})

const firstAct = (outcome: ResumeOutcome) => {
  const call = outcome.toolCalls[0]
  if (call?.name !== 'act') throw new Error('expected act dispatch')
  return call
}

describe('parked state', () => {
  it('round-trips the durable owner, run, dispatch, and policy envelope', () => {
    const state = parked()
    expect(parseAgentState(JSON.stringify(state))).toEqual(state)
  })

  it('rejects malformed state and missing aspiration ownership instead of guessing', () => {
    expect(parseAgentState('{"requestId":"old"}')).toBeNull()
    expect(parseAgentState('not-json')).toBeNull()
    expect(parseAgentState(null)).toBeNull()
    const state = aspirationParked()
    const call = { ...state.pendingToolCalls[0], workId: undefined }
    expect(agentStateSchema.safeParse({ ...state, pendingToolCalls: [call] }).success).toBe(false)
  })
})

describe('result contract', () => {
  it('propagates a claim crash so the route can return a non-ACK error envelope', async () => {
    const h = harness({
      claimParked: async () => { throw new Error('claim database failed') },
    })
    await expect(resumeTurn('event-1', idleResult(), h.deps))
      .rejects.toThrow('claim database failed')
    expect(h.recorder.records).toEqual([])
  })

  it('retains the turn when any expected result id is missing', async () => {
    const state = parked()
    state.pendingToolCalls.push({
      ...aspirationParked().pendingToolCalls[0]!,
      id: '00000000-0000-4000-8000-000000000003', decisionUid: 'decision-2',
    })
    const h = harness({}, state)

    const out = await resumeTurn('event-1', idleResult(), h.deps)

    expect(out).toEqual({
      kind: 'incomplete',
      expected: [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000003',
      ],
      received: ['00000000-0000-4000-8000-000000000001'],
    })
    expect(h.log).toEqual(['claimParked'])
  })

  it.each([
    ['chained', storedOutcome({
      reply: 'I start eating.',
      toolCalls: [{
        id: '00000000-0000-4000-8000-000000000005', name: 'act',
        args: { action_id: 'eat', reason: 'I eat because I am hungry.', preempt: false },
      }],
      decision: 'act',
    }), false],
    ['terminal', storedOutcome({ reply: 'Already settled.' }), true],
  ] as const)('replays a %s receipt with the matching lease disposition', async (
    _kind, receipt, terminal,
  ) => {
    const h = harness({
      claimParked: async () => ({
        kind: 'replay', outcome: receipt, scope: ['player-1', 'sim-1'],
      }),
      releaseLease: async () => {
        if (terminal) throw new Error('lease cleanup failed')
      },
    })

    await expect(resumeTurn('event-1', idleResult(), h.deps)).resolves.toEqual({
      kind: 'replay', outcome: receipt,
    })
    expect(h.log).toEqual(terminal ? ['claimParked', 'releaseLease'] : ['claimParked'])
  })

  it('records a busy result, releases the lease, and never calls the model', async () => {
    const h = harness()
    const out = await settledOutcome('event-1', busyResult(), h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.log).toContain('recordDecisionOutcome')
    expect(h.log).toContain('releaseLease')
    expect(h.log).not.toContain('generate')
  })

  it('keeps the parked turn retryable when result journaling crashes', async () => {
    const h = harness({
      recordDecisionOutcome: async () => { throw new Error('result journal failed') },
    })
    await expect(resumeTurn('event-1', idleResult(), h.deps))
      .rejects.toThrow('result journal failed')
    expect(h.settledDecision()).toBeNull()
    expect(h.recorder.records).toEqual([])
    expect(h.log).toContain('releaseParkedClaim')
  })

  it('keeps the parked turn retryable when status lookup crashes', async () => {
    const h = harness({
      simStatus: async () => { throw new Error('status lookup failed') },
    })
    await expect(resumeTurn('event-1', idleResult(), h.deps))
      .rejects.toThrow('status lookup failed')
    expect(h.settledDecision()).toBeNull()
    expect(h.log).not.toContain('settleParked')
  })

  it.each(['lifetimeSpend', 'renewLease'] as const)(
    'keeps the parked turn retryable when %s admission crashes',
    async (failedPort) => {
      const failure = new Error(`${failedPort} unavailable`)
      const prior = parked()
      const state = parked({
        policy: {
          ...prior.policy,
          budgetUsd: failedPort === 'lifetimeSpend' ? '1.00' : null,
        },
      })
      const overrides: Partial<ResumePorts> = failedPort === 'lifetimeSpend'
        ? { lifetimeSpend: async () => { throw failure } }
        : { renewLease: async () => { throw failure } }
      const h = harness(overrides, state)

      await expect(resumeTurn('event-1', idleResult(), h.deps)).rejects.toBe(failure)

      expect(h.log).toContain(failedPort)
      expect(h.log).toContain('releaseParkedClaim')
      expect(h.log).not.toContain('generate')
      expect(h.log).not.toContain('tryBeginLlmAttempt')
      expect(h.log).not.toContain('settleParked')
      expect(h.log).not.toContain('releaseLease')
      expect(h.generated).toEqual([])
      expect(h.settledDecision()).toBeNull()
      expect(h.reparked()).toBeNull()
      expect(h.recorder.records).toEqual([])
    },
  )

  it('replays an exact receipt after an ambiguous settlement miss with billing only', async () => {
    const receipt = storedOutcome({
      reply: 'Already settled.',
    })
    const h = harness({
      settleParked: async () => false,
      parkedReceipt: async () => receipt,
    })
    await expect(resumeTurn('event-1', idleResult(), h.deps)).resolves.toEqual({
      kind: 'replay', outcome: receipt,
    })
    expect(h.recorder.records).toEqual([
      expect.objectContaining({ kind: 'llm_call', costUsd: '0.00001' }),
    ])
    expect(h.log).toContain('parkedReceipt')
    expect(h.log).toContain('releaseLease')
  })

  it('propagates an unconfirmed settlement throw with billing only', async () => {
    const h = harness({
      settleParked: async () => { throw new Error('settlement connection lost') },
    })
    await expect(resumeTurn('event-1', idleResult(), h.deps))
      .rejects.toThrow('settlement connection lost')
    expect(h.recorder.records).toEqual([
      expect.objectContaining({ kind: 'llm_call', costUsd: '0.00001' }),
    ])
    expect(h.log).toContain('releaseParkedClaim')
    expect(h.log).not.toContain('releaseLease')
  })

  it('uses a fresh idle menu and keeps EVENT as the final generation message', async () => {
    const result = idleResult()
    result['00000000-0000-4000-8000-000000000001'].available_actions = Array.from(
      { length: 13 }, (_, index) => ({
        ...EAT, id: `resume-${index}`, label: `Resume ${index}`, commodities: [],
      }),
    )
    const h = harness()
    await resumeTurn('event-1', result, h.deps)

    expect(h.generated).toHaveLength(1)
    expect(h.generated[0]?.system).toContain('Resume 12')
    expect(h.generated[0]?.actionIds).toContain('resume-12')
    const messages = h.generated[0]?.messages ?? []
    expect(messages).toHaveLength(1)
    expect(messages.at(-1)?.content).toContain('EVENT')
    expect(messages.at(-1)?.content).toContain('finished Eat Leftovers')
    expect(h.log.indexOf('generate')).toBeLessThan(h.log.indexOf('tryBeginLlmAttempt'))
  })

  it('never resumes an aspiration-only confirmation, even if it carries a menu', async () => {
    const settledWork: (string | null)[] = []
    const h = harness({
      settleParked: async (_claim, _next, _outcome, _decision, workId) => {
        settledWork.push(workId)
        return true
      },
    }, aspirationParked())
    await resumeTurn('event-1', idleAspirationResult(), h.deps)

    expect(settledWork).toEqual([ASPIRATION_WORK_ID])
    expect(h.log).not.toContain('generate')
    expect(h.log).toContain('releaseLease')
  })

  it('validates a result against the pending tool instead of a shared status shape', async () => {
    const h = harness({}, aspirationParked())

    await expect(resumeTurn('event-1', busyResult(), h.deps)).resolves.toEqual({
      kind: 'invalid',
      dispatchId: '00000000-0000-4000-8000-000000000001',
      toolName: 'set_aspiration',
    })
    expect(h.log).toEqual(['claimParked'])
    expect(h.recorder.records).toEqual([])
  })

  it('does not consume a turn belonging to another tenant', async () => {
    const h = harness()
    h.deps.tenant = { userId: 'other-user' }
    const out = await resumeTurn('event-1', idleResult(), h.deps)
    expect(out).toEqual({ kind: 'forbidden' })
    expect(h.log).toEqual(['claimParked'])
  })
})

describe('resumed decisions', () => {
  it('atomically completes a resumed turn when no generation budget remains', async () => {
    const h = harness()
    h.deps.deadline = createRequestDeadline(0)

    const out = await settledOutcome('event-1', idleResult(), h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.log).not.toContain('generate')
    expect(h.reparked()).toBeNull()
    expect(h.settledDecision()).toMatchObject({
      eventId: 'event-1:1', source: 'fallback_no_actions', usedLlm: false,
    })
    expect(h.log).toContain('releaseLease')
  })

  it('atomically replaces a resumed turn only with the fallback action returned to the mod', async () => {
    const h = harness()
    h.deps.deadline = createRequestDeadline(0)

    const out = await settledOutcome('event-1', idleResult({ needs: { hunger: 5 } }), h.deps)

    expect(h.log).not.toContain('generate')
    expect(out.toolCalls).toHaveLength(1)
    expect(firstAct(out).args).toMatchObject({ action_id: 'eat', preempt: false })
    expect(h.reparked()?.pendingToolCalls[0]?.id).toBe(out.toolCalls[0]?.id)
    expect(h.settledDecision()?.dispatchId).toBe(out.toolCalls[0]?.id)
    expect(h.log).not.toContain('releaseLease')
  })

  it('settles an attempted resumed provider timeout without an orphaned next hop', async () => {
    let now = 1_000
    const h = harness({
      generate: async (_provider, options) => {
        expect(options.timeoutMs).toBe(100)
        now += 101
        throw new DOMException('request deadline', 'TimeoutError')
      },
    })
    h.deps.deadline = createRequestDeadline(100, () => now)

    const out = await settledOutcome('event-1', idleResult(), h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.reparked()).toBeNull()
    expect(h.settledDecision()).toMatchObject({ source: 'fallback_no_actions', usedLlm: true })
    expect(h.log).toContain('releaseLease')
  })

  it('settles pre-generation lease loss through the durable receipt and research journal', async () => {
    const h = harness({ renewLease: async () => false })
    const out = await settledOutcome('event-1', idleResult(), h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.reparked()).toBeNull()
    expect(h.log).not.toContain('generate')
    expect(h.settledDecision()).toMatchObject({
      eventId: 'event-1:1',
      source: 'no_lease',
      usedLlm: false,
    })
    expect(h.recorder.records.filter((record) =>
      record.kind === 'decision' && record.outcome === 'no_lease')).toHaveLength(1)
  })

  it('settles pre-dispatch lease loss without returning or re-parking the model action', async () => {
    let renewals = 0
    const h = harness({
      renewLease: async () => { renewals += 1; return renewals === 1 },
      generate: async () => reply({
        text: 'I want a quick nap because I am tired.',
        toolCalls: [{
          id: '00000000-0000-4000-8000-000000000002', name: 'act',
          args: { action_id: 'nap', reason: 'I want a quick nap because I am tired.' },
        }],
      }),
    })
    const out = await settledOutcome('event-1', idleResult(), h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.reparked()).toBeNull()
    expect(h.log).toContain('generate')
    expect(h.settledDecision()).toMatchObject({
      eventId: 'event-1:1',
      source: 'no_lease',
      usedLlm: true,
    })
    expect(h.recorder.records.filter((record) =>
      record.kind === 'decision' && record.outcome === 'no_lease')).toHaveLength(1)
  })

  it('re-parks one safe action selected from the fresh menu', async () => {
    let excluded: readonly string[] = []
    const state = parked({
      activeRequestSpend: { [PRIOR_DECISION_UID]: '0.02' },
      policy: { ...parked().policy, budgetUsd: '1.00' },
    })
    const h = harness({
      lifetimeSpend: async (_scope, decisionUids) => { excluded = decisionUids; return '0' },
      generate: async () => reply({
        text: 'I want a quick nap because I am tired.',
        toolCalls: [{
          id: '00000000-0000-4000-8000-000000000002', name: 'act',
          args: { action_id: 'nap', reason: 'I want a quick nap because I am tired.' },
        }],
      }),
    }, state)
    const out = await settledOutcome('event-1', idleResult(), h.deps)

    expect(out.toolCalls).toHaveLength(1)
    expect(firstAct(out).args).toMatchObject({ action_id: 'nap', preempt: false })
    expect(h.reparked()?.pendingToolCalls[0]?.id).toBe(out.toolCalls[0]?.id)
    expect(out.toolCalls[0]?.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(h.reparked()?.hop).toBe(1)
    const call = h.recorder.records.find((record): record is LlmCallRecord => record.kind === 'llm_call')
    expect(h.reparked()?.activeRequestSpend[PRIOR_DECISION_UID]).toBe('0.02')
    expect(h.reparked()?.activeRequestSpend[call!.decisionUid!]).toBe('0.00001')
    expect(excluded).toEqual([PRIOR_DECISION_UID])
    expect(h.log).toContain('renewLease')
    expect(h.log).not.toContain('releaseLease')
    expect(h.settledDecision()).toMatchObject({
      dispatchId: out.toolCalls[0]?.id,
      actionHash: 'nap',
      causedBy: '00000000-0000-4000-8000-000000000001',
    })
  })

  it('replaces a provider-local id reused on a later hop with a fresh server UUID', async () => {
    const h = harness({
      generate: async () => reply({
        text: 'I want a quick nap because I am tired.',
        toolCalls: [{
          id: 'call_0', name: 'act',
          args: { action_id: 'nap', reason: 'I want a quick nap because I am tired.' },
        }],
      }),
    })

    const out = await settledOutcome('event-1', idleResult(), h.deps)
    const dispatchId = out.toolCalls[0]?.id

    expect(dispatchId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(dispatchId).not.toBe('call_0')
    expect(dispatchId).not.toBe('00000000-0000-4000-8000-000000000001')
    expect(h.reparked()?.pendingToolCalls[0]?.id).toBe(dispatchId)
    expect(h.settledDecision()?.dispatchId).toBe(dispatchId)
  })

  it('does not acknowledge or flush narrative research when re-parking fails', async () => {
    const h = harness({
      settleParked: async () => false,
      generate: async () => reply({
        text: 'I want a quick nap because I am tired.',
        toolCalls: [{
          id: '00000000-0000-4000-8000-000000000002', name: 'act',
          args: { action_id: 'nap', reason: 'I want a quick nap because I am tired.' },
        }],
      }),
    })
    await expect(resumeTurn('event-1', idleResult(), h.deps))
      .rejects.toThrow('pending result settlement was not acknowledged')

    expect(h.log).not.toContain('releaseLease')
    expect(h.log).toContain('releaseParkedClaim')
    expect(h.log).toContain('renewLease')
    expect(h.recorder.records).toEqual([
      expect.objectContaining({ kind: 'llm_call', costUsd: '0.00001' }),
    ])
  })

  it('rejects a hallucinated id and ends without dispatching it', async () => {
    const h = harness({
      generate: async () => reply({
        text: 'I want to teleport.',
        toolCalls: [{
          id: 'bad', name: 'act',
          args: { action_id: 'teleport', reason: 'I want to teleport.' },
        }],
      }),
    })
    const out = await settledOutcome('event-1', idleResult(), h.deps)
    expect(out.toolCalls).toEqual([])
    expect(out.decision).toBe('noop')
    expect(h.reparked()).toBeNull()
    expect(h.log).toContain('releaseLease')
    expect(h.settledDecision()).toMatchObject({
      description: 'I want to teleport.',
      usedLlm: true,
    })
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'decision',
      outcome: 'rejected_action',
      reason: 'I want to teleport.',
    }))
  })

  it.each([
    ['an offered act missing its reason', reply({
      text: 'I try to eat.',
      toolCalls: [{ id: 'missing-reason', name: 'act', args: { action_id: 'eat' } }],
    }), 'act call missing authored reason'],
    ['a blank authored noop', reply({ text: '   ', toolCalls: [] }), 'noop missing authored sentence'],
  ])('routes %s through malformed fallback without inventing a noop', async (
    _name, generatedReply, error,
  ) => {
    const h = harness({ generate: async () => generatedReply })
    const out = await settledOutcome('event-1', idleResult(), h.deps)

    expect(out.toolCalls).toEqual([])
    expect(out.decision).toBe('error')
    expect(h.reparked()).toBeNull()
    expect(h.log).toContain('releaseLease')
    expect(h.settledDecision()).toMatchObject({ source: 'malformed_generation', usedLlm: true })
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'llm_call',
      outcome: 'malformed_generation',
      error,
    }))
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'decision',
      outcome: 'error',
      error,
    }))
  })

  it('does not replace critical malformed resumed output with survival', async () => {
    const h = harness({
      generate: async () => reply({
        text: 'I try to eat.',
        toolCalls: [{ id: 'missing-reason-critical', name: 'act', args: { action_id: 'eat' } }],
      }),
    })
    const out = await settledOutcome(
      'event-1', idleResult({ needs: { hunger: 5 } }), h.deps,
    )

    expect(out.toolCalls).toEqual([])
    expect(out.decision).toBe('error')
    expect(h.reparked()).toBeNull()
    expect(h.log).toContain('releaseLease')
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'decision',
      outcome: 'error',
      error: 'act call missing authored reason',
    }))
  })

  it('runs the survival fallback only for a critical model noop', async () => {
    const critical = idleResult({ needs: { hunger: 5 } })
    const h = harness({ generate: async () => reply({ text: 'I stay put.' }) })
    const out = await settledOutcome('event-1', critical, h.deps)
    expect(firstAct(out).args).toMatchObject({ action_id: 'eat', preempt: false })
    expect(out.provider).toBe('drive')
  })

  it('does not replace a critical rejected resumed action with survival', async () => {
    const h = harness({
      generate: async () => reply({
        text: 'I teleport to food.',
        toolCalls: [{
          id: 'bad-critical', name: 'act',
          args: { action_id: 'teleport', reason: 'I teleport to food.' },
        }],
      }),
    })
    const out = await settledOutcome(
      'event-1',
      idleResult({ needs: { hunger: 5 } }),
      h.deps,
    )
    expect(out.toolCalls).toEqual([])
    expect(out.decision).toBe('noop')
    expect(h.reparked()).toBeNull()
    expect(h.log).toContain('releaseLease')
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'decision',
      outcome: 'rejected_action',
    }))
  })

  it('uses the budget outcome path when capacity is exhausted', async () => {
    const h = harness({ tryBeginLlmAttempt: async () => null })
    const out = await settledOutcome('event-1', idleResult({ needs: { hunger: 5 } }), h.deps)
    expect(firstAct(out).args).toMatchObject({ action_id: 'eat', preempt: false })
    expect(h.log).toContain('generate')
    expect(h.log).toContain('tryBeginLlmAttempt')
    expect(h.generated).toEqual([])
  })

  it('matches a critical multiword motive during resumed survival fallback', async () => {
    const h = harness({ tryBeginLlmAttempt: async () => null })
    const result = idleResult({ needs: { vampire_power: 5, hunger: 60 } })
    result['00000000-0000-4000-8000-000000000001'].available_actions = [EAT, DRINK_PLASMA]
    const out = await settledOutcome('event-1', result, h.deps)

    expect(firstAct(out).args).toMatchObject({ action_id: 'drink-plasma', preempt: false })
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'decision', outcome: 'budget', actionId: 'drink-plasma',
    }))
  })

  it('does not spend rate capacity when the resumed provider credential is missing', async () => {
    const h = harness({ providerCredential: async () => null })
    const result = idleResult()
    result['00000000-0000-4000-8000-000000000001'].available_actions = []
    const out = await settledOutcome('event-1', result, h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.log).not.toContain('tryBeginLlmAttempt')
    expect(h.log).not.toContain('generate')
    expect(h.log).toContain('releaseLease')
    expect(h.settledDecision()).toMatchObject({ source: 'fallback_no_actions', usedLlm: false })
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'decision',
      outcome: 'no_actions',
      error: 'fallback:model_unavailable',
    }))
  })

  it('records no_actions for an exhausted budget with no executable survival action', async () => {
    const state = parked({ policy: { ...parked().policy, budgetUsd: '1.00' } })
    const h = harness({ lifetimeSpend: async () => '1.00' }, state)
    const out = await settledOutcome('event-1', idleResult(), h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.settledDecision()).toMatchObject({ source: 'fallback_no_actions', usedLlm: false })
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'decision', outcome: 'no_actions',
      error: 'fallback:budget: cumulative USD budget reached',
    }))
  })

  it.each([
    ['not-a-cost', '1.00', 'invalid spent accounting decimal'],
    ['0', '', 'invalid budget accounting decimal'],
  ])(
    'fails closed before resumed generation for malformed accounting values %s / %s',
    async (spent, budget, error) => {
      const prior = parked()
      const state = parked({ policy: { ...prior.policy, budgetUsd: budget } })
      const h = harness({ lifetimeSpend: async () => spent }, state)
      const out = await settledOutcome('event-1', idleResult(), h.deps)

      expect(out.toolCalls).toEqual([])
      expect(h.generated).toEqual([])
      expect(h.recorder.records).toContainEqual(expect.objectContaining({
        kind: 'decision', outcome: 'no_actions',
        error: `fallback:budget: ${error}`,
      }))
    },
  )

  it('records provider failure as the cause of a no_actions resume', async () => {
    const h = harness({ generate: async () => { throw new Error('provider down') } })
    const out = await settledOutcome('event-1', idleResult(), h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.settledDecision()).toMatchObject({ source: 'fallback_no_actions', usedLlm: true })
    expect(h.recorder.records.some((record) => record.kind === 'llm_call')).toBe(false)
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'decision', outcome: 'no_actions', error: 'fallback:provider_error',
    }))
  })

  it('treats an unavailable exact-action snapshot as a diagnostic empty menu', async () => {
    const h = harness()
    const result = { '00000000-0000-4000-8000-000000000001': {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      available_actions: [],
      available_actions_health: {
        status: 'unavailable', reasons: ['potential_interactions unavailable'],
      },
    } }
    const out = await settledOutcome('event-1', result, h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.log).toContain('tryBeginLlmAttempt')
    expect(h.log).toContain('generate')
    expect(h.generated).toHaveLength(1)
    expect(h.generated[0]?.hasTools).toBe(false)
    expect(h.log).toContain('releaseLease')
    expect(h.recorder.records).toContainEqual(expect.objectContaining({
      kind: 'decision',
      outcome: 'noop',
      error: 'action menu unavailable: potential_interactions unavailable',
    }))
  })

  it.each([
    ['bare acted result', { status: 'acted' }],
    ['wrong acted fields', {
      status: 'acted', action_id: 'eat', label: 'Eat Leftovers', error: 'not current',
    }],
    ['partial fresh-state group', {
      ...busyResult()['00000000-0000-4000-8000-000000000001'],
      available_actions: [],
      available_actions_health: { status: 'ready', reasons: [] },
    }],
    ['missing health reasons', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      available_actions_health: { status: 'ready' },
    }],
    ['extra health field', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      available_actions_health: { status: 'ready', reasons: [], unexpected: true },
    }],
    ['non-idle fresh context', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      sim_context: {
        ...idleResult()['00000000-0000-4000-8000-000000000001'].sim_context,
        is_idle: false,
      },
    }],
    ['extra result field', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      unexpected: true,
    }],
    ['string clock day', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      sim_context: {
        ...idleResult()['00000000-0000-4000-8000-000000000001'].sim_context,
        world: { day: '4', sim_time: '17:30', abs_ticks: 900, game_speed: 1 },
      },
    }],
    ['weekday outside range', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      sim_context: {
        ...idleResult()['00000000-0000-4000-8000-000000000001'].sim_context,
        world: { day: 7, sim_time: '17:30', abs_ticks: 900, game_speed: 1 },
      },
    }],
    ['weekday below range', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      sim_context: {
        ...idleResult()['00000000-0000-4000-8000-000000000001'].sim_context,
        world: { day: -1, sim_time: '17:30', abs_ticks: 900, game_speed: 1 },
      },
    }],
    ['hour outside range', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      sim_context: {
        ...idleResult()['00000000-0000-4000-8000-000000000001'].sim_context,
        world: { day: 4, sim_time: '24:00', abs_ticks: 900, game_speed: 1 },
      },
    }],
    ['negative absolute ticks', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      sim_context: {
        ...idleResult()['00000000-0000-4000-8000-000000000001'].sim_context,
        world: { day: 4, sim_time: '17:30', abs_ticks: -1, game_speed: 1 },
      },
    }],
    ['fractional absolute ticks', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      sim_context: {
        ...idleResult()['00000000-0000-4000-8000-000000000001'].sim_context,
        world: { day: 4, sim_time: '17:30', abs_ticks: 0.5, game_speed: 1 },
      },
    }],
    ['unsafe absolute ticks', {
      ...idleResult()['00000000-0000-4000-8000-000000000001'],
      sim_context: {
        ...idleResult()['00000000-0000-4000-8000-000000000001'].sim_context,
        world: {
          day: 4, sim_time: '17:30', abs_ticks: Number.MAX_SAFE_INTEGER + 1, game_speed: 1,
        },
      },
    }],
  ])('rejects a non-current result before settlement: %s', async (_name, raw) => {
    const h = harness()
    const out = await resumeTurn(
      'event-1', { '00000000-0000-4000-8000-000000000001': raw }, h.deps,
    )

    expect(out).toEqual({
      kind: 'invalid',
      dispatchId: '00000000-0000-4000-8000-000000000001',
      toolName: 'act',
    })
    expect(h.log).toEqual(['claimParked'])
    expect(h.recorder.records).toEqual([])
    expect(h.reparked()).toBeNull()
  })

  it.each([
    ['weekday outside range', { simDay: 7, simHour: 9, absTicks: 500 }],
    ['weekday below range', { simDay: -1, simHour: 9, absTicks: 500 }],
    ['hour outside range', { simDay: 2, simHour: 24, absTicks: 500 }],
    ['hour below range', { simDay: 2, simHour: -1, absTicks: 500 }],
    ['negative absolute ticks', { simDay: 2, simHour: 9, absTicks: -1 }],
    ['fractional absolute ticks', { simDay: 2, simHour: 9, absTicks: 0.5 }],
    [
      'unsafe absolute ticks',
      { simDay: 2, simHour: 9, absTicks: Number.MAX_SAFE_INTEGER + 1 },
    ],
  ])('rejects a malformed parked clock: %s', (_name, clock) => {
    const valid = parked()
    const raw = { ...valid, record: { ...valid.record, clock } }

    expect(agentStateSchema.safeParse(raw).success).toBe(false)
  })

  it('accepts the inclusive fresh-result and parked-clock boundaries', () => {
    const dispatchId = '00000000-0000-4000-8000-000000000001'
    const lowerResult = idleResult({
      world: { day: 0, sim_time: '00:00', abs_ticks: 0, game_speed: 1 },
    })
    const upperResult = idleResult({
      world: {
        day: 6, sim_time: '23:59', abs_ticks: Number.MAX_SAFE_INTEGER, game_speed: 1,
      },
    })

    expect(validateToolResults(parked(), lowerResult)).toMatchObject({ ok: true })
    expect(validateToolResults(parked(), upperResult)).toMatchObject({ ok: true })
    for (const clock of [
      { simDay: 0, simHour: 0, absTicks: 0 },
      { simDay: 6, simHour: 23, absTicks: Number.MAX_SAFE_INTEGER },
    ]) {
      const valid = parked()
      expect(agentStateSchema.safeParse({
        ...valid,
        pendingToolCalls: [{ ...valid.pendingToolCalls[0], id: dispatchId }],
        record: { ...valid.record, clock },
      }).success).toBe(true)
    }
  })

  it('stops at the hop limit and releases the lease', async () => {
    const h = harness({}, parked({ hop: 4 }))
    h.deps.maxHops = 4
    const out = await settledOutcome('event-1', idleResult(), h.deps)
    expect(out.toolCalls).toEqual([])
    expect(h.log).not.toContain('generate')
    expect(h.log).toContain('releaseLease')
  })
})

describe('research recording', () => {
  it('records the durable result without a process-local trace index', async () => {
    const h = harness()
    await resumeTurn('event-1', idleResult(), h.deps)
    const result = h.recorder.records.find((record): record is ToolCallRecord =>
      record.kind === 'tool_call' && record.status === 'acted')
    expect(result?.decisionUid).toBe('decision-1')
    expect(result?.dispatchId).toBe('00000000-0000-4000-8000-000000000001')
    expect(result?.phase).toBe('result')
    expect(result?.revision).toBe(0)
  })

  it('stores exact prompt layers, messages, raw response, and served metadata', async () => {
    const h = harness()
    await resumeTurn('event-1', idleResult(), h.deps)
    const call = h.recorder.records.find((record): record is LlmCallRecord =>
      record.kind === 'llm_call')
    expect(call?.model).toBe('served/model')
    expect(call?.promptLayers).not.toBeNull()
    expect(call?.messages).not.toBeNull()
    expect(call?.rawResponse).not.toBeNull()
    expect(call?.costUsd).toBe('0.00001')
  })

  it('threads one fresh result clock through every resumed fact and parked continuation', async () => {
    let recentLifeUpperBound: number | undefined
    const h = harness({
      recentLife: async (_scope, options) => {
        recentLifeUpperBound = options.upToAbsTicks ?? undefined
        return []
      },
      generate: async () => reply({
        text: 'I take a quick nap.',
        toolCalls: [{
          id: '00000000-0000-4000-8000-000000000004', name: 'act',
          args: { action_id: 'nap', reason: 'I take a quick nap.' },
        }],
      }),
    })
    await resumeTurn('event-1', idleResult({
      needs: { hunger: 60, energy: 40 },
      world: { abs_ticks: 900, day: 6, sim_time: '17:30', game_speed: 1 },
    }), h.deps)

    const liveClock = { absTicks: 900, simDay: 6, simHour: 17 }
    expect(recentLifeUpperBound).toBe(900)
    expect(h.recorder.records.find((record) =>
      record.kind === 'tool_call' && record.phase === 'result')?.clock).toEqual(liveClock)
    expect(h.recorder.records.find((record) => record.kind === 'event')?.clock).toEqual(liveClock)
    expect(h.recorder.records.find((record) => record.kind === 'decision')?.clock).toEqual(liveClock)
    expect(h.settledDecision()).toMatchObject({ absTicks: 900, simDay: 6, simHour: 17 })
    expect(h.reparked()?.record.clock).toEqual(liveClock)
  })

  it('falls back only explicit null live-clock fields to the parked clock', async () => {
    const h = harness()
    await resumeTurn('event-1', idleResult({
      needs: { hunger: 60 },
      world: { abs_ticks: null, day: 5, sim_time: null, game_speed: 1 },
    }), h.deps)

    const mixedClock = { absTicks: 500, simDay: 5, simHour: 9 }
    expect(h.recorder.records.find((record) =>
      record.kind === 'tool_call' && record.phase === 'result')?.clock).toEqual(mixedClock)
    expect(h.recorder.records.find((record) => record.kind === 'decision')?.clock).toEqual(mixedClock)
    expect(h.settledDecision()).toMatchObject({ absTicks: 500, simDay: 5, simHour: 9 })
  })
})

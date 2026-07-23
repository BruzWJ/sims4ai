import { describe, expect, it, vi } from 'vitest'

import {
  agentStateSchema,
  parseAgentState,
  resumeTurn,
  toolResultEnvelopeSchema,
  validateToolResults,
  type AgentState,
  type PendingClaim,
  type ResumeDeps,
  type ResumeOutcome,
  type ResumePorts,
  type ToolResultEnvelope,
} from '../agent'
import type { DecisionRecord as OperationalDecision } from '../../../../packages/db/ledger'
import type { LlmCallRecord, ToolCallRecord } from '../recording/models'
import { createRequestDeadline } from '../request-deadline'
import {
  CAPTURE_SEQUENCE,
  CAPTURE_SESSION_ID,
  CLAIM_REWARD,
  EAT,
  NAP,
  availableActions,
  simContext,
} from './game-event.fixture'
import { reply } from './llm.fixture'
import { MemoryRecorder } from './recorder.fixture'

const REQUEST_ID = '00000000-0000-4000-8000-000000000401'
const CONTROL_EPOCH = 7

const parked = (over: Partial<AgentState> = {}): AgentState => agentStateSchema.parse({
  requestId: REQUEST_ID,
  controlEpoch: CONTROL_EPOCH,
  captureSessionId: CAPTURE_SESSION_ID,
  captureSequence: CAPTURE_SEQUENCE,
  userId: 'user-1',
  scope: { playerId: 'player-00000000000000000000000000000001', simId: '1' },
  provider: 'openrouter',
  model: 'requested/model',
  credentialKey: 'OPENROUTER_API_KEY',
  baseUrl: null,
  maxTokens: 512,
  leaseTtlSeconds: 120,
  dispatchedAtMs: 1_700_000_000_000,
  unflushedCosts: {},
  pendingToolCalls: [{
    id: '00000000-0000-4000-8000-000000000001',
    name: 'act',
    args: { action_id: EAT.id, reason: 'I eat because I am hungry.', preempt: false },
    label: 'Eat Leftovers',
    decisionUid: 'decision-1',
  }],
  prompt: {
    soul: 'I value calm.', memories: 'I moved here.', recentJournal: '',
    sinceAbsTicks: 0, sinceDecisionId: 0,
  },
  policy: {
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
const aspirationParked = (): AgentState => parked({
  pendingToolCalls: [{
    id: '00000000-0000-4000-8000-000000000001', name: 'set_aspiration',
    args: { aspiration: 'creative' },
    label: 'Creative', decisionUid: 'decision-1', workId: ASPIRATION_WORK_ID,
  }],
})
const lifeActionParked = (): AgentState => parked({
  pendingToolCalls: [{
    id: '00000000-0000-4000-8000-000000000001', name: 'act',
    args: { action_id: CLAIM_REWARD.id, reason: 'I claim the reward.', preempt: false },
    label: CLAIM_REWARD.label, decisionUid: 'decision-1',
  }],
})

interface Harness {
  deps: ResumeDeps
  log: string[]
  recorder: MemoryRecorder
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
  const recorder = new MemoryRecorder()
  const generated: Harness['generated'] = []
  let next: AgentState | null = null
  let decision: OperationalDecision | null = null
  const claim: PendingClaim = {
    requestId: state.requestId,
    userId: state.userId,
    scope: [state.scope.playerId, state.scope.simId],
    controlEpoch: state.controlEpoch,
    token: '01900000-0000-7000-8000-000000000099',
    version: 0,
    receiptKey: '["00000000-0000-4000-8000-000000000001"]',
    current: true,
    state,
  }
  const base: ResumePorts = {
    claimParked: async (_requestId, userId, envelope) => {
      if (userId !== state.userId) return { kind: 'forbidden' }
      const expected = state.pendingToolCalls.map((call) => call.id).sort()
      const received = Object.keys(envelope.results).sort()
      if (expected.length !== received.length
          || expected.some((id, index) => id !== received[index])) {
        return { kind: 'incomplete', expected, received }
      }
      const validated = validateToolResults(state, envelope.results, envelope.idle_state)
      if (!validated.ok) {
        return {
          kind: 'invalid',
          dispatchId: validated.dispatchId,
          toolName: validated.toolName,
        }
      }
      return {
        kind: 'claimed',
        claim,
        envelope: {
          control_epoch: envelope.control_epoch,
          results: validated.results,
          idle_state: envelope.idle_state,
        },
      }
    },
    settleParked: async (_claim, value, outcome, record) => {
      next = value
      decision = record
      return outcome
    },
    releaseParkedClaim: async () => {},
    parkedReceipt: async () => null,
    providerCredential: async () => 'secret',
    recentLife: async () => [],
    lifetimeSpend: async () => '0',
    recentActionIds: async () => [],
    consecutiveSameAction: async () => 0,
    renewLease: async () => true,
    releaseLease: async () => {},
    generate: async (options) => {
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

const idleResult = (context: Record<string, unknown> = {}): ToolResultEnvelope => {
  const worldOverride = typeof context['world'] === 'object'
      && context['world'] !== null && !Array.isArray(context['world'])
    ? context['world'] as Record<string, unknown>
    : {}
  return {
    control_epoch: CONTROL_EPOCH,
    results: {
      '00000000-0000-4000-8000-000000000001': {
        status: 'acted',
      },
    },
    idle_state: {
      available_actions: availableActions([EAT, NAP]),
      sim_context: {
        ...simContext({
          ...context,
          world: { day: null, sim_time: null, abs_ticks: null, ...worldOverride },
        }),
        is_idle: true,
      },
    },
  }
}

const resultWithoutIdleState = (): ToolResultEnvelope => ({
  control_epoch: CONTROL_EPOCH,
  results: {
    '00000000-0000-4000-8000-000000000001': {
      status: 'acted',
    },
  },
  idle_state: null,
})

const lifeActionIdleResult = (): ToolResultEnvelope => {
  const envelope = idleResult()
  envelope.idle_state!.available_actions = availableActions([EAT, NAP], [CLAIM_REWARD])
  return envelope
}

async function settledOutcome(
  requestId: string,
  results: ToolResultEnvelope,
  deps: ResumeDeps,
): Promise<ResumeOutcome> {
  const result = await resumeTurn(requestId, results, deps)
  if (result.kind !== 'settled' && result.kind !== 'replay') {
    throw new Error(`expected settled result, received ${result.kind}`)
  }
  return result.outcome
}

const storedOutcome = (over: Partial<ResumeOutcome> = {}): ResumeOutcome => ({
  request_id: REQUEST_ID,
  reply: '',
  provider: 'drive',
  tool_calls: [],
  decision: 'noop',
  ...over,
})
const firstAct = (outcome: ResumeOutcome) => {
  const call = outcome.tool_calls[0]
  if (call?.name !== 'act') throw new Error('expected act dispatch')
  return call
}

describe('parked state', () => {
  it('round-trips the durable owner, run, dispatch, and policy envelope', () => {
    const state = parked()
    expect(parseAgentState(JSON.stringify(state))).toEqual(state)
  })

  it('rejects malformed state and missing aspiration work', () => {
    expect(parseAgentState('{"requestId":"old"}')).toBeNull()
    expect(parseAgentState('not-json')).toBeNull()
    expect(parseAgentState(null)).toBeNull()
    const state = aspirationParked()
    const call = { ...state.pendingToolCalls[0], workId: undefined }
    expect(agentStateSchema.safeParse({ ...state, pendingToolCalls: [call] }).success).toBe(false)
    expect(agentStateSchema.safeParse({ ...state, captureSessionId: 'capture-session' }).success)
      .toBe(false)
    expect(agentStateSchema.safeParse({ ...state, captureSequence: '0' }).success).toBe(false)
  })
})

describe('result contract', () => {
  it('propagates a claim crash so the route can return a non-ACK error envelope', async () => {
    const h = harness({
      claimParked: async () => { throw new Error('claim database failed') },
    })
    await expect(resumeTurn(REQUEST_ID, idleResult(), h.deps))
      .rejects.toThrow('claim database failed')
    expect(h.recorder.records).toEqual([])
  })

  it.each([
    ['chained', storedOutcome({
      reply: 'I start eating.',
      tool_calls: [{
        id: '00000000-0000-4000-8000-000000000005', name: 'act',
        args: { action_id: EAT.id, reason: 'I eat because I am hungry.', preempt: false },
      }],
      decision: 'act',
    })],
    ['terminal', storedOutcome({ reply: 'Already settled.' })],
  ] as const)('returns a selected %s replay without another operational effect', async (
    _kind, outcome,
  ) => {
    const h = harness({
      claimParked: async () => ({ kind: 'replay', outcome }),
    })

    await expect(resumeTurn(REQUEST_ID, idleResult(), h.deps)).resolves.toEqual({
      kind: 'replay', outcome,
    })
    expect(h.log).toEqual(['claimParked'])
  })

  it('records a busy result, releases the lease, and never calls the model', async () => {
    const h = harness()
    const out = await settledOutcome(REQUEST_ID, resultWithoutIdleState(), h.deps)

    expect(out.tool_calls).toEqual([])
    expect(h.log).toContain('releaseLease')
    expect(h.log).not.toContain('generate')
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

      await expect(resumeTurn(REQUEST_ID, idleResult(), h.deps)).rejects.toBe(failure)

      expect(h.log).toContain(failedPort)
      expect(h.log).toContain('releaseParkedClaim')
      expect(h.log).not.toContain('generate')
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
      settleParked: async () => null,
      parkedReceipt: async () => receipt,
    })
    await expect(resumeTurn(REQUEST_ID, idleResult(), h.deps)).resolves.toEqual({
      kind: 'replay', outcome: receipt,
    })
    expect(h.recorder.records).toEqual([
      expect.objectContaining({ kind: 'llm_call', costUsd: '0.00001' }),
    ])
    expect(h.log).toContain('parkedReceipt')
    expect(h.log).not.toContain('releaseLease')
  })

  it('propagates an unconfirmed settlement throw with billing only', async () => {
    const h = harness({
      settleParked: async () => { throw new Error('settlement connection lost') },
    })
    await expect(resumeTurn(REQUEST_ID, idleResult(), h.deps))
      .rejects.toThrow('settlement connection lost')
    expect(h.recorder.records).toEqual([
      expect.objectContaining({ kind: 'llm_call', costUsd: '0.00001' }),
    ])
    expect(h.log).toContain('releaseParkedClaim')
    expect(h.log).not.toContain('releaseLease')
  })

  it('uses a fresh idle menu and keeps EVENT as the final generation message', async () => {
    const result = idleResult()
    const dynamic = Array.from({ length: 13 }, (_, index) => ({
      ...EAT,
      id: index.toString(16).padStart(64, '0'),
      label: `Resume ${index}`,
      commodities: [],
    }))
    result.idle_state!.available_actions = availableActions(dynamic)
    const h = harness()
    await resumeTurn(REQUEST_ID, result, h.deps)

    expect(h.generated).toHaveLength(1)
    expect(h.generated[0]?.system).toContain('Resume 12')
    expect(h.generated[0]?.actionIds).toContain('c'.padStart(64, '0'))
    const messages = h.generated[0]?.messages ?? []
    expect(messages).toHaveLength(1)
    expect(messages.at(-1)?.content).toContain('EVENT')
    expect(messages.at(-1)?.content).toContain('finished Eat Leftovers')
    expect(h.log.indexOf('renewLease')).toBeLessThan(h.log.indexOf('generate'))
  })

  it('never resumes an aspiration-only confirmation', async () => {
    const settledWork: (string | null)[] = []
    const h = harness({
      settleParked: async (_claim, _next, outcome, _decision, workId) => {
        settledWork.push(workId)
        return outcome
      },
    }, aspirationParked())
    await resumeTurn(REQUEST_ID, resultWithoutIdleState(), h.deps)

    expect(settledWork).toEqual([ASPIRATION_WORK_ID])
    expect(h.log).not.toContain('generate')
    expect(h.log).toContain('releaseLease')
  })

  it('records only the queued action status and resumes from that status', async () => {
    const h = harness({}, lifeActionParked())
    const result = lifeActionIdleResult()
    result.results['00000000-0000-4000-8000-000000000001'] = {
      status: 'acted',
    }

    await resumeTurn(REQUEST_ID, result, h.deps)

    const prompt = h.generated.flatMap((generation) => [
      generation.system,
      ...generation.messages.map((message) => message.content),
    ]).join('\n')
    expect(prompt).toContain(`You finished ${CLAIM_REWARD.label} — what now?`)
  })

  it('rejects fields owned by a different tool result contract', async () => {
    const h = harness({}, aspirationParked())
    const result = resultWithoutIdleState()
    result.results['00000000-0000-4000-8000-000000000001'] = {
      status: 'acted',
      unexpected: true,
    }

    await expect(resumeTurn(REQUEST_ID, result, h.deps)).resolves.toEqual({
      kind: 'invalid',
      dispatchId: '00000000-0000-4000-8000-000000000001',
      toolName: 'set_aspiration',
    })
    expect(h.log).toEqual(['claimParked'])
    expect(h.recorder.records).toEqual([])
  })

})

describe('resumed decisions', () => {
  it('settles pre-generation lease loss through the durable receipt and research journal', async () => {
    const h = harness({ renewLease: async () => false })
    const out = await settledOutcome(REQUEST_ID, idleResult(), h.deps)

    expect(out.tool_calls).toEqual([])
    expect(h.reparked()).toBeNull()
    expect(h.log).not.toContain('generate')
    expect(h.settledDecision()).toMatchObject({
      eventId: `${REQUEST_ID}:1`,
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
          id: 'call_0', name: 'act',
          args: { action_id: NAP.id, reason: 'I want a quick nap because I am tired.' },
        }],
      }),
    })
    const out = await settledOutcome(REQUEST_ID, idleResult(), h.deps)

    expect(out.tool_calls).toEqual([])
    expect(h.reparked()).toBeNull()
    expect(h.log).toContain('generate')
    expect(h.settledDecision()).toMatchObject({
      eventId: `${REQUEST_ID}:1`,
      source: 'no_lease',
      usedLlm: true,
    })
    expect(h.recorder.records.filter((record) =>
      record.kind === 'decision' && record.outcome === 'no_lease')).toHaveLength(1)
  })

  it('re-parks one safe action selected from the fresh menu', async () => {
    const priorDecision = '00000000-0000-4000-8000-000000000010'
    const state = parked({
      policy: { ...parked().policy, budgetUsd: '1.00' },
      unflushedCosts: { [priorDecision]: '0.00002' },
    })
    const observedCosts: Record<string, string>[] = []
    const h = harness({
      lifetimeSpend: async (_scope, costs) => {
        observedCosts.push({ ...costs })
        return '0.00002'
      },
      generate: async () => reply({
        text: 'I want a quick nap because I am tired.',
        toolCalls: [{
          id: '00000000-0000-4000-8000-000000000002', name: 'act',
          args: { action_id: NAP.id, reason: 'I want a quick nap because I am tired.' },
        }],
      }),
    }, state)
    const out = await settledOutcome(REQUEST_ID, idleResult(), h.deps)
    const dispatchId = out.tool_calls[0]?.id

    expect(out.tool_calls).toHaveLength(1)
    expect(firstAct(out).args).toMatchObject({ action_id: NAP.id, preempt: false })
    expect(h.reparked()?.pendingToolCalls[0]?.id).toBe(out.tool_calls[0]?.id)
    expect(dispatchId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(dispatchId).not.toBe('call_0')
    expect(dispatchId).not.toBe('00000000-0000-4000-8000-000000000001')
    expect(h.reparked()?.hop).toBe(1)
    expect(observedCosts).toEqual([{ [priorDecision]: '0.00002' }])
    const reparkedCosts = h.reparked()?.unflushedCosts ?? {}
    expect(reparkedCosts[priorDecision]).toBe('0.00002')
    const added = Object.entries(reparkedCosts)
      .find(([decisionUid]) => decisionUid !== priorDecision)
    expect(added).toEqual([
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      '0.00001',
    ])
    expect(h.log).toContain('renewLease')
    expect(h.log).not.toContain('releaseLease')
    expect(h.settledDecision()).toMatchObject({
      dispatchId: out.tool_calls[0]?.id,
      actionId: NAP.id,
      causedBy: '00000000-0000-4000-8000-000000000001',
    })
  })

  it('does not acknowledge or flush narrative research when re-parking fails', async () => {
    const h = harness({
      settleParked: async () => null,
      generate: async () => reply({
        text: 'I want a quick nap because I am tired.',
        toolCalls: [{
          id: '00000000-0000-4000-8000-000000000002', name: 'act',
          args: { action_id: NAP.id, reason: 'I want a quick nap because I am tired.' },
        }],
      }),
    })
    await expect(resumeTurn(REQUEST_ID, idleResult(), h.deps)).resolves.toEqual({
      kind: 'revoked',
      outcome: storedOutcome(),
    })

    expect(h.log).not.toContain('releaseLease')
    expect(h.log).toContain('releaseParkedClaim')
    expect(h.log).toContain('renewLease')
    expect(h.recorder.records).toEqual([
      expect.objectContaining({ kind: 'llm_call', costUsd: '0.00001' }),
    ])
  })

  it('enforces the neutral idle and parked clock boundaries', () => {
    const nonIdle = idleResult()
    nonIdle.idle_state!.sim_context.is_idle = false as true
    const negativeLiveClock = idleResult()
    negativeLiveClock.idle_state!.sim_context.world.abs_ticks = -1
    expect(toolResultEnvelopeSchema.safeParse(nonIdle).success).toBe(false)
    expect(toolResultEnvelopeSchema.safeParse(negativeLiveClock).success).toBe(false)

    const current = parked()
    for (const clock of [
      { simDay: 7, simHour: 9, absTicks: 500 },
      { simDay: 2, simHour: -1, absTicks: 500 },
      { simDay: 2, simHour: 9, absTicks: -1 },
      { simDay: 2, simHour: 9, absTicks: 0.5 },
      { simDay: 2, simHour: 9, absTicks: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(agentStateSchema.safeParse({
        ...current, record: { ...current.record, clock },
      }).success).toBe(false)
    }
    for (const clock of [
      { simDay: 0, simHour: 0, absTicks: 0 },
      { simDay: 6, simHour: 23, absTicks: Number.MAX_SAFE_INTEGER },
    ]) {
      expect(agentStateSchema.safeParse({
        ...current, record: { ...current.record, clock },
      }).success).toBe(true)
    }
    const lowerResult = idleResult({
      world: { day: 0, sim_time: '00:00', abs_ticks: 0, game_speed: 1 },
    })
    const upperResult = idleResult({
      world: {
        day: 6, sim_time: '23:59', abs_ticks: Number.MAX_SAFE_INTEGER, game_speed: 1,
      },
    })
    expect(toolResultEnvelopeSchema.safeParse(lowerResult).success).toBe(true)
    expect(toolResultEnvelopeSchema.safeParse(upperResult).success).toBe(true)
    expect(validateToolResults(current, lowerResult.results)).toMatchObject({ ok: true })
  })

  it('stops at the hop limit and releases the lease', async () => {
    const h = harness({}, parked({ hop: 4 }))
    h.deps.maxHops = 4
    const out = await settledOutcome(REQUEST_ID, idleResult(), h.deps)
    expect(out.tool_calls).toEqual([])
    expect(h.log).not.toContain('generate')
    expect(h.log).toContain('releaseLease')
  })
})

describe('research recording', () => {
  it('records the exact failed result with its durable dispatch latency', async () => {
    const receivedAtMs = 1_700_000_002_345
    const now = vi.spyOn(Date, 'now').mockReturnValue(receivedAtMs)
    try {
      const h = harness({}, parked({ dispatchedAtMs: 1_700_000_000_000 }))
      await resumeTurn(REQUEST_ID, {
        control_epoch: CONTROL_EPOCH,
        results: {
          '00000000-0000-4000-8000-000000000001': {
            status: 'failed', error: 'action vanished',
          },
        },
        idle_state: null,
      }, h.deps)
      const result = h.recorder.records.find((record): record is ToolCallRecord =>
        record.kind === 'tool_call' && record.phase === 'result')
      expect(result).toMatchObject({
        decisionUid: 'decision-1',
        dispatchId: '00000000-0000-4000-8000-000000000001',
        phase: 'result',
        revision: 0,
        status: 'failed',
        result: { status: 'failed', error: 'action vanished' },
        error: 'action vanished',
        latencyMs: 2_345,
        ts: new Date(receivedAtMs),
      })
      expect(result).not.toHaveProperty('traceIndex')
    } finally {
      now.mockRestore()
    }
  })

  it('stores exact prompt layers, messages, raw response, and served metadata', async () => {
    const h = harness()
    await resumeTurn(REQUEST_ID, idleResult(), h.deps)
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
          args: { action_id: NAP.id, reason: 'I take a quick nap.' },
        }],
      }),
    })
    const resumedAtMs = 1_700_000_003_000
    const now = vi.spyOn(Date, 'now').mockReturnValue(resumedAtMs)
    try {
      await resumeTurn(REQUEST_ID, idleResult({
        needs: { hunger: 60, energy: 40 },
        world: { abs_ticks: 900, day: 6, sim_time: '17:30', game_speed: 1 },
      }), h.deps)
    } finally {
      now.mockRestore()
    }

    const liveClock = { absTicks: 900, simDay: 6, simHour: 17 }
    expect(recentLifeUpperBound).toBe(900)
    expect(h.recorder.records.find((record) =>
      record.kind === 'tool_call' && record.phase === 'result')?.clock).toEqual(liveClock)
    expect(h.recorder.records.find((record) => record.kind === 'event')?.clock).toEqual(liveClock)
    expect(h.recorder.records.find((record) => record.kind === 'decision')?.clock).toEqual(liveClock)
    expect(h.settledDecision()).toMatchObject({ absTicks: 900, simDay: 6, simHour: 17 })
    expect(h.reparked()?.record.clock).toEqual(liveClock)
    expect(h.reparked()?.dispatchedAtMs).toBe(resumedAtMs)
  })

  it('falls back only explicit null live-clock fields to the parked clock', async () => {
    const h = harness()
    await resumeTurn(REQUEST_ID, idleResult({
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

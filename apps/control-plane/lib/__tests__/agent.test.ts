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
import type { DecisionRecord as OperationalDecision } from '../../../../packages/db/index'
import { createRequestDeadline } from '../request-deadline'
import {
  CAPTURE_SEQUENCE,
  CAPTURE_SESSION_ID,
  CLAIM_REWARD,
  EAT,
  NAP,
  actCall,
  availableActions,
  simContext,
} from './game-event.fixture'
import { reply } from './llm.fixture'

const REQUEST_ID = '00000000-0000-4000-8000-000000000401'
const CONTROL_EPOCH = 7
const RUN_ID = '00000000-0000-4000-8000-0000000000aa'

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
  pendingToolCalls: [{
    id: '00000000-0000-4000-8000-000000000001',
    name: 'act',
    args: { action_id: EAT.id, reason: 'I eat because I am hungry.', preempt: false },
    label: 'Eat Leftovers',
  }],
  prompt: {
    soul: 'I value calm.', memories: 'I moved here.',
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
  // The run this turn started under: a resumed decision must land in it, not in a newer one.
  record: {
    clock: { simDay: 2, simHour: 9, absTicks: 500 },
    runId: RUN_ID,
  },
  hop: 0,
  ...over,
})

const ASPIRATION_JOB_ID = '00000000-0000-4000-8000-000000000004'
const aspirationParked = (): AgentState => parked({
  pendingToolCalls: [{
    id: '00000000-0000-4000-8000-000000000001', name: 'set_aspiration',
    args: { aspiration: 'creative' },
    label: 'Creative', jobId: ASPIRATION_JOB_ID,
  }],
})
const lifeActionParked = (): AgentState => parked({
  pendingToolCalls: [{
    id: '00000000-0000-4000-8000-000000000001', name: 'act',
    args: { action_id: CLAIM_REWARD.id, reason: 'I claim the reward.', preempt: false },
    label: CLAIM_REWARD.label,
  }],
})

interface Harness {
  deps: ResumeDeps
  log: string[]
  generated: {
    system: string
    messages: { role: string; content: string }[]
    hasTools: boolean
    offered: string[]
    tools?: unknown
    runId: string
  }[]
  attempts: () => readonly string[]
  reparked: () => AgentState | null
  settledDecision: () => OperationalDecision | null
}

function harness(
  overrides: Partial<ResumePorts> = {},
  state: AgentState = parked(),
): Harness {
  const log: string[] = []
  const generated: Harness['generated'] = []
  let next: AgentState | null = null
  let decision: OperationalDecision | null = null
  let attemptIds: readonly string[] = []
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
    settleParked: async (_claim, value, outcome, record, ids) => {
      next = value
      decision = record
      attemptIds = ids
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
        tools: options.tools,
        offered: ((Array.isArray(options.tools) ? options.tools : []) as {
          parameters: { properties: { doing?: { enum?: string[] } } }
        }[]).flatMap((tool) => tool.parameters.properties.doing?.enum ?? []),
        runId: options.runId,
      })
      // Every physical attempt is admitted before the request and attributed at settlement.
      options.onAttempt?.('1')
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
      tenant: { userId: 'user-1' },
      deadline: createRequestDeadline(60_000),
    },
    log,
    generated,
    attempts: () => attemptIds,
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
  envelope.idle_state!.available_actions = availableActions([EAT, NAP, CLAIM_REWARD])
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

  it('rejects malformed state and an aspiration call with no job to settle', () => {
    expect(parseAgentState('{"requestId":"old"}')).toBeNull()
    expect(parseAgentState('not-json')).toBeNull()
    expect(parseAgentState(null)).toBeNull()
    const state = aspirationParked()
    const call = { ...state.pendingToolCalls[0], jobId: undefined }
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
    expect(h.settledDecision()).toBeNull()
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
    },
  )

  it('replays an exact receipt after an ambiguous settlement miss', async () => {
    const receipt = storedOutcome({ reply: 'Already settled.' })
    const h = harness({
      settleParked: async () => null,
      parkedReceipt: async () => receipt,
    })
    await expect(resumeTurn(REQUEST_ID, idleResult(), h.deps)).resolves.toEqual({
      kind: 'replay', outcome: receipt,
    })
    // The physical attempt is already its own committed row — the settlement it could not
    // attribute leaves it with a NULL decision, which is meaningful and never load-bearing.
    expect(h.log).toContain('generate')
    expect(h.log).toContain('parkedReceipt')
    expect(h.log).not.toContain('releaseLease')
  })

  it('propagates an unconfirmed settlement throw', async () => {
    const h = harness({
      settleParked: async () => { throw new Error('settlement connection lost') },
    })
    await expect(resumeTurn(REQUEST_ID, idleResult(), h.deps))
      .rejects.toThrow('settlement connection lost')
    expect(h.log).toContain('generate')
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
    // Offered as the enum that fresh menu built — one value each, and the 13th is on it.
    expect(h.generated[0]?.offered).toHaveLength(13)
    expect(h.generated[0]?.offered).toContain(
      actCall(h.generated[0]!, 'Resume 12', 'I resume.').args.doing,
    )
    // The resumed call is evidence for the run the turn STARTED under, never a newer one.
    expect(h.generated[0]?.runId).toBe(RUN_ID)
    const messages = h.generated[0]?.messages ?? []
    expect(messages).toHaveLength(1)
    expect(messages.at(-1)?.role).toBe('user')
    // The event is the last thing said, with no banner over it.
    expect(messages.at(-1)?.content).toContain('finished Eat Leftovers')
    expect(messages.at(-1)?.content.trimEnd().endsWith('finished Eat Leftovers — what now?'))
      .toBe(true)
    expect(h.log.indexOf('renewLease')).toBeLessThan(h.log.indexOf('generate'))
  })

  it('never resumes an aspiration-only confirmation', async () => {
    const h = harness({}, aspirationParked())
    await resumeTurn(REQUEST_ID, resultWithoutIdleState(), h.deps)

    expect(h.log).toContain('settleParked')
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
  })
})

describe('resumed decisions', () => {
  it('settles pre-generation lease loss as a refusal the Sim never lived', async () => {
    const h = harness({ renewLease: async () => false })
    const out = await settledOutcome(REQUEST_ID, idleResult(), h.deps)

    expect(out.tool_calls).toEqual([])
    expect(h.reparked()).toBeNull()
    expect(h.log).not.toContain('generate')
    // `no_lease` is one of the server's own refusals: it gets a row, and it paces nothing.
    expect(h.settledDecision()).toMatchObject({ outcome: 'no_lease' })
  })

  it('settles pre-dispatch lease loss without returning or re-parking the model action', async () => {
    let renewals = 0
    const h = harness({
      renewLease: async () => { renewals += 1; return renewals === 1 },
      generate: async (options) => {
        options.onAttempt?.('1')
        return reply({
          text: 'I want a quick nap because I am tired.',
          toolCalls: [{
            id: 'call_0',
            ...actCall(options, NAP.label, 'I want a quick nap because I am tired.'),
          }],
        })
      },
    })
    const out = await settledOutcome(REQUEST_ID, idleResult(), h.deps)

    expect(out.tool_calls).toEqual([])
    expect(h.reparked()).toBeNull()
    expect(h.log).toContain('generate')
    expect(h.settledDecision()).toMatchObject({ outcome: 'no_lease' })
    // The attempt was already paid for, so it is still attributed to the refusal's decision.
    expect(h.attempts()).toEqual(['1'])
  })

  it('re-parks one safe action selected from the fresh menu', async () => {
    const state = parked({ policy: { ...parked().policy, budgetUsd: '1.00' } })
    const h = harness({
      lifetimeSpend: async () => '0.00002',
      generate: async (options) => {
        options.onAttempt?.('7')
        return reply({
          text: 'I want a quick nap because I am tired.',
          toolCalls: [{
            id: '00000000-0000-4000-8000-000000000002',
            ...actCall(options, NAP.label, 'I want a quick nap because I am tired.'),
          }],
        })
      },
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
    // The budget gate sums `llm_call.cost_usd` over the SIM, so there is nothing carried in the
    // parked state to reconcile — and therefore nothing that can be lost or double-counted.
    expect(h.reparked()).not.toHaveProperty('unflushedCosts')
    expect(h.attempts()).toEqual(['7'])
    expect(h.log).toContain('renewLease')
    expect(h.log).not.toContain('releaseLease')
    expect(h.settledDecision()).toMatchObject({
      outcome: 'act',
      dispatchId: out.tool_calls[0]?.id,
      actionId: NAP.id,
      causedBy: '00000000-0000-4000-8000-000000000001',
    })
  })

  it('resumes a drill-down straight away: an opened pick generates the next hop, tempo-free', async () => {
    // The §2 sub-menu case: the pick dispatched nothing, so the leaves come back as the pick's
    // own result and the agent decides again at once. Tempo paces raw events at the ingress gate
    // (§6 gate 4); the resume path has no tempo port at all, and this canary proves nothing in
    // the chain reads the pacing clock. A hop skips tempo and ONLY tempo — budget, deadline,
    // lease and the hop bound all still run right here.
    const tempoClock = vi.fn(async () => 0)
    const h = harness({
      ticksSinceLastDecision: tempoClock,
      generate: async (options) => {
        options.onAttempt?.('1')
        return reply({
          text: 'I pick the leaf.',
          toolCalls: [{
            id: '00000000-0000-4000-8000-000000000002',
            ...actCall(options, NAP.label, 'I pick the leaf.'),
          }],
        })
      },
    } as Partial<ResumePorts>)
    const result = idleResult()
    result.results['00000000-0000-4000-8000-000000000001'] = { status: 'opened' }

    const out = await settledOutcome(REQUEST_ID, result, h.deps)

    expect(firstAct(out).args).toMatchObject({ action_id: NAP.id })
    expect(h.reparked()?.hop).toBe(1)
    expect(tempoClock).not.toHaveBeenCalled()
    expect(h.log).not.toContain('ticksSinceLastDecision')
    // Every hop still pays its way through the same generation admission as hop 0.
    expect(h.log.indexOf('renewLease')).toBeLessThan(h.log.indexOf('generate'))
    expect(h.attempts()).toEqual(['1'])
  })

  it('does not acknowledge the turn when re-parking fails', async () => {
    const h = harness({
      settleParked: async () => null,
      generate: async (options) => {
        options.onAttempt?.('1')
        return reply({
          text: 'I want a quick nap because I am tired.',
          toolCalls: [{
            id: '00000000-0000-4000-8000-000000000002',
            ...actCall(options, NAP.label, 'I want a quick nap because I am tired.'),
          }],
        })
      },
    })
    await expect(resumeTurn(REQUEST_ID, idleResult(), h.deps)).resolves.toEqual({
      kind: 'revoked',
      outcome: storedOutcome(),
    })

    expect(h.log).not.toContain('releaseLease')
    expect(h.log).toContain('releaseParkedClaim')
    expect(h.log).toContain('renewLease')
  })

  it('enforces the live-context and parked clock boundaries', () => {
    // A BUSY live context is valid on purpose: a pick that dispatched nothing (a drill-down, an
    // instant or failed action) leaves the Sim free to choose again while an earlier action still
    // runs — and that busy context is exactly what tells the resumed act to preempt.
    const busy = idleResult()
    busy.idle_state!.sim_context.is_idle = false
    const negativeLiveClock = idleResult()
    negativeLiveClock.idle_state!.sim_context.world.abs_ticks = -1
    expect(toolResultEnvelopeSchema.safeParse(busy).success).toBe(true)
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
    // hop 4 IS the limit (MAX_TOOL_HOPS), so no override is needed to reach it.
    const h = harness({}, parked({ hop: 4 }))
    const out = await settledOutcome(REQUEST_ID, idleResult(), h.deps)
    expect(out.tool_calls).toEqual([])
    expect(h.log).not.toContain('generate')
    expect(h.log).toContain('releaseLease')
  })
})

describe('the record one resume writes', () => {
  it('threads one fresh result clock through the decision and the parked continuation', async () => {
    let recentLifeUpperBound: number | undefined
    const h = harness({
      recentLife: async (_scope, options) => {
        recentLifeUpperBound = options.upToAbsTicks ?? undefined
        return []
      },
      generate: async (options) => {
        options.onAttempt?.('1')
        return reply({
          text: 'I take a quick nap.',
          toolCalls: [{
            id: '00000000-0000-4000-8000-000000000004',
            ...actCall(options, NAP.label, 'I take a quick nap.'),
          }],
        })
      },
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

    expect(recentLifeUpperBound).toBe(900)
    expect(h.settledDecision()).toMatchObject({ absTicks: 900, simDay: 6, simHour: 17 })
    expect(h.reparked()?.record.clock).toEqual({ absTicks: 900, simDay: 6, simHour: 17 })
    expect(h.reparked()?.dispatchedAtMs).toBe(resumedAtMs)
  })

  it('falls back only explicit null live-clock fields to the parked clock', async () => {
    const h = harness()
    await resumeTurn(REQUEST_ID, idleResult({
      needs: { hunger: 60 },
      world: { abs_ticks: null, day: 5, sim_time: null, game_speed: 1 },
    }), h.deps)

    expect(h.settledDecision()).toMatchObject({ absTicks: 500, simDay: 5, simHour: 9 })
  })

  it('records the executor status the game reported, as the settled decision', async () => {
    const h = harness()
    await resumeTurn(REQUEST_ID, {
      control_epoch: CONTROL_EPOCH,
      results: {
        '00000000-0000-4000-8000-000000000001': {
          status: 'failed', error: 'action vanished',
        },
      },
      idle_state: null,
    }, h.deps)

    // A busy body settles the turn without a fresh decision — the dispatch's own status was
    // written onto its `decision` row by `claimParkedTurn`, in the same statement that claimed it.
    expect(h.settledDecision()).toBeNull()
    expect(h.log).toContain('settleParked')
    expect(h.log).not.toContain('generate')
  })
})

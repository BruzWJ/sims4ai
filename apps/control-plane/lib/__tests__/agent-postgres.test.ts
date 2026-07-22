import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import {
  claimIngress,
  prepareSchedules,
  reserveScheduledWork,
  scopeKey,
  type Db,
} from '../../../../packages/db/index'
import {
  agentStateSchema,
  claimParkedTurn,
  parkTurn,
  settleParkedTurn,
  type AgentState,
  type ResumeOutcome,
} from '../agent'
import { registerSim } from '../control'
import { testDbUrl } from './test-db'

const url = testDbUrl()
const describeDb = url ? describe : describe.skip

describeDb('durable pending turns (postgres)', () => {
  const client = postgres(url ?? '', { max: 4 })
  const db = drizzle(client) as Db
  const prefix = `pending-${process.pid}-${Date.now()}`
  const requestIds = new Set<string>()

  const state = (requestId: string, toolId = '00000000-0000-4000-8000-000000000001'): AgentState => agentStateSchema.parse({
    requestId,
    userId: `${prefix}-user`,
    scope: { playerId: `${prefix}-player`, simId: 'sim-1' },
    trigger: 'queue_idle',
    provider: 'openrouter',
    model: 'model-a',
    credentialKey: 'OPENROUTER_API_KEY',
    baseUrl: null,
    maxTokens: 512,
    leaseTtlSeconds: 120,
    pendingToolCalls: [{
      id: toolId,
      name: 'act',
      args: { action_id: 'eat', reason: 'I eat because I am hungry.', preempt: false },
      label: 'Eat Leftovers',
      decisionUid: 'decision-1',
    }],
    resumeAfterResult: true,
    prompt: { soul: '', memories: '', recentJournal: '', sinceAbsTicks: 0, sinceDecisionId: 0 },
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
      decisionUid: randomUUID(),
      sessionId: null,
      clock: { simDay: 1, simHour: 8, absTicks: 100 },
      runIdentity: {
        provider: 'openrouter', model: 'model-a', configDigest: 'digest-a', params: {},
        codeVersion: null,
      },
    },
    hop: 0,
  })

  const parked = async (): Promise<AgentState> => {
    const requestId = `${prefix}-${randomUUID()}`
    requestIds.add(requestId)
    const value = state(requestId)
    expect(await parkTurn(db, value)).toBe(true)
    return value
  }

  const actedResult = (toolId = '00000000-0000-4000-8000-000000000001') => ({
    [toolId]: { status: 'acted', action_id: 'eat', label: 'Eat Leftovers' },
  })

  const outcomeFor = (
    claim: Extract<Awaited<ReturnType<typeof claimParkedTurn>>, { kind: 'claimed' }>['claim'],
    over: Partial<ResumeOutcome> = {},
  ): ResumeOutcome => ({
    reply: '',
    provider: 'drive',
    toolCalls: [],
    decision: 'noop',
    settlementReceipt: {
      receiptId: randomUUID(),
      requestId: claim.requestId,
      resultFingerprint: claim.resultKey,
      dispatchIds: claim.state.pendingToolCalls.map((call) => call.id).sort(),
    },
    ...over,
  })

  afterEach(async () => {
    if (requestIds.size > 0) {
      const ids = [...requestIds].map((id) => sql`${id}`)
      await db.execute(sql`
        DELETE FROM sim.pending WHERE request_id IN (${sql.join(ids, sql`, `)})`)
    }
    await db.execute(sql`DELETE FROM sim.ingress_receipt WHERE user_id = ${`${prefix}-user`}`)
    await db.execute(sql`DELETE FROM sim.scheduled_work WHERE player_id = ${`${prefix}-player`}`)
    await db.execute(sql`
      DELETE FROM sim.decision_log
      WHERE scope LIKE ${`${prefix}-player\u001F%`}
        OR scope LIKE ${`collision:${prefix}%`}`)
    await db.execute(sql`DELETE FROM sim.config WHERE player_id = ${`${prefix}-player`}`)
    requestIds.clear()
  })

  afterAll(async () => {
    await client.end()
  })

  it('parks pending state and its operational journal idempotently in one transaction', async () => {
    const requestId = `${prefix}-${randomUUID()}`
    requestIds.add(requestId)
    const current = state(requestId)
    const decision = {
      eventId: requestId,
      source: 'act',
      idempotencyKey: `turn:${requestId}`,
      trigger: 'queue_idle',
      dispatchId: '00000000-0000-4000-8000-000000000001',
      actionHash: 'eat',
      actionLabel: 'Eat Leftovers',
      usedLlm: true,
      absTicks: 100,
    }

    expect(await parkTurn(db, current, [decision])).toBe(true)
    expect(await parkTurn(db, current, [decision])).toBe(true)

    const pending = await db.execute(sql`
      SELECT state_json FROM sim.pending WHERE request_id = ${requestId}`)
    const journals = await db.execute(sql`
      SELECT source, idempotency_key, dispatch_id
      FROM sim.decision_log
      WHERE scope = ${scopeKey([current.scope.playerId, current.scope.simId])}
        AND idempotency_key = ${decision.idempotencyKey}`)
    expect(pending).toHaveLength(1)
    expect(journals).toEqual([expect.objectContaining({
      source: 'act',
      idempotency_key: decision.idempotencyKey,
      dispatch_id: '00000000-0000-4000-8000-000000000001',
    })])
  })

  it('rolls back a new pending turn when a server dispatch UUID is repeated globally', async () => {
    const dispatchId = '00000000-0000-4000-8000-000000000001'
    const firstId = `${prefix}-${randomUUID()}`
    const secondId = `${prefix}-${randomUUID()}`
    requestIds.add(firstId)
    requestIds.add(secondId)
    const first = state(firstId, dispatchId)
    const second = state(secondId, dispatchId)

    expect(await parkTurn(db, first, [{
      eventId: firstId,
      source: 'act',
      idempotencyKey: `turn:${firstId}`,
      dispatchId,
      usedLlm: true,
    }])).toBe(true)
    expect(await parkTurn(db, second, [{
      eventId: secondId,
      source: 'act',
      idempotencyKey: `turn:${secondId}`,
      dispatchId,
      usedLlm: true,
    }])).toBe(false)

    const pending = await db.execute(sql`
      SELECT request_id FROM sim.pending WHERE request_id IN (${firstId}, ${secondId}) ORDER BY request_id`
    ) as { request_id: string }[]
    expect(pending).toEqual([{ request_id: firstId }])
  })

  it('atomically parks a staged aspiration with its soul boundary and exact ingress replay', async () => {
    const playerId = `${prefix}-player`
    const simId = `soul-${randomUUID()}`
    const soulScope = [playerId, simId] as const
    const requestId = `${prefix}-${randomUUID()}`
    const dispatchId = randomUUID()
    requestIds.add(requestId)
    await registerSim(db, `${prefix}-user`, { playerId, simId })
    await prepareSchedules(db, soulScope, 0, 100, 3)
    const due = await reserveScheduledWork(db, soulScope, 2_160_000, {
      memoryIntervalTicks: 2_160_000,
      soulIntervalTicks: 2_160_000,
      observedStage: 3,
      claimOwner: requestId,
      claimTtlSeconds: 60,
      aspirationStage: 3,
    })
    expect(due.soul).not.toBeNull()

    const current = agentStateSchema.parse({
      ...state(requestId, dispatchId),
      scope: { playerId, simId },
      pendingToolCalls: [{
        id: dispatchId,
        name: 'set_aspiration',
        args: { aspiration: 'creative' },
        label: 'Choose aspiration: Creative',
        decisionUid: 'decision-2',
      }],
      resumeAfterResult: false,
      prompt: {
        soul: 'I want to make beautiful things.',
        memories: '',
        recentJournal: '',
        sinceAbsTicks: 0,
        sinceDecisionId: 0,
      },
    })
    const ingressIdentity = {
      kind: 'event' as const,
      userId: `${prefix}-user`,
      playerId,
      simId,
      requestId,
      requestHash: 'a'.repeat(64),
    }
    const ingress = await claimIngress(db, ingressIdentity)
    expect(ingress.kind).toBe('claimed')
    if (ingress.kind !== 'claimed' || due.soul === null) return
    const response = {
      responseText: JSON.stringify({
        request_id: requestId,
        decision: 'noop',
        provider: 'openrouter',
        reply: '',
        tool_calls: current.pendingToolCalls,
      }),
      status: 200,
      provider: 'openrouter',
    }
    const decision = {
      eventId: requestId,
      dispatchId,
      source: 'reflection_aspiration',
      idempotencyKey: `schedule:${due.soul.workId}:${due.soul.phase}:${dispatchId}`,
      trigger: 'reflect',
      actionHash: 'creative',
      actionLabel: 'Choose aspiration: Creative',
      usedLlm: true,
    }
    const soulWork = {
      scope: soulScope,
      reservation: due.soul,
      soul: 'I want to make beautiful things.',
    }

    // Force a failure after the soul update and pending insert have run. PostgreSQL must roll the
    // whole unit back so the exact staged UUID/state can be retried without another generation.
    await db.execute(sql`
      INSERT INTO sim.decision_log (scope, dispatch_id, source, ts)
      VALUES (${`collision:${prefix}`}, ${dispatchId}, 'collision', 1)`)
    expect(await parkTurn(
      db, current, [decision], { claim: ingress.claim, response }, soulWork,
    )).toBe(false)

    const rolledBackConfig = await db.execute(sql`
      SELECT soul, soul_reflection_period FROM sim.config
      WHERE player_id = ${playerId} AND sim_id = ${simId}`)
    const rolledBackSchedule = await db.execute(sql`
      SELECT state, claim_token FROM sim.scheduled_work WHERE work_id = ${due.soul.workId}`)
    const rolledBackPending = await db.execute(sql`
      SELECT request_id FROM sim.pending WHERE request_id = ${requestId}`)
    expect(rolledBackConfig[0]).toMatchObject({ soul: null, soul_reflection_period: 0 })
    expect(rolledBackSchedule[0]).toMatchObject({
      state: 'pending', claim_token: due.soul.claimToken,
    })
    expect(rolledBackPending).toEqual([])
    await expect(claimIngress(db, ingressIdentity)).resolves.toMatchObject({ kind: 'busy' })

    await db.execute(sql`
      DELETE FROM sim.decision_log WHERE scope = ${`collision:${prefix}`}`)
    expect(await parkTurn(
      db, current, [decision], { claim: ingress.claim, response }, soulWork,
    )).toBe(true)

    const committedConfig = await db.execute(sql`
      SELECT soul, soul_reflection_period, soul_reflection_at_ticks FROM sim.config
      WHERE player_id = ${playerId} AND sim_id = ${simId}`)
    const committedSchedule = await db.execute(sql`
      SELECT state FROM sim.scheduled_work WHERE work_id = ${due.soul.workId}`)
    const committedPending = await db.execute(sql`
      SELECT state_json FROM sim.pending WHERE request_id = ${requestId}`) as {
      state_json: string
    }[]
    expect(committedConfig[0]).toMatchObject({
      soul: 'I want to make beautiful things.',
      soul_reflection_period: 1,
      soul_reflection_at_ticks: String(2_160_000),
    })
    expect(committedSchedule[0]).toMatchObject({ state: 'completed' })
    expect(JSON.parse(committedPending[0]!.state_json).pendingToolCalls[0].id).toBe(dispatchId)
    await expect(claimIngress(db, ingressIdentity)).resolves.toEqual({
      kind: 'replay', response,
    })
  })

  it('does not claim or consume a partial result envelope', async () => {
    const current = await parked()

    expect(await claimParkedTurn(db, current.requestId, current.userId, {})).toEqual({
      kind: 'incomplete',
      expected: ['00000000-0000-4000-8000-000000000001'],
      received: [],
    })

    const rows = await db.execute(sql`
      SELECT state_json, claim_token FROM sim.pending WHERE request_id = ${current.requestId}`) as {
      state_json: string | null
      claim_token: string | null
    }[]
    expect(rows[0]?.state_json).not.toBeNull()
    expect(rows[0]?.claim_token).toBeNull()
  })

  it('does not claim or consume a result outside the pending tool contract', async () => {
    const current = await parked()

    expect(await claimParkedTurn(db, current.requestId, current.userId, {
      '00000000-0000-4000-8000-000000000001': { status: 'acted' },
    })).toEqual({
      kind: 'invalid',
      dispatchId: '00000000-0000-4000-8000-000000000001',
      toolName: 'act',
    })

    const rows = await db.execute(sql`
      SELECT state_json, claim_token FROM sim.pending WHERE request_id = ${current.requestId}`) as {
      state_json: string | null
      claim_token: string | null
    }[]
    expect(rows[0]?.state_json).not.toBeNull()
    expect(rows[0]?.claim_token).toBeNull()
  })

  it('allows only one concurrent worker to own a result', async () => {
    const current = await parked()
    const result = actedResult()

    const claims = await Promise.all([
      claimParkedTurn(db, current.requestId, current.userId, result),
      claimParkedTurn(db, current.requestId, current.userId, result),
    ])

    expect(claims.filter((item) => item.kind === 'claimed')).toHaveLength(1)
    expect(claims.filter((item) => item.kind === 'busy')).toHaveLength(1)
  })

  it('writes neither a receipt nor a decision when the settlement CAS is stale', async () => {
    const current = await parked()
    const claimed = await claimParkedTurn(
      db, current.requestId, current.userId, actedResult(),
    )
    expect(claimed.kind).toBe('claimed')
    if (claimed.kind !== 'claimed') return

    expect(await settleParkedTurn(
      db,
      { ...claimed.claim, version: claimed.claim.version + 1 },
      null,
      outcomeFor(claimed.claim, {
        reply: 'I settle in.',
        provider: 'openrouter',
      }),
      {
        eventId: `${current.requestId}:1`,
        trigger: 'action_result',
        description: 'I settle in.',
        usedLlm: true,
        causedBy: '00000000-0000-4000-8000-000000000001',
        absTicks: 100,
      },
    )).toBe(false)

    const pending = await db.execute(sql`
      SELECT state_json, receipts_json, completed_at
      FROM sim.pending WHERE request_id = ${current.requestId}`) as {
      state_json: string | null
      receipts_json: string
      completed_at: number | null
    }[]
    expect(pending[0]?.state_json).not.toBeNull()
    expect(JSON.parse(pending[0]?.receipts_json ?? '{}')).toEqual({})
    expect(pending[0]?.completed_at).toBeNull()
    const decisions = await db.execute(sql`
      SELECT 1 FROM sim.decision_log
      WHERE scope = ${scopeKey([current.scope.playerId, current.scope.simId])}`)
    expect(decisions).toHaveLength(0)
  })

  it('atomically advances hops and replays every settled response by canonical result content', async () => {
    const current = await parked()
    const firstResult = {
      '00000000-0000-4000-8000-000000000001': {
        status: 'acted', action_id: 'eat', label: 'Eat Leftovers',
      },
    }
    const first = await claimParkedTurn(db, current.requestId, current.userId, firstResult)
    expect(first.kind).toBe('claimed')
    if (first.kind !== 'claimed') return

    const next = state(current.requestId, '00000000-0000-4000-8000-000000000002')
    const firstOutcome = outcomeFor(first.claim, {
      reply: 'I choose what comes next.',
      provider: 'openrouter',
      toolCalls: [{
        id: '00000000-0000-4000-8000-000000000002',
        name: 'act',
        args: { action_id: 'nap', reason: 'I nap because I am tired.', preempt: false },
      }],
      decision: 'act',
    })
    expect(await settleParkedTurn(db, first.claim, next, firstOutcome, {
      eventId: `${current.requestId}:1`,
      dispatchId: '00000000-0000-4000-8000-000000000002',
      trigger: 'action_result',
      actionHash: 'nap',
      actionLabel: 'Nap',
      usedLlm: true,
      causedBy: '00000000-0000-4000-8000-000000000001',
      absTicks: 100,
    })).toBe(true)

    const replay = await claimParkedTurn(db, current.requestId, current.userId, {
      '00000000-0000-4000-8000-000000000001': {
        label: 'Eat Leftovers', action_id: 'eat', status: 'acted',
      },
    })
    expect(replay).toEqual({ kind: 'replay', outcome: firstOutcome })
    expect(await claimParkedTurn(db, current.requestId, current.userId, {})).toEqual({
      kind: 'incomplete',
      expected: ['00000000-0000-4000-8000-000000000002'],
      received: [],
    })

    const second = await claimParkedTurn(
      db, current.requestId, current.userId,
      actedResult('00000000-0000-4000-8000-000000000002'),
    )
    expect(second.kind).toBe('claimed')
    if (second.kind !== 'claimed') return
    const finalOutcome = outcomeFor(second.claim, {
      reply: 'I settle in.',
    })
    expect(await settleParkedTurn(db, second.claim, null, finalOutcome, {
      eventId: `${current.requestId}:2`,
      trigger: 'action_result',
      description: 'I settle in.',
      usedLlm: true,
      causedBy: '00000000-0000-4000-8000-000000000002',
      absTicks: 100,
    })).toBe(true)
    await expect(claimParkedTurn(
      db, current.requestId, current.userId,
      actedResult('00000000-0000-4000-8000-000000000002'),
    )).resolves.toEqual({ kind: 'replay', outcome: finalOutcome })

    const rows = await db.execute(sql`
      SELECT state_json, completed_at, receipts_json
      FROM sim.pending WHERE request_id = ${current.requestId}`) as {
      state_json: string | null
      completed_at: number | null
      receipts_json: string
    }[]
    expect(rows[0]?.state_json).toBeNull()
    expect(Object.keys(JSON.parse(rows[0]?.receipts_json ?? '{}'))).toHaveLength(2)
    expect(rows[0]?.completed_at).not.toBeNull()
    const journals = await db.execute(sql`
      SELECT dispatch_id, idempotency_key, caused_by
      FROM sim.decision_log
      WHERE scope = ${scopeKey([current.scope.playerId, current.scope.simId])}
      ORDER BY id`) as { dispatch_id: string | null; idempotency_key: string; caused_by: string }[]
    expect(journals).toHaveLength(2)
    expect(journals[0]).toMatchObject({ dispatch_id: '00000000-0000-4000-8000-000000000002', caused_by: '00000000-0000-4000-8000-000000000001' })
  })
})

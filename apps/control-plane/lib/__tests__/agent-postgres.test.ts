import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import {
  commitStageWork,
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
    provider: 'openrouter',
    model: 'model-a',
    credentialKey: 'OPENROUTER_API_KEY',
    baseUrl: null,
    maxTokens: 512,
    leaseTtlSeconds: 120,
    activeRequestSpend: {},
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
      sessionId: null,
      clock: { simDay: 1, simHour: 8, absTicks: 100 },
      runIdentity: {
        provider: 'openrouter', model: 'model-a', configDigest: 'd'.repeat(64), params: {},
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
  const ownResult = async (current: AgentState, result: Record<string, unknown>) => {
    const claimed = await claimParkedTurn(db, current.requestId, current.userId, result)
    expect(claimed.kind).toBe('claimed')
    if (claimed.kind !== 'claimed') throw new Error('expected pending result claim')
    return claimed
  }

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

  it.each([false, true])('serializes aspiration settlement with rewind (rewound first: %s)', async (rewindBeforeResult) => {
    const playerId = `${prefix}-player`
    const simId = `soul-${randomUUID()}`
    const soulScope = [playerId, simId] as const
    const requestId = `${prefix}-${randomUUID()}`
    const dispatchId = randomUUID()
    const period = 2_160_000
    requestIds.add(requestId)
    await registerSim(db, `${prefix}-user`, { playerId, simId })
    await prepareSchedules(db, soulScope, 0, 100, 2)
    const reserve = (ticks: number, stage: number, owner: string) => reserveScheduledWork(
      db, soulScope, ticks, {
        memoryIntervalTicks: period, soulIntervalTicks: 10 * period, observedStage: stage,
        claimOwner: owner, claimTtlSeconds: 60, aspirationStage: 3,
      },
    )
    await reserve(0, 2, `${requestId}-seed`)
    await prepareSchedules(db, soulScope, period, 200, 3)
    const transition = await reserve(period, 3, requestId)
    if (transition.stage === null) throw new Error('expected teen stage work')
    const stage = transition.stage
    expect(await commitStageWork(db, soulScope, stage, null)).toBe(true)
    const due = await reserve(period, 3, requestId)
    if (due.soul === null) throw new Error('expected teen soul work')
    const { soul } = due
    expect(soul.dependsOnWorkId).toBe(stage.workId)

    const current = agentStateSchema.parse({
      ...state(requestId, dispatchId),
      scope: { playerId, simId },
      pendingToolCalls: [{
        id: dispatchId,
        name: 'set_aspiration',
        args: { aspiration: 'creative' },
        label: 'Choose aspiration: Creative',
        decisionUid: 'decision-2',
        workId: soul.workId,
      }],
      resumeAfterResult: false,
    })
    const decision = { dispatchId }
    const soulWork = {
      scope: soulScope,
      reservation: soul,
      soul: 'I want to make beautiful things.',
    }
    const postcondition = () => db.execute(sql`
      SELECT config.soul, work.state, work.claim_token, pending.user_id,
        pending.request_id IS NOT NULL AS has_pending
      FROM sim.config AS config
      JOIN sim.scheduled_work AS work ON work.work_id = ${soul.workId}
      LEFT JOIN sim.pending AS pending ON pending.request_id = ${requestId}
      WHERE config.player_id = ${playerId} AND config.sim_id = ${simId}`)

    // A request ID owned by another scope must abort the soul update as well as the pending write.
    await db.execute(sql`
      INSERT INTO sim.pending (request_id, user_id, player_id, sim_id, state_json)
      VALUES (${requestId}, 'other-user', 'other-player', 'other-sim', '{}')`)
    expect(await parkTurn(db, current, [decision], undefined, soulWork)).toBe(false)
    expect((await postcondition())[0]).toMatchObject({
      soul: null, state: 'pending', claim_token: soul.claimToken,
      user_id: 'other-user', has_pending: true,
    })
    await db.execute(sql`DELETE FROM sim.pending WHERE request_id = ${requestId}`)

    // A later failure must also roll back the pending insert and soul update as one unit.
    await db.execute(sql`
      INSERT INTO sim.decision_log (scope, dispatch_id, source, ts)
      VALUES (${`collision:${prefix}`}, ${dispatchId}, 'collision', 1)`)
    expect(await parkTurn(db, current, [decision], undefined, soulWork)).toBe(false)
    expect((await postcondition())[0]).toMatchObject({
      soul: null, state: 'pending', claim_token: soul.claimToken, has_pending: false,
    })
    await db.execute(sql`
      DELETE FROM sim.decision_log WHERE scope = ${`collision:${prefix}`}`)
    expect(await parkTurn(db, current, [decision], undefined, soulWork)).toBe(true)

    const committed = await db.execute(sql`
      SELECT config.soul, work.state, work.aspiration_applied, work.reflected_soul,
        pending.state_json
      FROM sim.config AS config
      JOIN sim.scheduled_work AS work ON work.work_id = ${soul.workId}
      JOIN sim.pending AS pending ON pending.request_id = ${requestId}
      WHERE config.player_id = ${playerId} AND config.sim_id = ${simId}`) as {
      soul: string; state: string; state_json: string
    }[]
    expect(committed[0]).toMatchObject({
      soul: 'I want to make beautiful things.', state: 'completed', aspiration_applied: false,
      reflected_soul: 'I want to make beautiful things.',
    })
    expect(JSON.parse(committed[0]!.state_json).pendingToolCalls[0]).toMatchObject({
      id: dispatchId, workId: soul.workId,
    })
    const rewind = async () => {
      await prepareSchedules(db, soulScope, 4 * period, 300, 3)
      await prepareSchedules(db, soulScope, 3 * period, 400, 2)
    }
    if (rewindBeforeResult) await rewind()
    const result = { [dispatchId]: { status: 'acted', aspiration: 'creative' } }
    const claimed = await ownResult(current, result)
    expect(await settleParkedTurn(
      db, claimed.claim, null, outcomeFor(claimed.claim), null, soul.workId,
    )).toBe(true)
    if (!rewindBeforeResult) await rewind()
    const marked = await db.execute(sql`
      SELECT work.state, work.aspiration_applied, work.reflected_soul, config.soul
      FROM sim.scheduled_work AS work
      JOIN sim.config AS config
        ON config.player_id = work.player_id AND config.sim_id = work.sim_id
      WHERE work.work_id = ${soul.workId}`)
    expect(marked[0]).toMatchObject({
      state: 'canceled',
      aspiration_applied: !rewindBeforeResult,
      reflected_soul: 'I want to make beautiful things.',
      soul: null,
    })
  })

  it('does not claim or consume a partial result envelope', async () => {
    const current = await parked()

    expect(await claimParkedTurn(db, current.requestId, 'other-user', {}))
      .toEqual({ kind: 'forbidden' })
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

  it('serializes workers and reclaims an abandoned claim without losing the turn', async () => {
    const current = await parked()
    const result = actedResult()

    const claims = await Promise.all([
      claimParkedTurn(db, current.requestId, current.userId, result),
      claimParkedTurn(db, current.requestId, current.userId, result),
    ])

    expect(claims.filter((item) => item.kind === 'claimed')).toHaveLength(1)
    expect(claims.filter((item) => item.kind === 'busy')).toHaveLength(1)
    const first = claims.find((item) => item.kind === 'claimed')
    if (first?.kind !== 'claimed') return
    await db.execute(sql`
      UPDATE sim.pending SET claimed_at = 0 WHERE request_id = ${current.requestId}`)

    await parked()
    const reclaimed = await ownResult(current, result)
    expect(reclaimed.claim.token).not.toBe(first.claim.token)
  })

  it('writes neither a receipt nor a decision when the settlement CAS is stale', async () => {
    const current = await parked()
    const claimed = await ownResult(current, actedResult())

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
      null,
    )).toBe(false)

    const pending = await db.execute(sql`
      SELECT state_json, receipts_json
      FROM sim.pending WHERE request_id = ${current.requestId}`) as {
      state_json: string | null
      receipts_json: string
    }[]
    expect(pending[0]?.state_json).not.toBeNull()
    expect(JSON.parse(pending[0]?.receipts_json ?? '{}')).toEqual({})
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
    const first = await ownResult(current, firstResult)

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
    }, null)).toBe(true)

    const replay = await claimParkedTurn(db, current.requestId, current.userId, {
      '00000000-0000-4000-8000-000000000001': {
        label: 'Eat Leftovers', action_id: 'eat', status: 'acted',
      },
    })
    expect(replay).toEqual({
      kind: 'replay', outcome: firstOutcome,
      scope: [current.scope.playerId, current.scope.simId],
    })
    expect(await claimParkedTurn(db, current.requestId, current.userId, {})).toEqual({
      kind: 'incomplete',
      expected: ['00000000-0000-4000-8000-000000000002'],
      received: [],
    })

    const second = await ownResult(
      current, actedResult('00000000-0000-4000-8000-000000000002'),
    )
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
    }, null)).toBe(true)
    await expect(claimParkedTurn(
      db, current.requestId, current.userId,
      actedResult('00000000-0000-4000-8000-000000000002'),
    )).resolves.toEqual({
      kind: 'replay', outcome: finalOutcome,
      scope: [current.scope.playerId, current.scope.simId],
    })

    const rows = await db.execute(sql`
      SELECT state_json, receipts_json
      FROM sim.pending WHERE request_id = ${current.requestId}`) as {
      state_json: string | null
      receipts_json: string
    }[]
    expect(rows[0]?.state_json).toBeNull()
    expect(Object.keys(JSON.parse(rows[0]?.receipts_json ?? '{}'))).toHaveLength(2)
    const journals = await db.execute(sql`
      SELECT dispatch_id, idempotency_key, caused_by
      FROM sim.decision_log
      WHERE scope = ${scopeKey([current.scope.playerId, current.scope.simId])}
      ORDER BY id`) as { dispatch_id: string | null; idempotency_key: string; caused_by: string }[]
    expect(journals).toHaveLength(2)
    expect(journals[0]).toMatchObject({ dispatch_id: '00000000-0000-4000-8000-000000000002', caused_by: '00000000-0000-4000-8000-000000000001' })
  })
})

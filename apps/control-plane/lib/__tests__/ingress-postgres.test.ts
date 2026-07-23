import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  acquireLease,
  claim,
  claimIngress,
  completeIngress,
  ingressExecutionFence,
  noteDecision,
  recordModHealth,
  releaseIngressClaim,
  scopeKey,
  type Db,
  type IngressRequestIdentity,
} from '../../../../packages/db/index'
import {
  InactiveCaptureSessionError,
  registerCaptureSession,
  registerSim,
  setSimStatus,
} from '../control'
import { admittedFence } from './capture-test'
import { testDbUrl } from './test-db'

describe('durable ingress receipts (postgres)', () => {
  const client = postgres(testDbUrl(), { max: 6 })
  const db = drizzle(client) as Db
  const prefix = `ingress-${process.pid}-${Date.now()}`
  const userId = `${prefix}-user`
  const playerId = `${prefix}-player`
  const simId = 'sim-1'
  const scope = [playerId, simId] as const
  let captureSessionId = ''
  let nextSequence = 0

  const identity = (
    kind: 'event' | 'chat',
    options: {
      requestId?: string
      requestHash?: string
      controlEpoch?: number
      captureSessionId?: string
      captureSequence?: string
      simId?: string
    } = {},
  ): IngressRequestIdentity => ({
    kind,
    userId,
    playerId,
    simId: options.simId ?? simId,
    requestId: options.requestId ?? randomUUID(),
    requestHash: options.requestHash ?? randomUUID().replaceAll('-', ''),
    controlEpoch: options.controlEpoch ?? 0,
    captureSessionId: options.captureSessionId ?? captureSessionId,
    captureSequence: options.captureSequence ?? String(++nextSequence),
  })

  const owned = async (request: IngressRequestIdentity) => {
    const result = await claimIngress(db, request)
    expect(result.kind).toBe('claimed')
    if (result.kind !== 'claimed') throw new Error('expected ingress claim')
    return result
  }

  beforeEach(async () => {
    captureSessionId = randomUUID()
    nextSequence = 0
    await registerSim(db, userId, { playerId, simId })
    await db.execute(sql`
      UPDATE sim.config SET model = 'model-a', status = 'enabled'
      WHERE player_id = ${playerId} AND sim_id = ${simId}`)
    await registerCaptureSession(db, userId, playerId, captureSessionId)
  })

  afterEach(async () => {
    await db.execute(sql`DELETE FROM sim.pending WHERE user_id = ${userId}`)
    await db.execute(sql`DELETE FROM sim.scheduled_work WHERE player_id = ${playerId}`)
    await db.execute(sql`DELETE FROM sim.ingress_receipt WHERE user_id = ${userId}`)
    await db.execute(sql`DELETE FROM sim.decision_log WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.dedupe WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.lease WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.mod_health WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.config WHERE player_id = ${playerId}`)
    await db.execute(sql`DELETE FROM sim.capture_session WHERE user_id = ${userId}`)
  })

  afterAll(async () => { await client.end() })

  it('retains completed receipts until status collection but replays only the current request', async () => {
    const requests = [identity('event'), identity('chat')]
    for (const request of requests) {
      const first = await owned(request)
      const response = {
        responseText: `{"request_id":"${request.requestId}","decision":"noop"}`,
        status: 200,
        provider: 'drive',
      }
      expect(await completeIngress(db, first.claim, response)).toBe(true)
      await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'replay', response })
    }

    await owned(identity('event'))

    for (const request of requests) {
      await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'superseded' })
    }
    const retained = await db.execute(sql`
      SELECT request_id FROM sim.ingress_receipt
      WHERE user_id = ${userId}`) as { request_id: string }[]
    expect(retained).toHaveLength(3)

    await setSimStatus(db, userId, { playerId, simId }, 'paused')
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM sim.ingress_receipt
      WHERE user_id = ${userId}`) as { n: number }[]
    expect(Number(rows[0]?.n)).toBe(0)
  })

  it('rejects a delayed lower sequence before it can create ingress state', async () => {
    const delayed = identity('event', { captureSequence: '1' })
    const current = identity('chat', { captureSequence: '2' })
    await owned(current)

    await expect(claimIngress(db, delayed)).resolves.toEqual({ kind: 'superseded' })
    await expect(claimIngress(db, current)).resolves.toEqual({ kind: 'busy' })
    const rows = await db.execute(sql`
      SELECT request_id FROM sim.ingress_receipt
      WHERE user_id = ${userId}`) as { request_id: string }[]
    expect(rows.map((row) => row.request_id)).toEqual([current.requestId])
  })

  it('rejects a delayed request from a deactivated zone session', async () => {
    const oldSessionId = captureSessionId
    const currentSessionId = randomUUID()
    await registerCaptureSession(db, userId, playerId, currentSessionId)
    const delayed = identity('event', {
      captureSessionId: oldSessionId,
      captureSequence: '99',
    })
    await expect(claimIngress(db, delayed)).resolves.toEqual({ kind: 'revoked' })
  })

  it('activates one session and atomically collects every prior-zone operational owner', async () => {
    const first = await owned(identity('event'))
    const fence = ingressExecutionFence(first.claim)
    expect(await claim(db, `${prefix}:zone`, fence)).toBe('ok')
    expect(await acquireLease(db, fence)).toBe(true)
    expect(await recordModHealth(
      db,
      fence,
      { zone_generation: 1, healthy: true },
      true,
      null,
    )).toBe(true)
    await db.execute(sql`
      INSERT INTO sim.pending
        (request_id, user_id, player_id, sim_id, control_epoch,
         capture_session_id, capture_sequence, state_json)
      VALUES (${randomUUID()}, ${userId}, ${playerId}, ${simId}, 0,
              ${captureSessionId}::uuid, 1, '{}')`)
    await db.execute(sql`
      INSERT INTO sim.scheduled_work
        (player_id, sim_id, lane, kind, phase,
         window_start_ticks, window_end_ticks, input_start_ticks,
         input_start_decision_id, input_end_decision_id,
         claim_token, claim_owner, claim_control_epoch,
         claim_capture_session_id, claim_capture_sequence, claim_expires_at)
      VALUES (${playerId}, ${simId}, 'memory', 'memory_period', 'generate',
              0, 1, 0, 0, 0, ${randomUUID()}::uuid, ${fence.requestId}, 0,
              ${captureSessionId}::uuid, 1, 100)`)

    const nextSessionId = randomUUID()
    await registerCaptureSession(db, userId, playerId, nextSessionId)

    const counts = await db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM sim.ingress_receipt WHERE player_id = ${playerId}) AS ingress,
        (SELECT count(*)::int FROM sim.pending WHERE player_id = ${playerId}) AS pending,
        (SELECT count(*)::int FROM sim.dedupe WHERE scope = ${scopeKey(scope)}) AS dedupe,
        (SELECT count(*)::int FROM sim.lease WHERE scope = ${scopeKey(scope)}) AS lease,
        (SELECT count(*)::int FROM sim.mod_health WHERE scope = ${scopeKey(scope)}) AS health`) as {
      ingress: number
      pending: number
      dedupe: number
      lease: number
      health: number
    }[]
    expect(counts[0]).toEqual({ ingress: 0, pending: 0, dedupe: 0, lease: 0, health: 0 })
    const config = await db.execute(sql`
      SELECT admitted_capture_session_id, admitted_capture_sequence, admitted_request_id
      FROM sim.config WHERE player_id = ${playerId} AND sim_id = ${simId}`)
    expect(config[0]).toEqual({
      admitted_capture_session_id: null,
      admitted_capture_sequence: null,
      admitted_request_id: null,
    })
    const work = await db.execute(sql`
      SELECT state, claim_token, claim_owner, claim_control_epoch,
             claim_capture_session_id, claim_capture_sequence, claim_expires_at
      FROM sim.scheduled_work WHERE player_id = ${playerId}`)
    expect(work[0]).toEqual({
      state: 'pending',
      claim_token: null,
      claim_owner: null,
      claim_control_epoch: null,
      claim_capture_session_id: null,
      claim_capture_sequence: null,
      claim_expires_at: null,
    })
    const sessions = await db.execute(sql`
      SELECT session_id::text, active FROM sim.capture_session
      WHERE player_id = ${playerId} ORDER BY ordinal`) as {
      session_id: string
      active: boolean
    }[]
    expect(sessions).toEqual([
      { session_id: captureSessionId, active: false },
      { session_id: nextSessionId, active: true },
    ])
    await expect(
      registerCaptureSession(db, userId, playerId, captureSessionId),
    ).rejects.toBeInstanceOf(InactiveCaptureSessionError)
  })

  it('atomically revokes and collects a scope when its status changes', async () => {
    const request = identity('event')
    const first = await owned(request)
    const response = {
      responseText: '{"decision":"noop"}',
      status: 200,
      provider: 'drive',
    }
    expect(await completeIngress(db, first.claim, response)).toBe(true)

    const paused = await setSimStatus(db, userId, { playerId, simId }, 'paused')
    expect(paused?.controlEpoch).toBe(1)
    expect(await completeIngress(db, first.claim, response)).toBe(false)
    await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'revoked' })
  })

  it('serializes concurrent identical requests as one owner and one busy retry', async () => {
    const request = identity('event')
    const outcomes = await Promise.all([
      claimIngress(db, request),
      claimIngress(db, request),
    ])

    expect(outcomes.filter((outcome) => outcome.kind === 'claimed')).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.kind === 'busy')).toHaveLength(1)
  })

  it('does not create ingress state without an exact enabled scope and registered session', async () => {
    await db.execute(sql`
      DELETE FROM sim.config WHERE player_id = ${playerId} AND sim_id = ${simId}`)
    const request = identity('event')

    await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'revoked' })
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM sim.ingress_receipt
      WHERE user_id = ${userId} AND request_id = ${request.requestId}`) as { n: number }[]
    expect(Number(rows[0]?.n)).toBe(0)
  })

  it('rejects changed bytes under the same immutable request identity', async () => {
    const requestId = randomUUID()
    const captureSequence = String(++nextSequence)
    const first = identity('chat', {
      requestId,
      requestHash: 'a'.repeat(64),
      captureSequence,
    })
    const changed = identity('chat', {
      requestId,
      requestHash: 'b'.repeat(64),
      captureSequence,
    })

    await expect(claimIngress(db, first)).resolves.toMatchObject({ kind: 'claimed' })
    await expect(claimIngress(db, changed)).resolves.toEqual({ kind: 'conflict' })
  })

  it('rejects request-id reuse across ingress kinds and later capture positions', async () => {
    const requestId = randomUUID()
    const first = identity('event', {
      requestId,
      requestHash: 'a'.repeat(64),
      captureSequence: '1',
    })
    const reused = identity('chat', {
      requestId,
      requestHash: 'b'.repeat(64),
      captureSequence: '2',
    })

    await expect(claimIngress(db, first)).resolves.toMatchObject({ kind: 'claimed' })
    await expect(claimIngress(db, reused)).resolves.toEqual({ kind: 'conflict' })
  })

  it('rejects one request id reused by another Sim and ingress kind', async () => {
    const otherSimId = 'sim-2'
    await registerSim(db, userId, { playerId, simId: otherSimId })
    await db.execute(sql`
      UPDATE sim.config SET model = 'model-a', status = 'enabled'
      WHERE player_id = ${playerId} AND sim_id = ${otherSimId}`)
    const requestId = randomUUID()

    await expect(claimIngress(db, identity('event', {
      requestId,
      captureSequence: '1',
    }))).resolves.toMatchObject({ kind: 'claimed' })
    await expect(claimIngress(db, identity('chat', {
      requestId,
      captureSequence: '2',
      simId: otherSimId,
    }))).resolves.toEqual({ kind: 'conflict' })
  })

  it('returns a canonical conflict when one capture position is reused', async () => {
    const first = identity('event', { captureSequence: '1' })
    const reused = identity('chat', { captureSequence: '1' })

    await expect(claimIngress(db, first)).resolves.toMatchObject({ kind: 'claimed' })
    await expect(claimIngress(db, reused)).resolves.toEqual({ kind: 'conflict' })
  })

  it('does not settle stale response bytes after a newer ingress advances the watermark', async () => {
    const first = await owned(identity('event', { captureSequence: '1' }))
    await owned(identity('event', { captureSequence: '2' }))
    const response = {
      responseText: `{"request_id":"${first.claim.requestId}","decision":"act"}`,
      status: 200,
      provider: 'openrouter',
    }

    expect(await completeIngress(db, first.claim, response)).toBe(false)
    const rows = await db.execute(sql`
      SELECT response_json FROM sim.ingress_receipt
      WHERE user_id = ${userId} AND player_id = ${playerId}
        AND sim_id = ${simId} AND request_id = ${first.claim.requestId}`) as {
      response_json: string | null
    }[]
    expect(rows[0]?.response_json).toBeNull()
  })

  it('reclaims only an explicitly released receipt and never takes over a live token', async () => {
    const request = identity('event')
    const first = await owned(request)

    await releaseIngressClaim(db, first.claim)
    const released = await owned(request)
    expect(released.claim.token).not.toBe(first.claim.token)
    await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'busy' })
  })

  it('atomically commits one operational journal row with its exact response receipt', async () => {
    const request = identity('event')
    const claimed = await owned(request)
    const fence = ingressExecutionFence(claimed.claim)
    const response = {
      responseText: `{"request_id":"${request.requestId}","decision":"act"}`,
      status: 200,
      provider: 'openrouter',
    }

    await noteDecision(db, fence, {
      eventId: request.requestId,
      dispatchId: randomUUID(),
      source: 'act',
      idempotencyKey: `turn:${request.requestId}`,
      usedLlm: true,
    }, { claim: claimed.claim, response })

    await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'replay', response })
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM sim.decision_log
      WHERE scope = ${scopeKey(scope)} AND event_id = ${request.requestId}`) as { n: number }[]
    expect(Number(rows[0]?.n)).toBe(1)
  })

  it('fences semantic claims by the full admitted capture and resets them only on status change', async () => {
    const firstFence = await admittedFence(db, userId, scope, 0, {
      captureSessionId,
      captureSequence: '1',
      requestId: randomUUID(),
    })
    const dedupeKey = `${prefix}:same-hour`
    expect(await claim(db, dedupeKey, firstFence)).toBe('ok')
    expect(await claim(db, dedupeKey, firstFence)).toBe('same_request')

    const secondFence = await admittedFence(db, userId, scope, 0, {
      captureSessionId,
      captureSequence: '2',
      requestId: randomUUID(),
    })
    expect(await claim(db, dedupeKey, firstFence)).toBe('revoked')
    expect(await claim(db, dedupeKey, secondFence)).toBe('duplicate')

    await setSimStatus(db, userId, { playerId, simId }, 'paused')
    await setSimStatus(db, userId, { playerId, simId }, 'enabled')
    const currentFence = await admittedFence(db, userId, scope, 2, {
      captureSessionId,
      captureSequence: '3',
      requestId: randomUUID(),
    })
    expect(await claim(db, dedupeKey, currentFence)).toBe('ok')
  })
})

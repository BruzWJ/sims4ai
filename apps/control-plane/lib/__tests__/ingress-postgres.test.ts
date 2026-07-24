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
  recordModHealth,
  recordTurn,
  releaseIngressClaim,
  resolveRun,
  runIdentity,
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
import { resetPlayers, resetUsers, seedPlayer, testDbUrl } from './test-db'

describe('durable ingress receipts (postgres)', () => {
  const client = postgres(testDbUrl(), { max: 6 })
  const db = drizzle(client) as Db
  const prefix = `ingress-${process.pid}-${Date.now()}`
  const userId = `${prefix}-user`
  const playerId = `${prefix}-player`
  const simId = '1'
  const scope = [playerId, simId] as const
  const roster = { simName: null, householdId: 'household-1', householdName: 'Goth' }
  let captureSessionId = ''
  let nextSequence = 0
  let runId = ''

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

  /** Enable one roster member. Only `/v1/household` may create the row, so registration first. */
  const enable = async (id: string) => {
    await registerSim(db, userId, { playerId, simId: id }, roster)
    await db.execute(sql`
      UPDATE sim SET model = 'model-a', status = 'enabled'
      WHERE player_id = ${playerId} AND sim_id = ${id}`)
  }

  beforeEach(async () => {
    await resetPlayers(db, `${prefix}%`)
    await seedPlayer(db, userId, playerId)
    captureSessionId = randomUUID()
    nextSequence = 0
    await enable(simId)
    await registerCaptureSession(db, userId, playerId, captureSessionId)
    runId = await resolveRun(db, scope, runIdentity({
      provider: 'openrouter', model: 'model-a', params: {}, codeVersion: null,
    }))
  })

  afterEach(async () => { await resetPlayers(db, `${prefix}%`) })

  afterAll(async () => {
    await resetPlayers(db, `${prefix}%`)
    await resetUsers(db, `${prefix}%`)
    await client.end()
  })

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
      SELECT request_id FROM mod_request
      WHERE player_id = ${playerId}`) as { request_id: string }[]
    expect(retained).toHaveLength(3)

    await setSimStatus(db, userId, { playerId, simId }, 'paused')
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM mod_request
      WHERE player_id = ${playerId}`) as { n: number }[]
    expect(Number(rows[0]?.n)).toBe(0)
  })

  it('rejects a delayed lower sequence before it can create ingress state', async () => {
    const delayed = identity('event', { captureSequence: '1' })
    const current = identity('chat', { captureSequence: '2' })
    await owned(current)

    await expect(claimIngress(db, delayed)).resolves.toEqual({ kind: 'superseded' })
    await expect(claimIngress(db, current)).resolves.toEqual({ kind: 'busy' })
    const rows = await db.execute(sql`
      SELECT request_id FROM mod_request
      WHERE player_id = ${playerId}`) as { request_id: string }[]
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
      runId,
      { zone_generation: 1, healthy: true },
      true,
    )).toBe(true)
    // The parked turn hangs off the receipt: tenant, Sim, epoch and capture position are all one
    // foreign key away, so it carries only the turn.
    await db.execute(sql`
      INSERT INTO parked_turn (request_id, state_json)
      VALUES (${fence.requestId}, '{}')`)
    await db.execute(sql`
      INSERT INTO reflection_job
        (player_id, sim_id, lane, phase,
         window_start_ticks, window_end_ticks, input_start_ticks,
         input_start_decision_id, input_end_decision_id,
         claim_token, claim_owner, claim_control_epoch,
         claim_capture_session_id, claim_capture_sequence, claim_expires_at)
      VALUES (${playerId}, ${simId}, 'memory', 'generate',
              0, 1, 0, 0, 0, ${randomUUID()}::uuid, ${fence.requestId}, 0,
              ${captureSessionId}::uuid, 1, now() + interval '1 hour')`)

    const nextSessionId = randomUUID()
    await registerCaptureSession(db, userId, playerId, nextSessionId)

    const counts = await db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM mod_request WHERE player_id = ${playerId}) AS ingress,
        (SELECT count(*)::int FROM parked_turn) AS parked,
        (SELECT count(*)::int FROM event_dedupe
          WHERE player_id = ${playerId} AND sim_id = ${simId}) AS dedupe,
        (SELECT count(*)::int FROM decision_lease
          WHERE player_id = ${playerId} AND sim_id = ${simId}) AS lease,
        (SELECT count(*)::int FROM mod_health
          WHERE player_id = ${playerId} AND sim_id = ${simId}) AS health`) as {
      ingress: number
      parked: number
      dedupe: number
      lease: number
      health: number
    }[]
    // The parked turn and the lease are collected for free: both CASCADE from the receipt.
    expect(counts[0]).toEqual({ ingress: 0, parked: 0, dedupe: 0, lease: 0, health: 0 })
    const config = await db.execute(sql`
      SELECT admitted_capture_session_id, admitted_capture_sequence, admitted_request_id
      FROM sim WHERE player_id = ${playerId} AND sim_id = ${simId}`)
    expect(config[0]).toEqual({
      admitted_capture_session_id: null,
      admitted_capture_sequence: null,
      admitted_request_id: null,
    })
    // The durable job itself is epoch-neutral: only the ATTEMPT's claim is released.
    const work = await db.execute(sql`
      SELECT phase, claim_token, claim_owner, claim_control_epoch,
             claim_capture_session_id, claim_capture_sequence, claim_expires_at
      FROM reflection_job WHERE player_id = ${playerId}`)
    expect(work[0]).toEqual({
      phase: 'generate',
      claim_token: null,
      claim_owner: null,
      claim_control_epoch: null,
      claim_capture_session_id: null,
      claim_capture_sequence: null,
      claim_expires_at: null,
    })
    const sessions = await db.execute(sql`
      SELECT session_id::text, active FROM capture_session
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
    await resetPlayers(db, `${prefix}%`)
    await seedPlayer(db, userId, playerId)
    await registerCaptureSession(db, userId, playerId, captureSessionId)
    const request = identity('event')

    await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'revoked' })
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM mod_request
      WHERE player_id = ${playerId} AND request_id = ${request.requestId}`) as { n: number }[]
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
    const otherSimId = '2'
    await enable(otherSimId)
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
      SELECT response_json FROM mod_request
      WHERE player_id = ${playerId} AND sim_id = ${simId}
        AND request_id = ${first.claim.requestId}`) as {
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

  it('atomically commits one turn with its exact response receipt', async () => {
    const request = identity('event')
    const claimed = await owned(request)
    const fence = ingressExecutionFence(claimed.claim)
    const response = {
      responseText: `{"request_id":"${request.requestId}","decision":"act"}`,
      status: 200,
      provider: 'openrouter',
    }

    await recordTurn(db, fence, {
      runId,
      decisions: [{
        outcome: 'act',
        dispatchId: randomUUID(),
        idempotencyKey: `turn:${request.requestId}`,
        actionId: 'a'.repeat(64),
        actionLabel: 'Serve dinner',
      }],
    }, { claim: claimed.claim, response })

    await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'replay', response })
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM decision
      WHERE player_id = ${playerId} AND sim_id = ${simId}
        AND request_id = ${request.requestId}`) as { n: number }[]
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

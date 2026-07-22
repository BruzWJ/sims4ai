import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import {
  claim,
  claimIngress,
  completeIngress,
  noteDecision,
  releaseIngressClaim,
  scopeKey,
  type Db,
  type IngressRequestIdentity,
} from '../../../../packages/db/index'
import { testDbUrl } from './test-db'

const url = testDbUrl()

describe('durable ingress receipts (postgres)', () => {
  const client = postgres(url, { max: 6 })
  const db = drizzle(client) as Db
  const prefix = `ingress-${process.pid}-${Date.now()}`
  const userId = `${prefix}-user`
  const playerId = `${prefix}-player`
  const simId = 'sim-1'
  const scope = [playerId, simId] as const

  const identity = (
    kind: 'event' | 'chat',
    requestId = `${prefix}-${randomUUID()}`,
    requestHash = randomUUID().replaceAll('-', ''),
  ): IngressRequestIdentity => ({
    kind,
    userId,
    playerId,
    simId,
    requestId,
    requestHash,
  })
  const owned = async (request: IngressRequestIdentity, ttl?: number) => {
    const result = await claimIngress(db, request, ttl)
    expect(result.kind).toBe('claimed')
    if (result.kind !== 'claimed') throw new Error('expected ingress claim')
    return result
  }

  afterEach(async () => {
    await db.execute(sql`DELETE FROM sim.ingress_receipt WHERE user_id = ${userId}`)
    await db.execute(sql`DELETE FROM sim.decision_log WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.dedupe WHERE scope = ${scopeKey(scope)}`)
  })

  afterAll(async () => {
    await client.end()
  })

  it('replays recent responses and collects only completions beyond the retry horizon', async () => {
    const requests = [identity('event'), identity('chat')]
    for (const request of requests) {
      const first = await owned(request)

      const response = {
        responseText: `{"request_id":"${request.requestId}","decision":"act", "tool_calls":[]}`,
        status: 200,
        provider: 'openrouter',
      }
      expect(await completeIngress(db, first.claim, response)).toBe(true)

      await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'replay', response })
    }
    const incomplete = identity('event')
    expect((await claimIngress(db, incomplete)).kind).toBe('claimed')
    const now = Date.now() / 1000
    await db.execute(sql`
      UPDATE sim.ingress_receipt
      SET completed_at = CASE request_id
        WHEN ${requests[0]!.requestId} THEN ${now - 273}::double precision
        ELSE ${now - 3600}::double precision
      END
      WHERE user_id = ${userId}
        AND request_id IN (${requests[0]!.requestId}, ${requests[1]!.requestId})`)

    await claimIngress(db, identity('event'))

    const rows = await db.execute(sql`
      SELECT request_id FROM sim.ingress_receipt
      WHERE user_id = ${userId}
        AND request_id IN (${requests[0]!.requestId}, ${requests[1]!.requestId},
                           ${incomplete.requestId})`) as { request_id: string }[]
    expect(rows.map((row) => row.request_id).sort()).toEqual([
      incomplete.requestId, requests[0]!.requestId,
    ].sort())
  })

  it('serializes concurrent identical requests as one owner and one retryable busy result', async () => {
    const request = identity('event')
    const outcomes = await Promise.all([
      claimIngress(db, request),
      claimIngress(db, request),
    ])

    expect(outcomes.filter((outcome) => outcome.kind === 'claimed')).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.kind === 'busy')).toHaveLength(1)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cleanupFailureDb = {
      transaction: db.transaction.bind(db),
      execute: vi.fn().mockRejectedValue(new Error('cleanup failed')),
    } as unknown as Db
    await expect(claimIngress(cleanupFailureDb, identity('chat')))
      .resolves.toMatchObject({ kind: 'claimed' })
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('rejects changed bytes under the same request identity', async () => {
    const requestId = `${prefix}-${randomUUID()}`
    const first = identity('chat', requestId, 'a'.repeat(64))
    const changed = identity('chat', requestId, 'b'.repeat(64))

    await expect(claimIngress(db, first)).resolves.toMatchObject({ kind: 'claimed' })
    await expect(claimIngress(db, changed)).resolves.toEqual({ kind: 'conflict' })
  })

  it('reclaims a released or stale worker with a new token', async () => {
    const request = identity('event')
    const first = await owned(request)

    await releaseIngressClaim(db, first.claim)
    const released = await owned(request)
    expect(released.claim.token).not.toBe(first.claim.token)

    const stale = await owned(request, 0)
    expect(stale.claim.token).not.toBe(released.claim.token)
  })

  it('atomically commits one operational journal row with its exact response receipt', async () => {
    const request = identity('event')
    const claimed = await owned(request)
    const response = {
      responseText: `{"request_id":"${request.requestId}","decision":"act"}`,
      status: 200,
      provider: 'openrouter',
    }

    await noteDecision(db, scope, {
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

  it('lets the same event resume its semantic claim without weakening dedupe for other events', async () => {
    const dedupeKey = `${prefix}:same-hour`
    expect(await claim(db, dedupeKey, scope, 'event-1')).toBe('ok')
    expect(await claim(db, dedupeKey, scope, 'event-1')).toBe('same_request')
    expect(await claim(db, dedupeKey, scope, 'event-2')).toBe('duplicate')
    expect(await claim(db, dedupeKey, scope, 'event-2', 0)).toBe('ok')
  })
})

import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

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

  afterEach(async () => {
    await db.execute(sql`DELETE FROM sim.ingress_receipt WHERE user_id = ${userId}`)
    await db.execute(sql`DELETE FROM sim.decision_log WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.dedupe WHERE scope = ${scopeKey(scope)}`)
  })

  afterAll(async () => {
    await client.end()
  })

  it('replays the exact committed event and chat response after a lost response', async () => {
    for (const kind of ['event', 'chat'] as const) {
      const request = identity(kind)
      const first = await claimIngress(db, request)
      expect(first.kind).toBe('claimed')
      if (first.kind !== 'claimed') continue

      const response = {
        responseText: `{"request_id":"${request.requestId}","decision":"act", "tool_calls":[]}`,
        status: 200,
        provider: 'openrouter',
      }
      expect(await completeIngress(db, first.claim, response)).toBe(true)

      await expect(claimIngress(db, request)).resolves.toEqual({ kind: 'replay', response })
    }
  })

  it('serializes concurrent identical requests as one owner and one retryable busy result', async () => {
    const request = identity('event')
    const outcomes = await Promise.all([
      claimIngress(db, request),
      claimIngress(db, request),
    ])

    expect(outcomes.filter((outcome) => outcome.kind === 'claimed')).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.kind === 'busy')).toHaveLength(1)
  })

  it('rejects changed bytes under the same request identity', async () => {
    const requestId = `${prefix}-${randomUUID()}`
    const first = identity('chat', requestId, 'a'.repeat(64))
    const changed = identity('chat', requestId, 'b'.repeat(64))

    await expect(claimIngress(db, first)).resolves.toMatchObject({ kind: 'claimed' })
    await expect(claimIngress(db, changed)).resolves.toEqual({ kind: 'conflict' })
  })

  it('reclaims a released or stale worker without changing the persisted receive time', async () => {
    const request = identity('event')
    const first = await claimIngress(db, request)
    expect(first.kind).toBe('claimed')
    if (first.kind !== 'claimed') return

    await releaseIngressClaim(db, first.claim)
    const released = await claimIngress(db, request)
    expect(released.kind).toBe('claimed')
    if (released.kind !== 'claimed') return
    expect(released.claim.receivedAt).toBe(first.claim.receivedAt)
    expect(released.claim.token).not.toBe(first.claim.token)

    const stale = await claimIngress(db, request, 0)
    expect(stale.kind).toBe('claimed')
    if (stale.kind !== 'claimed') return
    expect(stale.claim.receivedAt).toBe(first.claim.receivedAt)
    expect(stale.claim.token).not.toBe(released.claim.token)
  })

  it('atomically commits one operational journal row with its exact response receipt', async () => {
    const request = identity('event')
    const claimed = await claimIngress(db, request)
    expect(claimed.kind).toBe('claimed')
    if (claimed.kind !== 'claimed') return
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

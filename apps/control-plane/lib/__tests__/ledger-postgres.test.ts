import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import type { Db } from '../../../../packages/db/index'
import {
  finishLlmAttempt,
  noteDecision,
  recordModHealth,
  scopeKey,
  tryBeginLlmAttempt,
  type Scope,
} from '../../../../packages/db/index'
import { configDigest } from '../recording/run'
import { testDbUrl } from './test-db'

const url = testDbUrl()
const describeDb = url ? describe : describe.skip

describeDb('operational model-call counter (postgres)', () => {
  const client = postgres(url ?? '', { max: 4 })
  const db = drizzle(client) as Db
  const scope: Scope = [`counter-${process.pid}-${Date.now()}`, '1']
  const attempt = (retryOrdinal = 1, overrides: Record<string, string> = {}) => ({
    provider: 'openrouter',
    model: 'model-a',
    providerConfigDigest: 'a'.repeat(64),
    runConfigDigest: configDigest({
      provider: 'openrouter', model: 'model-a', params: {}, codeVersion: null,
    }),
    retryOrdinal,
    ...overrides,
  })

  afterEach(async () => {
    await db.execute(sql`DELETE FROM sim.provider_attempt WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.llm_call WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.decision_log WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.dedupe WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.mod_health WHERE scope = ${scopeKey(scope)}`)
  })

  afterAll(async () => {
    await client.end()
  })

  it('counts every physical provider attempt, including a logical retry', async () => {
    await expect(tryBeginLlmAttempt(db, scope, 1, attempt())).resolves.toMatch(/^[1-9]\d*$/)
    await expect(tryBeginLlmAttempt(db, scope, 1, attempt(2))).resolves.toBeNull()

    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM sim.llm_call WHERE scope = ${scopeKey(scope)}`) as { n: number }[]
    expect(Number(rows[0]?.n)).toBe(1)
  })

  it('serializes concurrent attempts at the exact cap', async () => {
    const claims = await Promise.all(Array.from({ length: 8 }, () =>
      tryBeginLlmAttempt(db, scope, 3, attempt())))

    expect(claims.filter(Boolean)).toHaveLength(3)
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM sim.llm_call WHERE scope = ${scopeKey(scope)}`) as { n: number }[]
    expect(Number(rows[0]?.n)).toBe(3)
  })

  it('records pending synchronously and fences stale physical completions', async () => {
    for (const field of ['providerConfigDigest', 'runConfigDigest'] as const) {
      await expect(tryBeginLlmAttempt(db, scope, 3, attempt(1, { [field]: 'z'.repeat(64) })))
        .rejects.toThrow()
    }
    const first = await tryBeginLlmAttempt(db, scope, 3, attempt(1))
    const second = await tryBeginLlmAttempt(db, scope, 3, attempt(2, {
      model: 'model-b',
      providerConfigDigest: 'c'.repeat(64),
      runConfigDigest: 'd'.repeat(64),
    }))
    expect(first).toMatch(/^[1-9]\d*$/)
    expect(second).toMatch(/^[1-9]\d*$/)

    await expect(finishLlmAttempt(db, scope, first!, 'ok', null)).resolves.toBe(false)
    let rows = await db.execute(sql`
      SELECT attempt_id, model, provider_config_digest, run_config_digest,
             retry_ordinal, outcome, error, completed_at
      FROM sim.provider_attempt WHERE scope = ${scopeKey(scope)}`) as unknown as {
      attempt_id: string
      model: string
      provider_config_digest: string
      run_config_digest: string
      retry_ordinal: number
      outcome: string
      error: string | null
      completed_at: number | null
    }[]
    expect(rows[0]).toMatchObject({
      attempt_id: second,
      model: 'model-b',
      provider_config_digest: 'c'.repeat(64),
      run_config_digest: 'd'.repeat(64),
      retry_ordinal: 2,
      outcome: 'pending',
      error: null,
      completed_at: null,
    })

    await expect(finishLlmAttempt(db, scope, second!, 'error', 'upstream timeout'))
      .resolves.toBe(true)
    rows = await db.execute(sql`
      SELECT attempt_id, retry_ordinal, outcome, error, completed_at
      FROM sim.provider_attempt WHERE scope = ${scopeKey(scope)}`) as unknown as typeof rows
    expect(rows[0]).toMatchObject({
      attempt_id: second,
      retry_ordinal: 2,
      outcome: 'error',
      error: 'upstream timeout',
    })
    expect(rows[0]?.completed_at).not.toBeNull()
  })

  it('journals one witnessed-autonomy act idempotently under concurrent delivery', async () => {
    const record = {
      eventId: 'autonomy-event',
      source: 'witnessed_autonomy',
      idempotencyKey: 'witnessed_autonomy:autonomy-event',
      trigger: 'aop:serve_food',
      actionHash: 'aop:serve_food',
      actionLabel: 'Serve dinner',
      usedLlm: false,
      absTicks: 123,
      simDay: 4,
      simHour: 18,
    }
    await Promise.all(Array.from({ length: 8 }, () => noteDecision(db, scope, record)))

    const rows = await db.execute(sql`
      SELECT source, idempotency_key, action_hash, action_label, used_llm, abs_ticks
      FROM sim.decision_log
      WHERE scope = ${scopeKey(scope)}`) as unknown as {
        source: string
        idempotency_key: string
        action_hash: string
        action_label: string
        used_llm: boolean
        abs_ticks: string
      }[]
    expect(rows).toEqual([{
      source: 'witnessed_autonomy',
      idempotency_key: 'witnessed_autonomy:autonomy-event',
      action_hash: 'aop:serve_food',
      action_label: 'Serve dinner',
      used_llm: false,
      abs_ticks: '123',
    }])
  })

  it('upserts the current operational mod-health snapshot synchronously', async () => {
    await recordModHealth(db, scope, 'health-1', {
      zone_generation: 4, healthy: false, components: {}, errors: ['state bus missing'],
    }, false, 100, 1000)
    await recordModHealth(db, scope, 'health-2', {
      zone_generation: 5, healthy: true, components: {}, errors: [],
    }, true, 200, 2000)
    await recordModHealth(db, scope, 'health-stale', {
      zone_generation: 4, healthy: false, components: {}, errors: ['delayed request'],
    }, false, 150, 2000)

    const rows = await db.execute(sql`
      SELECT event_id, zone_generation, healthy, snapshot, abs_ticks, captured_at
      FROM sim.mod_health WHERE scope = ${scopeKey(scope)}`) as unknown as {
        event_id: string
        zone_generation: number
        healthy: boolean
        snapshot: Record<string, unknown>
        abs_ticks: string
        captured_at: number
      }[]
    expect(rows).toEqual([{
      event_id: 'health-2',
      zone_generation: 5,
      healthy: true,
      snapshot: { zone_generation: 5, healthy: true, components: {}, errors: [] },
      abs_ticks: '200',
      captured_at: 2000,
    }])
  })
})

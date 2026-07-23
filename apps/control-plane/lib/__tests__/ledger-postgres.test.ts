import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Db, ExecutionFence } from '../../../../packages/db/index'
import {
  claim,
  consecutiveSameAction,
  ExecutionRevokedError,
  finishLlmAttempt,
  lifetimeSpend,
  noteDecision,
  recentActionIds,
  recordModHealth,
  scopeKey,
  tryBeginLlmAttempt,
  type Scope,
} from '../../../../packages/db/index'
import { configDigest } from '../recording/run'
import { admittedFence } from './capture-test'
import { testDbUrl } from './test-db'

describe('operational model-call counter (postgres)', () => {
  const client = postgres(testDbUrl(), { max: 4 })
  const db = drizzle(client) as Db
  const scope: Scope = [`counter-${process.pid}-${Date.now()}`, '1']
  const researchSimUid = randomUUID()
  let fence: ExecutionFence
  const attempt = (retryOrdinal = 1, overrides: Record<string, string> = {}) => ({
    provider: 'openrouter',
    model: 'model-a',
    providerConfigDigest: 'a'.repeat(64),
    runConfigDigest: configDigest({
      provider: 'openrouter',
      model: 'model-a',
      params: {},
      codeVersion: null,
    }),
    retryOrdinal,
    ...overrides,
  })
  type CounterRow = {
    attempt_id: string
    scope: string
    ts: number
  }
  type ProviderHealthRow = {
    attempt_id: string
    provider: string
    requested_model: string
    provider_config_digest: string
    run_config_digest: string
    outcome: string
    error: string | null
    completed_at: number | null
  }
  const counterRows = async () =>
    (await db.execute(sql`
    SELECT id::text AS attempt_id, scope, ts
    FROM sim.llm_call WHERE scope = ${scopeKey(scope)}
    ORDER BY id`)) as unknown as CounterRow[]
  const providerHealth = async () =>
    (await db.execute(sql`
      SELECT attempt_id::text, provider, requested_model, provider_config_digest,
             run_config_digest, outcome, error, completed_at
      FROM sim.provider_attempt
      WHERE scope = ${scopeKey(scope)}`)) as unknown as ProviderHealthRow[]

  beforeEach(async () => {
    await db.execute(sql`
      INSERT INTO sim.config (user_id, player_id, sim_id, status, model)
      VALUES ('counter-owner', ${scope[0]}, ${scope[1]}, 'enabled', 'model-a')`)
    await db.execute(sql`
      INSERT INTO research.sim (sim_uid, player_id, sim_id)
      VALUES (${researchSimUid}::uuid, ${scope[0]}, ${scope[1]})`)
    fence = await admittedFence(db, 'counter-owner', scope, 0)
  })

  afterEach(async () => {
    await db.execute(sql`
      DELETE FROM research.llm_call WHERE sim_uid = ${researchSimUid}::uuid`)
    await db.execute(sql`
      DELETE FROM research.sim WHERE sim_uid = ${researchSimUid}::uuid`)
    await db.execute(sql`DELETE FROM sim.provider_attempt WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.llm_call WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.decision_log WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.dedupe WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`DELETE FROM sim.mod_health WHERE scope = ${scopeKey(scope)}`)
    await db.execute(sql`
      DELETE FROM sim.ingress_receipt
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}`)
    await db.execute(sql`
      DELETE FROM sim.config WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}`)
    await db.execute(sql`DELETE FROM sim.capture_session WHERE player_id = ${scope[0]}`)
  })

  afterAll(async () => {
    await client.end()
  })

  it('admits every physical attempt against the exact cap, including a logical retry', async () => {
    await expect(tryBeginLlmAttempt(db, fence, 1, attempt())).resolves.toMatch(/^[1-9]\d*$/)
    await expect(tryBeginLlmAttempt(db, fence, 1, attempt(2))).resolves.toBeNull()
  })

  it('serializes concurrent attempts at the exact cap', async () => {
    const claims = await Promise.all(Array.from({ length: 8 }, () => tryBeginLlmAttempt(db, fence, 3, attempt())))

    expect(claims.filter(Boolean)).toHaveLength(3)
  })

  it('keeps only timestamp counters and replaces current requested-provider health', async () => {
    for (const field of ['providerConfigDigest', 'runConfigDigest'] as const) {
      await expect(tryBeginLlmAttempt(db, fence, 3, attempt(1, { [field]: 'z'.repeat(64) }))).rejects.toThrow()
    }
    const first = await tryBeginLlmAttempt(db, fence, 3, attempt(1))
    expect(first).toMatch(/^[1-9]\d*$/)
    await expect(
      finishLlmAttempt(db, scope, first!, { outcome: 'ok' }),
    ).resolves.toBe(true)
    await expect(
      finishLlmAttempt(db, scope, first!, {
        outcome: 'error',
        error: 'late duplicate',
      }),
    ).resolves.toBe(false)
    expect(await providerHealth()).toEqual([
      expect.objectContaining({
        attempt_id: first,
        provider: 'openrouter',
        requested_model: 'model-a',
        provider_config_digest: 'a'.repeat(64),
        outcome: 'ok',
        error: null,
      }),
    ])

    const second = await tryBeginLlmAttempt(
      db,
      fence,
      3,
      attempt(2, {
        model: 'model-b',
        providerConfigDigest: 'c'.repeat(64),
        runConfigDigest: 'd'.repeat(64),
      }),
    )
    expect(second).toMatch(/^[1-9]\d*$/)
    expect(await counterRows()).toEqual([
      expect.objectContaining({ attempt_id: first, scope: scopeKey(scope) }),
      expect.objectContaining({ attempt_id: second, scope: scopeKey(scope) }),
    ])
    expect(await providerHealth()).toEqual([
      expect.objectContaining({
        attempt_id: second,
        requested_model: 'model-b',
        provider_config_digest: 'c'.repeat(64),
        run_config_digest: 'd'.repeat(64),
        outcome: 'pending',
        error: null,
        completed_at: null,
      }),
    ])
    await expect(
      finishLlmAttempt(db, scope, first!, {
        outcome: 'error',
        error: 'superseded completion',
      }),
    ).resolves.toBe(true)
    expect(await providerHealth()).toEqual([
      expect.objectContaining({ attempt_id: second, outcome: 'pending' }),
    ])

    await expect(
      finishLlmAttempt(db, scope, second!, {
        outcome: 'error',
        error: 'upstream timeout',
      }),
    ).resolves.toBe(true)
    expect(await providerHealth()).toEqual([
      expect.objectContaining({
        attempt_id: second,
        outcome: 'error',
        error: 'upstream timeout',
      }),
    ])
  })

  it('sums research cost across served models and exact-adds unflushed decision costs once', async () => {
    const flushedA = randomUUID()
    const flushedB = randomUUID()
    const unflushed = randomUUID()
    await db.execute(sql`
      INSERT INTO research.llm_call
        (call_uid, ts, run_id, sim_uid, decision_uid, model, cost_usd)
      VALUES
        (${randomUUID()}::uuid, now(), ${randomUUID()}::uuid, ${researchSimUid}::uuid,
         ${flushedA}::uuid, 'served/model-a', 0.002),
        (${randomUUID()}::uuid, now(), ${randomUUID()}::uuid, ${researchSimUid}::uuid,
         ${flushedB}::uuid, 'served/model-b', 0.003)`)

    await expect(lifetimeSpend(db, scope, {})).resolves.toBe('0.005')
    await expect(lifetimeSpend(db, scope, {
      [flushedA]: '0.002',
      [unflushed]: '0.004',
    })).resolves.toBe('0.009')
  })

  it('journals one witnessed-autonomy act idempotently under concurrent delivery', async () => {
    const record = {
      eventId: 'autonomy-event',
      source: 'witnessed_autonomy',
      idempotencyKey: 'witnessed_autonomy:autonomy-event',
      trigger: 'a'.repeat(64),
      actionId: 'a'.repeat(64),
      actionLabel: 'Serve dinner',
      usedLlm: false,
      absTicks: 123,
      simDay: 4,
      simHour: 18,
    }
    await Promise.all(Array.from({ length: 8 }, () => noteDecision(db, fence, record)))

    const rows = (await db.execute(sql`
      SELECT source, idempotency_key, action_id, action_label, used_llm, abs_ticks
      FROM sim.decision_log
      WHERE scope = ${scopeKey(scope)}`)) as unknown as {
      source: string
      idempotency_key: string
      action_id: string
      action_label: string
      used_llm: boolean
      abs_ticks: string
    }[]
    expect(rows).toEqual([
      {
        source: 'witnessed_autonomy',
        idempotency_key: 'witnessed_autonomy:autonomy-event',
        action_id: 'a'.repeat(64),
        action_label: 'Serve dinner',
        used_llm: false,
        abs_ticks: '123',
      },
    ])
  })

  it('includes life-management actions while keeping reflection outside action history', async () => {
    const eat = 'b'.repeat(64)
    const reward = 'c'.repeat(64)
    await noteDecision(db, fence, {
      source: 'act',
      actionId: eat,
      actionLabel: 'Eat Leftovers',
    })
    await noteDecision(db, fence, {
      source: 'act',
      actionId: reward,
      actionLabel: 'Claim Reward',
      description: 'I claim the reward.',
    })
    await noteDecision(db, fence, {
      source: 'reflection_aspiration',
      trigger: 'reflect',
    })
    await noteDecision(db, fence, {
      source: 'act',
      actionId: eat,
      actionLabel: 'Eat Leftovers',
    })

    await expect(recentActionIds(db, scope, 10)).resolves.toEqual([eat, reward, eat])
    await expect(consecutiveSameAction(db, scope, eat)).resolves.toBe(1)
  })

  it('upserts the current operational mod-health snapshot synchronously', async () => {
    expect(await recordModHealth(
      db,
      fence,
      {
        zone_generation: 4,
        healthy: false,
        components: {},
        errors: ['state bus missing'],
      },
      false,
      100,
    )).toBe(true)
    const newerFence = await admittedFence(db, 'counter-owner', scope, 0, {
      captureSessionId: fence.captureSessionId,
      captureSequence: '2',
    })
    expect(await recordModHealth(
      db,
      newerFence,
      {
        zone_generation: 5,
        healthy: true,
        components: {},
        errors: [],
      },
      true,
      200,
    )).toBe(true)
    expect(await recordModHealth(
      db,
      fence,
      {
        zone_generation: 4,
        healthy: false,
        components: {},
        errors: ['delayed request'],
      },
      false,
      150,
    )).toBe(false)

    const rows = (await db.execute(sql`
      SELECT event_id, zone_generation, healthy, snapshot, abs_ticks
      FROM sim.mod_health WHERE scope = ${scopeKey(scope)}`)) as unknown as {
      event_id: string
      zone_generation: number
      healthy: boolean
      snapshot: Record<string, unknown>
      abs_ticks: string
    }[]
    expect(rows).toEqual([
      {
        event_id: newerFence.requestId,
        zone_generation: 5,
        healthy: true,
        snapshot: {
          zone_generation: 5,
          healthy: true,
          components: {},
          errors: [],
        },
        abs_ticks: '200',
      },
    ])
  })

  it('rejects every stale pre-lease mutation after control advances', async () => {
    await db.execute(sql`
      UPDATE sim.config SET status = 'paused', control_epoch = 1
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}`)

    await expect(
      recordModHealth(
        db,
        fence,
        {
          zone_generation: 8,
          healthy: true,
          components: {},
          errors: [],
        },
        true,
        300,
      ),
    ).resolves.toBe(false)
    await expect(
      noteDecision(db, fence, {
        eventId: 'stale-decision',
        source: 'witnessed_autonomy',
        idempotencyKey: 'stale-decision',
      }),
    ).rejects.toBeInstanceOf(ExecutionRevokedError)
    await expect(tryBeginLlmAttempt(db, fence, 3, attempt())).rejects.toBeInstanceOf(ExecutionRevokedError)
    await expect(claim(db, 'stale-dedupe', fence)).resolves.toBe('revoked')

    const rows = (await db.execute(sql`
      SELECT
        (SELECT count(*) FROM sim.mod_health WHERE scope = ${scopeKey(scope)})::int AS health,
        (SELECT count(*) FROM sim.decision_log WHERE scope = ${scopeKey(scope)})::int AS decisions,
        (SELECT count(*) FROM sim.dedupe WHERE scope = ${scopeKey(scope)})::int AS dedupe,
        (SELECT count(*) FROM sim.llm_call WHERE scope = ${scopeKey(scope)})::int AS calls`)) as {
      health: number
      decisions: number
      dedupe: number
      calls: number
    }[]
    expect(rows[0]).toEqual({ health: 0, decisions: 0, dedupe: 0, calls: 0 })
  })
})

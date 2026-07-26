/**
 * The ledger primitives, against the real database.
 *
 * These are the statements the whole request path is built out of, and every property asserted
 * here is one that only Postgres can hold: an exact per-hour cap under concurrency, an exact
 * lifetime spend in decimal, exactly-once journalling under concurrent delivery, and the
 * execution fence that refuses every one of them the moment control moves on.
 */
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Db, ExecutionFence, LlmCallResult } from '../../../../packages/db/index'
import {
  beginLlmCall,
  claim,
  configDigest,
  consecutiveSameAction,
  ExecutionRevokedError,
  finishLlmCall,
  insertDecision,
  insertGameEvent,
  lifetimeSpend,
  llmCallsLastHour,
  recentActionIds,
  recordModHealth,
  resolveRun,
  runIdentity,
  ticksSinceLastDecision,
  type Scope,
} from '../../../../packages/db/index'
import { admittedFence } from './capture-test'
import { resetPlayers, resetUsers, seedSim, testDbUrl } from './test-db'

describe('operational model-call counter (postgres)', () => {
  const client = postgres(testDbUrl(), { max: 4 })
  const db = drizzle(client) as Db
  const prefix = `counter-${process.pid}-${Date.now()}`
  const userId = `${prefix}-owner`
  const scope: Scope = [`${prefix}-player`, '1']
  let fence: ExecutionFence
  let runId = ''

  const identity = runIdentity({
    provider: 'openrouter',
    model: 'model-a',
    params: {},
    codeVersion: null,
  })
  const request = (overrides: Record<string, string> = {}) => ({
    runId,
    provider: 'openrouter',
    requestedModel: 'model-a',
    ...overrides,
  })
  const settled = (overrides: Partial<LlmCallResult> = {}): LlmCallResult => ({
    servedModel: 'openrouter/model-a',
    generationId: null,
    finishReason: 'stop',
    latencyMs: 12,
    promptTokens: 10,
    completionTokens: 5,
    reasoningTokens: 0,
    cachedPromptTokens: 0,
    totalTokens: 15,
    costUsd: null,
    rawUsage: null,
    responseText: null,
    reasoningText: null,
    ...overrides,
  })

  interface AttemptRow {
    id: string
    provider: string
    requested_model: string
    served_model: string | null
    outcome: string
    error: string | null
    cost_usd: string | null
    completed_at: Date | null
  }
  const attempts = async () =>
    (await db.execute(sql`
      SELECT id::text, provider, requested_model, served_model, outcome, error,
             cost_usd, completed_at
      FROM llm_call
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
      ORDER BY id`)) as unknown as AttemptRow[]

  beforeEach(async () => {
    await resetPlayers(db, `${prefix}%`)
    await seedSim(db, userId, scope, { status: 'enabled', model: 'model-a' })
    fence = await admittedFence(db, userId, scope, 0)
    runId = await resolveRun(db, scope, identity)
  })

  afterEach(async () => { await resetPlayers(db, `${prefix}%`) })

  afterAll(async () => {
    await resetPlayers(db, `${prefix}%`)
    await resetUsers(db, `${prefix}%`)
    await client.end()
  })

  it('admits every physical attempt against the exact cap, including a logical retry', async () => {
    await expect(beginLlmCall(db, fence, 1, request())).resolves.toMatch(/^[1-9]\d*$/)
    // A retry is a second PHYSICAL attempt and must count as one — ARCHITECTURE.md §6/§7.
    await expect(beginLlmCall(db, fence, 1, request())).resolves.toBeNull()
    await expect(llmCallsLastHour(db, scope)).resolves.toBe(1)
  })

  it('serializes concurrent attempts at the exact cap', async () => {
    const claims = await Promise.all(
      Array.from({ length: 8 }, () => beginLlmCall(db, fence, 3, request())),
    )

    expect(claims.filter(Boolean)).toHaveLength(3)
    await expect(llmCallsLastHour(db, scope)).resolves.toBe(3)
  })

  it('settles exactly one attempt once, and leaves a newer attempt untouched', async () => {
    const first = await beginLlmCall(db, fence, 3, request())
    expect(first).toMatch(/^[1-9]\d*$/)
    await expect(
      finishLlmCall(db, scope, first!, { outcome: 'ok', result: settled() }),
    ).resolves.toBe(true)
    // The row is no longer `pending`, so a late duplicate settlement changes nothing.
    await expect(
      finishLlmCall(db, scope, first!, { outcome: 'error', error: 'late duplicate' }),
    ).resolves.toBe(false)

    const second = await beginLlmCall(db, fence, 3, request({ requestedModel: 'model-b' }))
    expect(second).toMatch(/^[1-9]\d*$/)
    await expect(
      finishLlmCall(db, scope, second!, { outcome: 'error', error: 'upstream timeout' }),
    ).resolves.toBe(true)

    expect(await attempts()).toEqual([
      expect.objectContaining({
        id: first,
        provider: 'openrouter',
        requested_model: 'model-a',
        served_model: 'openrouter/model-a',
        outcome: 'ok',
        error: null,
      }),
      expect.objectContaining({
        id: second,
        requested_model: 'model-b',
        served_model: null,
        outcome: 'error',
        error: 'upstream timeout',
      }),
    ])
  })

  it('sums exact lifetime spend across served models, in decimal', async () => {
    for (const [model, cost] of [['served/model-a', '0.002'], ['served/model-b', '0.003']] as const) {
      const id = await beginLlmCall(db, fence, 8, request())
      await finishLlmCall(db, scope, id!, {
        outcome: 'ok',
        result: settled({ servedModel: model, costUsd: cost }),
      })
    }
    // Exact strings the whole way: 0.002 + 0.003 through a float is 0.005000000000000001.
    await expect(lifetimeSpend(db, scope)).resolves.toBe('0.005')

    // A failed attempt costs nothing and must not be invented into the total.
    const failed = await beginLlmCall(db, fence, 8, request())
    await finishLlmCall(db, scope, failed!, { outcome: 'error', error: 'upstream timeout' })
    await expect(lifetimeSpend(db, scope)).resolves.toBe('0.005')
  })

  it('journals one witnessed-autonomy act idempotently under concurrent delivery', async () => {
    const record = {
      outcome: 'act' as const,
      idempotencyKey: 'witnessed_autonomy:autonomy-event',
      causedBy: 'a'.repeat(64),
      actionId: 'a'.repeat(64),
      actionLabel: 'Serve dinner',
      absTicks: 123,
      simDay: 4,
      simHour: 18,
    }
    const ids = await Promise.all(
      Array.from({ length: 8 }, () => insertDecision(db, fence, runId, record)),
    )
    // Exactly one insert wins; every other delivery is a retry, and a retry is a success.
    expect(ids.filter((id) => id !== null)).toHaveLength(1)

    const rows = (await db.execute(sql`
      SELECT outcome, idempotency_key, action_id, action_label, abs_ticks::text
      FROM decision
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}`)) as unknown as {
      outcome: string
      idempotency_key: string
      action_id: string
      action_label: string
      abs_ticks: string
    }[]
    expect(rows).toEqual([
      {
        outcome: 'act',
        idempotency_key: 'witnessed_autonomy:autonomy-event',
        action_id: 'a'.repeat(64),
        action_label: 'Serve dinner',
        abs_ticks: '123',
      },
    ])
  })

  it('includes life-management actions while keeping reflection outside action history', async () => {
    const eat = 'b'.repeat(64)
    const reward = 'c'.repeat(64)
    await insertDecision(db, fence, runId, {
      outcome: 'act', actionId: eat, actionLabel: 'Eat Leftovers',
    })
    await insertDecision(db, fence, runId, {
      outcome: 'act', actionId: reward, actionLabel: 'Claim Reward',
      description: 'I claim the reward.',
    })
    // A reflection costs a model call and is a first-class outcome, but it named no action.
    await insertDecision(db, fence, runId, { outcome: 'reflect', causedBy: 'reflect' })
    await insertDecision(db, fence, runId, {
      outcome: 'act', actionId: eat, actionLabel: 'Eat Leftovers',
    })

    await expect(recentActionIds(db, scope, 10)).resolves.toEqual([eat, reward, eat])
    await expect(consecutiveSameAction(db, scope, eat)).resolves.toBe(1)
  })

  it('excludes the server\'s own refusals from every clock that paces the Sim', async () => {
    const acted = 'd'.repeat(64)
    await insertDecision(db, fence, runId, {
      outcome: 'act', actionId: acted, actionLabel: 'Read Book',
    })
    // A refusal gets a row so the record survives it, and paces nothing — LIVED_OUTCOMES.
    for (const outcome of ['budget', 'no_lease', 'capacity', 'deadline'] as const) {
      await insertDecision(db, fence, runId, { outcome, actionId: 'e'.repeat(64) })
    }

    await expect(recentActionIds(db, scope, 10)).resolves.toEqual([acted])
    await expect(consecutiveSameAction(db, scope, acted)).resolves.toBe(1)
  })

  it('paces the tempo clock in SIM TICKS by responses to raw events only, never by hops', async () => {
    const NOW = 500_000
    // Never lived: nothing to pace by.
    await expect(ticksSinceLastDecision(db, scope, NOW)).resolves.toBeNull()

    // The Sim answered a real world event 120 sim-minutes ago (180,000 ticks).
    const eventId = await insertGameEvent(db, fence, runId, {
      type: 'mood_changed', urgent: false,
    })
    await insertDecision(db, fence, runId, {
      outcome: 'act', actionId: 'a'.repeat(64), actionLabel: 'Cook', absTicks: NOW - 180_000,
    }, eventId)
    expect(await ticksSinceLastDecision(db, scope, NOW)).toBe(180_000)

    // The chain's resumed hops settle with no event of their own: still LIVED — the loop guard
    // and the novelty damper count them below — but tempo paces responses to RAW events, so a
    // drill-down mid-chain must never re-arm the gate against the world.
    const hop = 'b'.repeat(64)
    await insertDecision(db, fence, runId, {
      outcome: 'act', actionId: hop, actionLabel: 'Cook > Grilled Cheese', absTicks: NOW - 1_000,
    })
    // Refusals never pace anything, even when they settle a real event.
    await insertDecision(db, fence, runId, { outcome: 'capacity', absTicks: NOW - 500 }, eventId)
    expect(await ticksSinceLastDecision(db, scope, NOW)).toBe(180_000)
    await expect(recentActionIds(db, scope, 10)).resolves.toEqual([hop, 'a'.repeat(64)])
    await expect(consecutiveSameAction(db, scope, hop)).resolves.toBe(1)

    // The other direction: the next response to a raw event re-arms the clock at once.
    const nextEvent = await insertGameEvent(db, fence, runId, {
      type: 'mood_changed', urgent: false,
    })
    await insertDecision(db, fence, runId, { outcome: 'noop', absTicks: NOW - 100 }, nextEvent)
    expect(await ticksSinceLastDecision(db, scope, NOW)).toBe(100)

    // A save reload moves the world clock BACKWARDS past the paced row: the delta goes
    // negative and the gate treats it as elapsed — the restored timeline has genuinely waited.
    expect(await ticksSinceLastDecision(db, scope, NOW - 200)).toBeLessThan(0)
  })

  it('paces a chain from the event it answered, never from the act it committed to', async () => {
    const NOW = 500_000
    const eventId = await insertGameEvent(db, fence, runId, {
      type: 'mood_changed', urgent: false,
    })
    // Hop 0 answers the event. Everything after it is the same deliberate response continuing.
    await insertDecision(db, fence, runId, {
      outcome: 'act', actionId: 'a'.repeat(64), actionLabel: 'Cook', absTicks: NOW - 180_000,
    }, eventId)
    // The chain drills down for two sim-hours and then COMMITS: the last hop is a real act the
    // Sim went and did, and it still settles no event. Re-arming here would buy a slow chain a
    // fresh interval of quiet and let our own tool loop set the world's interrupt rate.
    await insertDecision(db, fence, runId, {
      outcome: 'act', actionId: 'b'.repeat(64), actionLabel: 'Cook >', absTicks: NOW - 90_000,
    })
    await insertDecision(db, fence, runId, {
      outcome: 'act',
      actionId: 'c'.repeat(64),
      actionLabel: 'Cook > Grilled Cheese',
      absTicks: NOW - 1_500,
    })

    expect(await ticksSinceLastDecision(db, scope, NOW)).toBe(180_000)
  })

  it('upserts the current generation-fenced mod-health snapshot in place', async () => {
    expect(await recordModHealth(db, fence, runId, {
      zone_generation: 4, healthy: false, components: {}, errors: ['state bus missing'],
    }, false)).toBe(true)
    const newerFence = await admittedFence(db, userId, scope, 0, {
      captureSessionId: fence.captureSessionId,
      captureSequence: '2',
    })
    expect(await recordModHealth(db, newerFence, runId, {
      zone_generation: 5, healthy: true, components: {}, errors: [],
    }, true)).toBe(true)
    // The earlier request is no longer the admitted one, so its delayed report is refused.
    expect(await recordModHealth(db, fence, runId, {
      zone_generation: 4, healthy: false, components: {}, errors: ['delayed request'],
    }, false)).toBe(false)

    const rows = (await db.execute(sql`
      SELECT run_id::text, zone_generation, healthy, snapshot
      FROM mod_health
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}`)) as unknown as {
      run_id: string
      zone_generation: number
      healthy: boolean
      snapshot: Record<string, unknown>
    }[]
    expect(rows).toEqual([
      {
        run_id: runId,
        zone_generation: 5,
        healthy: true,
        snapshot: { zone_generation: 5, healthy: true, components: {}, errors: [] },
      },
    ])
  })

  it('invalidates the run in the same statement that records an unhealthy runtime', async () => {
    expect(await recordModHealth(db, fence, runId, {
      zone_generation: 2, healthy: false, components: {}, errors: ['state bus missing'],
    }, false)).toBe(true)

    const rows = await db.execute(sql`
      SELECT valid, invalid_reason FROM run WHERE run_id = ${runId}::uuid`) as {
      valid: boolean
      invalid_reason: string | null
    }[]
    expect(rows[0]).toEqual({ valid: false, invalid_reason: 'required_mod_runtime_unhealthy' })
  })

  it('rejects every stale positive mutation after control advances', async () => {
    await db.execute(sql`
      UPDATE sim SET status = 'paused', control_epoch = 1
      WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}`)

    await expect(recordModHealth(db, fence, runId, {
      zone_generation: 8, healthy: true, components: {}, errors: [],
    }, true)).resolves.toBe(false)
    await expect(
      insertDecision(db, fence, runId, {
        outcome: 'act',
        idempotencyKey: 'stale-decision',
        actionId: 'f'.repeat(64),
      }),
    ).rejects.toBeInstanceOf(ExecutionRevokedError)
    await expect(beginLlmCall(db, fence, 3, request()))
      .rejects.toBeInstanceOf(ExecutionRevokedError)
    await expect(claim(db, 'stale-dedupe', fence)).resolves.toBe('revoked')

    const rows = (await db.execute(sql`
      SELECT
        (SELECT count(*) FROM mod_health
          WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]})::int AS health,
        (SELECT count(*) FROM decision
          WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]})::int AS decisions,
        (SELECT count(*) FROM event_dedupe
          WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]})::int AS dedupe,
        (SELECT count(*) FROM llm_call
          WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]})::int AS calls`)) as {
      health: number
      decisions: number
      dedupe: number
      calls: number
    }[]
    expect(rows[0]).toEqual({ health: 0, decisions: 0, dedupe: 0, calls: 0 })
  })

  it('returns the same run for the same configuration and a new one for a new model', async () => {
    await expect(resolveRun(db, scope, identity)).resolves.toBe(runId)
    const switched = await resolveRun(db, scope, runIdentity({
      provider: 'openrouter', model: 'model-b', params: {}, codeVersion: null,
    }))
    expect(switched).not.toBe(runId)
    // Switching back returns to the SAME run: the same configuration is the same condition.
    await expect(resolveRun(db, scope, identity)).resolves.toBe(runId)
    expect(configDigest({ provider: 'openrouter', model: 'model-b', params: {}, codeVersion: null }))
      .toBe(identity.configDigest)
  })
})

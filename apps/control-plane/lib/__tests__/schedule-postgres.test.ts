import { drizzle } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import {
  commitMemoryWork,
  commitSoulWork,
  commitStageFinalPeriod,
  commitStageWork,
  prepareSchedules,
  releaseScheduledWork,
  reserveScheduledWork,
  scopeKey,
  type Scope,
} from '../../../../packages/db/ledger'
import { registerSim } from '../control'
import { loadMemories } from '../memories'
import { loadRecentLife } from '../recent-life'
import { testDbUrl } from './test-db'

const url = testDbUrl()
const describeDb = url ? describe : describe.skip

describeDb('durable scheduled work (postgres)', () => {
  const client = postgres(url, { max: 6 })
  const db = drizzle(client)
  const PLAYER = `schedule-${process.pid}-${Date.now()}`
  const DAY = 2_160_000
  const scope = (simId: string): Scope => [PLAYER, simId]
  const options = (owner: string, observedStage: number | null = 2) => ({
    memoryIntervalTicks: DAY,
    soulIntervalTicks: DAY,
    observedStage,
    claimOwner: owner,
    claimTtlSeconds: 60,
    aspirationStage: 3,
  })

  const clean = async () => {
    await db.execute(sql`DELETE FROM sim.scheduled_work WHERE player_id = ${PLAYER}`)
    await db.execute(sql`DELETE FROM sim.memory WHERE player_id = ${PLAYER}`)
    await db.execute(sql`DELETE FROM sim.decision_log WHERE scope LIKE ${`${PLAYER}\u001F%`}`)
    await db.execute(sql`DELETE FROM sim.config WHERE player_id = ${PLAYER}`)
  }

  beforeEach(clean)
  afterAll(async () => { await clean(); await client.end() })

  async function register(simId: string, nowTicks = 0, stage = 2) {
    await registerSim(db, 'schedule-owner', { playerId: PLAYER, simId }, {})
    await prepareSchedules(db, scope(simId), nowTicks, 100, stage)
    await reserveScheduledWork(db, scope(simId), nowTicks, options(`seed-${simId}`, stage))
  }

  async function insertDecision(simId: string, label: string, absTicks: number): Promise<number> {
    const rows = await db.execute(sql`
      INSERT INTO sim.decision_log (scope, action_label, abs_ticks, ts)
      VALUES (${scopeKey(scope(simId))}, ${label}, ${absTicks}, 1)
      RETURNING id`) as { id: number | string }[]
    return Number(rows[0]?.id ?? 0)
  }

  it('initializes first-seen cutoffs and stage at nowTicks without inventing due work', async () => {
    await registerSim(db, 'schedule-owner', { playerId: PLAYER, simId: 'first' }, {})
    const state = await prepareSchedules(db, scope('first'), 10 * DAY, 100)
    const reserved = await reserveScheduledWork(
      db, scope('first'), 10 * DAY, options('first-seen', 2),
    )

    expect(state).toMatchObject({
      memoryPeriod: 0,
      memoryWindowStartTicks: 10 * DAY,
      soulPeriod: 0,
      soulReflectionAtTicks: 10 * DAY,
    })
    expect(reserved).toEqual({ memory: null, soul: null, stage: null })
    const rows = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks FROM sim.config
      WHERE player_id = ${PLAYER} AND sim_id = 'first'`)
    expect(rows[0]).toMatchObject({ memory_stage: 2, stage_start_ticks: String(10 * DAY) })
  })

  it('does not expose a reserved boundary and release retries the exact work id and window', async () => {
    await register('release')
    const first = await reserveScheduledWork(
      db, scope('release'), 2 * DAY, options('provider-error'),
    )
    expect(first.memory).not.toBeNull()
    expect(first.soul).not.toBeNull()

    const before = await db.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks,
             soul_reflection_period, soul_reflection_at_ticks
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'release'`)
    expect(before[0]).toMatchObject({
      memory_flush_period: 0,
      memory_window_start_ticks: '0',
      soul_reflection_period: 0,
      soul_reflection_at_ticks: '0',
    })

    await releaseScheduledWork(db, first.memory!)
    await releaseScheduledWork(db, first.soul!)
    const retry = await reserveScheduledWork(
      db, scope('release'), 3 * DAY, options('blank-retry'),
    )
    expect(retry.memory).toMatchObject({
      workId: first.memory!.workId,
      windowStartTicks: 0,
      windowEndTicks: 2 * DAY,
      period: 1,
      attemptCount: 2,
    })
    expect(retry.soul).toMatchObject({
      workId: first.soul!.workId,
      windowStartTicks: 0,
      windowEndTicks: 2 * DAY,
      period: 1,
      attemptCount: 2,
    })
  })

  it('reclaims an expired crash claim with the same job and a new token', async () => {
    await register('crash')
    const first = await reserveScheduledWork(db, scope('crash'), 2 * DAY, options('crashed'))
    await db.execute(sql`
      UPDATE sim.scheduled_work SET claim_expires_at = 0
      WHERE work_id IN (${first.memory!.workId}, ${first.soul!.workId})`)

    const retry = await reserveScheduledWork(db, scope('crash'), 4 * DAY, options('reclaimer'))
    expect(retry.memory).toMatchObject({ workId: first.memory!.workId, attemptCount: 2 })
    expect(retry.memory!.claimToken).not.toBe(first.memory!.claimToken)
    expect(retry.soul).toMatchObject({ workId: first.soul!.workId, attemptCount: 2 })
  })

  it('allows only one concurrent owner per due lane', async () => {
    await register('race')
    const attempts = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      reserveScheduledWork(db, scope('race'), 2 * DAY, options(`worker-${index}`)),
    ))
    expect(attempts.filter((item) => item.memory !== null)).toHaveLength(1)
    expect(attempts.filter((item) => item.soul !== null)).toHaveLength(1)
    const rows = await db.execute(sql`
      SELECT lane, count(*)::int AS n FROM sim.scheduled_work
      WHERE player_id = ${PLAYER} AND sim_id = 'race' AND state = 'pending'
      GROUP BY lane ORDER BY lane`)
    expect(rows).toMatchObject([{ lane: 'memory', n: 1 }, { lane: 'soul', n: 1 }])
  })

  it('commits content and each visible schedule boundary atomically', async () => {
    await register('commit')
    const due = await reserveScheduledWork(db, scope('commit'), 2 * DAY, options('commit'))
    expect(await commitMemoryWork(db, scope('commit'), due.memory!, {
      stage: 'child', body: 'I learned to cook.',
    })).toBe(true)
    expect(await commitSoulWork(db, scope('commit'), due.soul!, 'I take care with new things.'))
      .toBe(true)

    const rows = await db.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks,
             soul_reflection_period, soul_reflection_at_ticks, soul
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'commit'`)
    expect(rows[0]).toMatchObject({
      memory_flush_period: 1,
      memory_window_start_ticks: String(2 * DAY),
      soul_reflection_period: 1,
      soul_reflection_at_ticks: String(2 * DAY),
      soul: 'I take care with new things.',
    })
  })

  it('partitions decisions sharing a boundary tick with a durable id cursor', async () => {
    const simId = 'cursor'
    await registerSim(db, 'schedule-owner', { playerId: PLAYER, simId }, {})
    const beforeWindow = await insertDecision(simId, 'Before the window', 0)
    const initialized = await prepareSchedules(db, scope(simId), 0, 100, 2)
    await reserveScheduledWork(db, scope(simId), 0, options('cursor-seed', 2))
    expect(initialized?.memoryCursorId).toBe(beforeWindow)

    const firstAtBoundary = await insertDecision(simId, 'First at boundary', DAY)
    const due = await reserveScheduledWork(db, scope(simId), DAY, options('cursor-flush', 2))
    expect(due.memory).toMatchObject({
      inputStartDecisionId: beforeWindow,
      inputEndDecisionId: firstAtBoundary,
    })
    const firstWindow = await loadRecentLife(
      db,
      { playerId: PLAYER, simId },
      {
        sinceAbsTicks: due.memory!.windowStartTicks,
        upToAbsTicks: due.memory!.windowEndTicks,
        afterDecisionId: due.memory!.inputStartDecisionId,
        throughDecisionId: due.memory!.inputEndDecisionId,
      },
    )
    expect(firstWindow.map((entry) => entry.action)).toEqual(['First at boundary'])
    expect(await commitMemoryWork(db, scope(simId), due.memory!, {
      stage: 'child', body: 'I reached the boundary.',
    })).toBe(true)

    const secondAtBoundary = await insertDecision(simId, 'Second at boundary', DAY)
    const liveWindow = await loadRecentLife(
      db,
      { playerId: PLAYER, simId },
      {
        sinceAbsTicks: DAY,
        upToAbsTicks: DAY,
        afterDecisionId: firstAtBoundary,
        throughDecisionId: secondAtBoundary,
      },
    )
    expect(liveWindow.map((entry) => entry.action)).toEqual(['Second at boundary'])
  })

  it('cancels discarded-future work and rebases branch-local memory and stage state on rewind', async () => {
    await register('rewind')
    await prepareSchedules(db, scope('rewind'), 8 * DAY, 200, 2)
    const future = await reserveScheduledWork(db, scope('rewind'), 8 * DAY, options('future'))
    expect(future.memory).not.toBeNull()

    await db.execute(sql`
      INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
      VALUES
        (${PLAYER}, 'rewind', 'period', 'toddler', 'shared period', 101, ${2 * DAY}),
        (${PLAYER}, 'rewind', 'period', 'child', 'discarded future', 102, ${7 * DAY}),
        (${PLAYER}, 'rewind', 'stage', 'child', 'discarded stage', NULL, ${2 * DAY}),
        (${PLAYER}, 'rewind', 'stage', 'infant', 'shared stage', NULL, ${DAY})`)
    const discardedCursor = await insertDecision('rewind', 'Discarded future decision', 7 * DAY)

    expect(await prepareSchedules(db, scope('rewind'), 3 * DAY, 150, 1)).toBeNull()
    const afterStale = await db.execute(sql`
      SELECT schedule_observed_at_ticks, schedule_captured_at, memory_stage
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'rewind'`)
    expect(afterStale[0]).toMatchObject({
      schedule_observed_at_ticks: String(8 * DAY),
      schedule_captured_at: 200,
      memory_stage: 2,
    })
    const staleWork = await db.execute(sql`
      SELECT state FROM sim.scheduled_work WHERE work_id = ${future.memory!.workId}`)
    expect(staleWork[0]).toMatchObject({ state: 'pending' })
    expect((await loadMemories(db, { playerId: PLAYER, simId: 'rewind' })))
      .toHaveLength(4)

    const rebased = await prepareSchedules(db, scope('rewind'), 3 * DAY, 300, 1)
    expect(rebased).toMatchObject({
      memoryPeriod: 0,
      memoryWindowStartTicks: 3 * DAY,
      memoryCursorId: discardedCursor,
      soulPeriod: 0,
      soulReflectionAtTicks: 3 * DAY,
    })
    const atRewind = await reserveScheduledWork(
      db, scope('rewind'), 3 * DAY, options('replacement'),
    )
    expect(atRewind.memory).toBeNull()
    expect(atRewind.soul).toBeNull()
    const rows = await db.execute(sql`
      SELECT state FROM sim.scheduled_work WHERE work_id = ${future.memory!.workId}`)
    expect(rows[0]).toMatchObject({ state: 'canceled' })
    const config = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'rewind'`)
    expect(config[0]).toMatchObject({ memory_stage: 1, stage_start_ticks: String(3 * DAY) })
    expect((await loadMemories(db, { playerId: PLAYER, simId: 'rewind' }))
      .map((memory) => memory.body)).toEqual(['shared period', 'shared stage'])

    const replacementId = await insertDecision('rewind', 'Replacement decision', 3 * DAY)
    const replacement = await loadRecentLife(
      db,
      { playerId: PLAYER, simId: 'rewind' },
      {
        sinceAbsTicks: 3 * DAY,
        upToAbsTicks: 3 * DAY,
        afterDecisionId: discardedCursor,
        throughDecisionId: replacementId,
      },
    )
    expect(replacement.map((entry) => entry.action)).toEqual(['Replacement decision'])
  })

  it('rejects an unknown memory kind at the fresh schema boundary', async () => {
    await registerSim(db, 'schedule-owner', { playerId: PLAYER, simId: 'invalid-kind' }, {})
    await expect(db.execute(sql`
      INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
      VALUES (${PLAYER}, 'invalid-kind', 'weekly', 'adult', 'ambiguous memory', 1, ${DAY})`))
      .rejects.toThrow()
  })

  it('rejects every incomplete memory-stage shape at the fresh schema boundary', async () => {
    await registerSim(db, 'schedule-owner', { playerId: PLAYER, simId: 'invalid-shape' }, {})
    await expect(db.execute(sql`
      UPDATE sim.config SET memory_stage = 2
      WHERE player_id = ${PLAYER} AND sim_id = 'invalid-shape'`)).rejects.toThrow()
    await expect(db.execute(sql`
      INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
      VALUES (${PLAYER}, 'invalid-shape', 'period', 'grownup', 'bad stage', 1, ${DAY})`))
      .rejects.toThrow()
    await expect(db.execute(sql`
      INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
      VALUES (${PLAYER}, 'invalid-shape', 'period', 'adult', 'missing period', NULL, ${DAY})`))
      .rejects.toThrow()
    await expect(db.execute(sql`
      INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
      VALUES (${PLAYER}, 'invalid-shape', 'stage', 'adult', 'stage with period', 1, ${DAY})`))
      .rejects.toThrow()
    await expect(db.execute(sql`
      INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
      VALUES (${PLAYER}, 'invalid-shape', 'stage', 'adult', 'missing ticks', NULL, NULL)`))
      .rejects.toThrow()
  })

  it('persists final-period and stage-summary as two retryable phases', async () => {
    await register('stage')
    const due = await reserveScheduledWork(db, scope('stage'), 8 * DAY, options('age-up', 3))
    expect(due.memory).toBeNull()
    expect(due.stage).toMatchObject({
      phase: 'final_period',
      fromStage: 2,
      toStage: 3,
      finalPeriodStartTicks: 0,
      finalPeriodEndTicks: 8 * DAY,
      period: 1,
    })

    const summaryPhase = await commitStageFinalPeriod(db, scope('stage'), due.stage!, {
      stage: 'child', body: 'I made a close friend.',
    })
    expect(summaryPhase).toMatchObject({
      workId: due.stage!.workId,
      phase: 'stage_summary',
    })
    const midway = await db.execute(sql`
      SELECT memory_stage, memory_flush_period, memory_window_start_ticks
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'stage'`)
    expect(midway[0]).toMatchObject({
      memory_stage: 2,
      memory_flush_period: 1,
      memory_window_start_ticks: String(8 * DAY),
    })

    // Simulate a blank/error after the final-period commit. The next attempt must not regenerate it.
    await releaseScheduledWork(db, summaryPhase!)
    const retry = await reserveScheduledWork(db, scope('stage'), 9 * DAY, options('stage-retry', 3))
    expect(retry.stage).toMatchObject({
      workId: due.stage!.workId,
      phase: 'stage_summary',
      transitionTicks: 8 * DAY,
      attemptCount: 2,
    })
    expect(retry.memory).toBeNull()
    expect(await commitStageWork(db, scope('stage'), retry.stage!, {
      stage: 'child', body: 'Friendship became important to me.',
    })).toBe(true)

    const final = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks, memory_window_start_ticks
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'stage'`)
    expect(final[0]).toMatchObject({
      memory_stage: 3,
      stage_start_ticks: String(8 * DAY),
      memory_window_start_ticks: String(8 * DAY),
    })
    const memories = await db.execute(sql`
      SELECT kind FROM sim.memory WHERE player_id = ${PLAYER} AND sim_id = 'stage' ORDER BY id`)
    expect(memories).toMatchObject([{ kind: 'period' }, { kind: 'stage' }])
  })

  it('commits a one-day stage boundary without fabricating a summary', async () => {
    await register('short')
    const due = await reserveScheduledWork(db, scope('short'), DAY, options('short-age-up', 3))
    expect(due.stage).toMatchObject({ phase: 'stage_summary', fromStage: 2, toStage: 3 })
    expect(await commitStageWork(db, scope('short'), due.stage!, null)).toBe(true)
    const config = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks, memory_window_start_ticks
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'short'`)
    expect(config[0]).toMatchObject({
      memory_stage: 3,
      stage_start_ticks: String(DAY),
      memory_window_start_ticks: String(DAY),
    })
    const memories = await db.execute(sql`
      SELECT 1 FROM sim.memory WHERE player_id = ${PLAYER} AND sim_id = 'short'`)
    expect(memories).toHaveLength(0)
  })
})

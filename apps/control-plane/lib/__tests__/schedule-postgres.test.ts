import { drizzle } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import {
  commitMemoryWork,
  commitSoulWork,
  commitStageFinalPeriod,
  commitStageWork,
  ExecutionRevokedError,
  prepareSchedules,
  releaseScheduledWork,
  reserveScheduledWork,
  scopeKey,
  type Scope,
} from '../../../../packages/db/ledger'
import type { Db, ExecutionFence } from '../../../../packages/db/index'
import { registerSim } from '../control'
import { loadMemories } from '../memories'
import { loadRecentLife } from '../recent-life'
import { admittedFence } from './capture-test'
import { testDbUrl } from './test-db'

describe('durable scheduled work (postgres)', () => {
  const client = postgres(testDbUrl(), { max: 6 })
  const db = drizzle(client) as Db
  const PLAYER = `schedule-${process.pid}-${Date.now()}`
  const DAY = 2_160_000
  const scope = (simId: string): Scope => [PLAYER, simId]
  const fences = new Map<string, ExecutionFence>()
  const fence = (simId: string): ExecutionFence => {
    const current = fences.get(simId)
    if (current === undefined) throw new Error(`missing admitted fence for ${simId}`)
    return current
  }
  const options = (observedStage: number | null = 2) => ({
    memoryIntervalTicks: DAY,
    soulIntervalTicks: DAY,
    observedStage,
    aspirationStage: 3,
  })

  const clean = async () => {
    await db.execute(sql`DELETE FROM sim.scheduled_work WHERE player_id = ${PLAYER}`)
    await db.execute(sql`DELETE FROM sim.memory WHERE player_id = ${PLAYER}`)
    await db.execute(sql`DELETE FROM sim.decision_log WHERE scope LIKE ${`${PLAYER}\u001F%`}`)
    await db.execute(sql`DELETE FROM sim.ingress_receipt WHERE player_id = ${PLAYER}`)
    await db.execute(sql`DELETE FROM sim.config WHERE player_id = ${PLAYER}`)
    await db.execute(sql`DELETE FROM sim.capture_session WHERE player_id = ${PLAYER}`)
    fences.clear()
  }

  beforeEach(clean)
  afterAll(async () => {
    await clean()
    await client.end()
  })

  async function register(simId: string, nowTicks = 0, stage = 2) {
    await registerSim(db, 'schedule-owner', { playerId: PLAYER, simId }, {})
    await db.execute(sql`
      UPDATE sim.config SET model = 'model-a', status = 'enabled'
      WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    fences.set(simId, await admittedFence(db, 'schedule-owner', scope(simId), 0))
    await prepareSchedules(db, fence(simId), nowTicks, stage)
    await reserveScheduledWork(db, fence(simId), nowTicks, options(stage))
  }

  async function insertDecision(simId: string, label: string, absTicks: number): Promise<number> {
    const rows = (await db.execute(sql`
      INSERT INTO sim.decision_log (scope, action_label, abs_ticks, ts)
      VALUES (${scopeKey(scope(simId))}, ${label}, ${absTicks}, 1)
      RETURNING id`)) as { id: number | string }[]
    return Number(rows[0]?.id ?? 0)
  }

  const recent = (simId: string, start: number, end: number, after: number, through: number) =>
    loadRecentLife(
      db,
      { playerId: PLAYER, simId },
      {
        sinceAbsTicks: start,
        upToAbsTicks: end,
        afterDecisionId: after,
        throughDecisionId: through,
      },
    )

  it('initializes first-seen cutoffs and stage at nowTicks without inventing due work', async () => {
    await registerSim(db, 'schedule-owner', { playerId: PLAYER, simId: 'first' }, {})
    await db.execute(sql`
      UPDATE sim.config SET model = 'model-a', status = 'enabled'
      WHERE player_id = ${PLAYER} AND sim_id = 'first'`)
    fences.set('first', await admittedFence(db, 'schedule-owner', scope('first'), 0))
    const state = await prepareSchedules(db, fence('first'), 10 * DAY, null)
    const reserved = await reserveScheduledWork(db, fence('first'), 10 * DAY, options(2))

    expect(state).toMatchObject({
      memoryPeriod: 0,
      memoryWindowStartTicks: 10 * DAY,
      soulPeriod: 0,
      soulReflectionAtTicks: 10 * DAY,
      soul: null,
    })
    expect(reserved).toEqual({ memory: null, soul: null, stage: null })
    const rows = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks FROM sim.config
      WHERE player_id = ${PLAYER} AND sim_id = 'first'`)
    expect(rows[0]).toMatchObject({
      memory_stage: 2,
      stage_start_ticks: String(10 * DAY),
    })
  })

  it('does not expose a reserved boundary and release retries the exact work id and window', async () => {
    await register('release')
    const first = await reserveScheduledWork(db, fence('release'), 2 * DAY, options())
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
    const retry = await reserveScheduledWork(db, fence('release'), 3 * DAY, options())
    for (const lane of ['memory', 'soul'] as const) {
      expect(retry[lane]).toMatchObject({
        workId: first[lane]!.workId,
        windowStartTicks: 0,
        windowEndTicks: 2 * DAY,
        period: 1,
        attemptCount: 2,
      })
    }
    expect(
      await commitMemoryWork(db, retry.memory!, {
        stage: 'child',
        body: 'I learned to cook.',
      }),
    ).toBe(true)
    expect(await commitSoulWork(db, retry.soul!, 'I try new things.')).toBe(true)
    const committed = await db.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks,
             soul_reflection_period, soul_reflection_at_ticks, soul
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'release'`)
    expect(committed[0]).toMatchObject({
      memory_flush_period: 1,
      memory_window_start_ticks: String(2 * DAY),
      soul_reflection_period: 1,
      soul_reflection_at_ticks: String(2 * DAY),
      soul: 'I try new things.',
    })

    await prepareSchedules(db, fence('release'), 4 * DAY, 2)
    await prepareSchedules(db, fence('release'), 2 * DAY, 2)
    expect(await loadMemories(db, { playerId: PLAYER, simId: 'release' })).toEqual([])
  })

  it('allows only one concurrent reservation per due lane', async () => {
    await register('race')
    const attempts = await Promise.all(Array.from({ length: 8 }, () => reserveScheduledWork(db, fence('race'), 2 * DAY, options())))
    expect(attempts.filter((item) => item.memory !== null)).toHaveLength(1)
    expect(attempts.filter((item) => item.soul !== null)).toHaveLength(1)
    const rows = await db.execute(sql`
      SELECT lane, count(*)::int AS n FROM sim.scheduled_work
      WHERE player_id = ${PLAYER} AND sim_id = 'race' AND state = 'pending'
      GROUP BY lane ORDER BY lane`)
    expect(rows).toMatchObject([
      { lane: 'memory', n: 1 },
      { lane: 'soul', n: 1 },
    ])
  })

  it('partitions decisions sharing a boundary tick with a durable id cursor', async () => {
    const simId = 'cursor'
    await registerSim(db, 'schedule-owner', { playerId: PLAYER, simId }, {})
    await db.execute(sql`
      UPDATE sim.config SET model = 'model-a', status = 'enabled'
      WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    fences.set(simId, await admittedFence(db, 'schedule-owner', scope(simId), 0))
    const beforeWindow = await insertDecision(simId, 'Before the window', 0)
    const initialized = await prepareSchedules(db, fence(simId), 0, 2)
    await reserveScheduledWork(db, fence(simId), 0, options(2))
    expect(initialized?.memoryCursorId).toBe(beforeWindow)

    const firstAtBoundary = await insertDecision(simId, 'First at boundary', DAY)
    const due = await reserveScheduledWork(db, fence(simId), DAY, options(2))
    expect(due.memory).toMatchObject({
      inputStartDecisionId: beforeWindow,
      inputEndDecisionId: firstAtBoundary,
    })
    const firstWindow = await recent(
      simId,
      due.memory!.windowStartTicks,
      due.memory!.windowEndTicks,
      due.memory!.inputStartDecisionId,
      due.memory!.inputEndDecisionId,
    )
    expect(firstWindow.map((entry) => entry.actionLabel)).toEqual(['First at boundary'])
    expect(
      await commitMemoryWork(db, due.memory!, {
        stage: 'child',
        body: 'I reached the boundary.',
      }),
    ).toBe(true)
    const cursor = await db.execute(sql`
      SELECT memory_cursor_id FROM sim.config
      WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    expect(cursor[0]).toMatchObject({
      memory_cursor_id: String(firstAtBoundary),
    })

    const secondAtBoundary = await insertDecision(simId, 'Second at boundary', DAY)
    const liveWindow = await recent(simId, DAY, DAY, firstAtBoundary, secondAtBoundary)
    expect(liveWindow.map((entry) => entry.actionLabel)).toEqual(['Second at boundary'])
  })

  it('cancels discarded-future work and rebases branch-local memory and stage state on rewind', async () => {
    await register('rewind')
    const oldFence = fence('rewind')
    await prepareSchedules(db, oldFence, 8 * DAY, 2)
    const future = await reserveScheduledWork(db, oldFence, 8 * DAY, options())
    expect(future.memory).not.toBeNull()

    await db.execute(sql`
      INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
      VALUES
        (${PLAYER}, 'rewind', 'period', 'toddler', 'shared period', 101, ${2 * DAY}),
        (${PLAYER}, 'rewind', 'period', 'child', 'discarded future', 102, ${7 * DAY}),
        (${PLAYER}, 'rewind', 'stage', 'child', 'discarded stage', NULL, ${2 * DAY}),
        (${PLAYER}, 'rewind', 'stage', 'infant', 'shared stage', NULL, ${DAY})`)
    const discardedCursor = await insertDecision('rewind', 'Discarded future decision', 7 * DAY)

    const currentFence = await admittedFence(db, 'schedule-owner', scope('rewind'), 0, {
      captureSessionId: oldFence.captureSessionId,
      captureSequence: '2',
    })
    fences.set('rewind', currentFence)
    await expect(
      prepareSchedules(db, oldFence, 3 * DAY, 1),
    ).rejects.toBeInstanceOf(ExecutionRevokedError)
    const afterStale = await db.execute(sql`
      SELECT schedule_observed_at_ticks, memory_stage
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'rewind'`)
    expect(afterStale[0]).toMatchObject({
      schedule_observed_at_ticks: String(8 * DAY),
      memory_stage: 2,
    })
    const staleWork = await db.execute(sql`
      SELECT state
      FROM sim.scheduled_work WHERE work_id = ${future.memory!.workId}`)
    expect(staleWork[0]).toMatchObject({ state: 'pending' })
    expect(await loadMemories(db, { playerId: PLAYER, simId: 'rewind' })).toHaveLength(4)

    const rebased = await prepareSchedules(db, currentFence, 3 * DAY, 1)
    expect(rebased).toMatchObject({
      memoryPeriod: 0,
      memoryWindowStartTicks: 3 * DAY,
      memoryCursorId: discardedCursor,
      soulPeriod: 0,
      soulReflectionAtTicks: 3 * DAY,
      soul: null,
    })
    const atRewind = await reserveScheduledWork(db, fence('rewind'), 3 * DAY, options())
    expect(atRewind.memory).toBeNull()
    expect(atRewind.soul).toBeNull()
    const rows = await db.execute(sql`
      SELECT state FROM sim.scheduled_work WHERE work_id = ${future.memory!.workId}`)
    expect(rows[0]).toMatchObject({ state: 'canceled' })
    const config = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'rewind'`)
    expect(config[0]).toMatchObject({
      memory_stage: 1,
      stage_start_ticks: String(3 * DAY),
    })
    expect((await loadMemories(db, { playerId: PLAYER, simId: 'rewind' })).map((memory) => memory.body)).toEqual(['shared period', 'shared stage'])

    const replacementId = await insertDecision('rewind', 'Replacement decision', 3 * DAY)
    const replacement = await recent('rewind', 3 * DAY, 3 * DAY, discardedCursor, replacementId)
    expect(replacement.map((entry) => entry.actionLabel)).toEqual(['Replacement decision'])
  })

  it.each([
    ['after', 5 * DAY, false],
    ['before', 3 * DAY, true],
  ] as const)('%s-boundary teen rewind preserves exact aspiration ownership', async (boundary, rewindTicks, canceled) => {
    const simId = `teen-${boundary}`
    await register(simId)
    const longMemory = { ...options(2), memoryIntervalTicks: 100 * DAY }
    const reserveTeen = (ticks: number) =>
      reserveScheduledWork(db, fence(simId), ticks, {
        ...options(3),
        memoryIntervalTicks: 100 * DAY,
        soulIntervalTicks: 100 * DAY,
      })
    await prepareSchedules(db, fence(simId), DAY, 2)
    const unrelated = await reserveScheduledWork(db, fence(simId), DAY, longMemory)

    await prepareSchedules(db, fence(simId), 2 * DAY, 3)
    const firstStage = await reserveTeen(2 * DAY)
    const unrelatedRow = await db.execute(sql`
      SELECT depends_on_work_id FROM sim.scheduled_work WHERE work_id = ${unrelated.soul!.workId}`)
    expect(unrelatedRow[0]).toMatchObject({ depends_on_work_id: null })
    expect(await commitSoulWork(db, unrelated.soul!, 'I reflect on childhood.')).toBe(true)
    expect((await reserveTeen(2 * DAY)).soul).toBeNull()
    expect(await commitStageWork(db, firstStage.stage!, null)).toBe(true)
    await prepareSchedules(db, fence(simId), 4 * DAY, 3)
    const forced = await reserveTeen(4 * DAY)
    expect(forced.soul).toMatchObject({
      dependsOnWorkId: firstStage.stage!.workId,
    })
    expect(await commitSoulWork(db, forced.soul!, 'I want to shape a creative life.')).toBe(true)
    await db.execute(sql`
      UPDATE sim.scheduled_work SET aspiration_applied = true
      WHERE work_id = ${forced.soul!.workId}`)

    await prepareSchedules(db, fence(simId), 8 * DAY, 3)
    const rewound = await prepareSchedules(db, fence(simId), rewindTicks, 3)
    const owned = await db.execute(sql`
      SELECT state, aspiration_applied FROM sim.scheduled_work
      WHERE work_id = ${forced.soul!.workId}`)
    expect(owned[0]).toMatchObject({
      state: canceled ? 'canceled' : 'completed',
      aspiration_applied: true,
    })
    expect(rewound?.soul).toBe(canceled ? 'I reflect on childhood.' : 'I want to shape a creative life.')
    const replacement = await reserveTeen(rewindTicks)
    if (!canceled) {
      expect(replacement.soul).toBeNull()
      return
    }
    expect(replacement.stage).toBeNull()
    expect(replacement.soul).toMatchObject({
      dependsOnWorkId: firstStage.stage!.workId,
    })
    expect(replacement.soul!.workId).not.toBe(forced.soul!.workId)
  })

  it('rejects invalid memory, config, and aspiration-work shapes at the schema boundary', async () => {
    await registerSim(db, 'schedule-owner', { playerId: PLAYER, simId: 'invalid-shape' }, {})
    const invalidMemories = [
      {
        label: 'unknown kind',
        kind: 'weekly',
        stage: 'adult',
        period: 1,
        ticks: DAY,
      },
      {
        label: 'unknown stage',
        kind: 'period',
        stage: 'grownup',
        period: 1,
        ticks: DAY,
      },
      {
        label: 'period without period number',
        kind: 'period',
        stage: 'adult',
        period: null,
        ticks: DAY,
      },
      {
        label: 'stage with period number',
        kind: 'stage',
        stage: 'adult',
        period: 1,
        ticks: DAY,
      },
      {
        label: 'stage without ticks',
        kind: 'stage',
        stage: 'adult',
        period: null,
        ticks: null,
      },
      {
        label: 'negative ticks',
        kind: 'stage',
        stage: 'adult',
        period: null,
        ticks: -1,
      },
    ] as const
    for (const row of invalidMemories) {
      await expect(
        db.execute(sql`
        INSERT INTO sim.memory (player_id, sim_id, kind, stage, body, period, abs_ticks)
        VALUES (${PLAYER}, 'invalid-shape', ${row.kind}, ${row.stage}, ${row.label},
                ${row.period}, ${row.ticks})`),
        row.label,
      ).rejects.toThrow()
    }
    await expect(
      db.execute(sql`
      UPDATE sim.config SET memory_stage = 2
      WHERE player_id = ${PLAYER} AND sim_id = 'invalid-shape'`),
    ).rejects.toThrow()
    await expect(
      db.execute(sql`
      INSERT INTO sim.scheduled_work
        (player_id, sim_id, lane, kind, phase, window_start_ticks, window_end_ticks,
         input_start_ticks, input_start_decision_id, input_end_decision_id, aspiration_applied)
      VALUES (${PLAYER}, 'invalid-shape', 'memory', 'memory_period', 'generate', 0, ${DAY},
              0, 0, 0, true)`),
    ).rejects.toThrow()
  })

  it('persists final-period and stage-summary as two retryable phases', async () => {
    await register('stage')
    const due = await reserveScheduledWork(db, fence('stage'), 8 * DAY, options(3))
    expect(due.memory).toBeNull()
    expect(due.stage).toMatchObject({
      phase: 'final_period',
      fromStage: 2,
      toStage: 3,
      finalPeriodStartTicks: 0,
      finalPeriodEndTicks: 8 * DAY,
      period: 1,
    })

    const summaryPhase = await commitStageFinalPeriod(db, due.stage!, {
      stage: 'child',
      body: 'I made a close friend.',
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
    await releaseScheduledWork(db, summaryPhase!)
    const retry = await reserveScheduledWork(db, fence('stage'), 9 * DAY, options(3))
    expect(retry.stage).toMatchObject({
      workId: due.stage!.workId,
      phase: 'stage_summary',
      transitionTicks: 8 * DAY,
      attemptCount: 2,
    })
    expect(retry.memory).toBeNull()
    expect(
      await commitStageWork(db, retry.stage!, {
        stage: 'child',
        body: 'Friendship became important to me.',
      }),
    ).toBe(true)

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

    await register('short')
    const short = await reserveScheduledWork(db, fence('short'), DAY, options(3))
    expect(short.stage).toMatchObject({
      phase: 'stage_summary',
      fromStage: 2,
      toStage: 3,
    })
    expect(await commitStageWork(db, short.stage!, null)).toBe(true)
    const shortConfig = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks, memory_window_start_ticks
      FROM sim.config WHERE player_id = ${PLAYER} AND sim_id = 'short'`)
    expect(shortConfig[0]).toMatchObject({
      memory_stage: 3,
      stage_start_ticks: String(DAY),
      memory_window_start_ticks: String(DAY),
    })
    const shortMemories = await db.execute(sql`
      SELECT 1 FROM sim.memory WHERE player_id = ${PLAYER} AND sim_id = 'short'`)
    expect(shortMemories).toHaveLength(0)
  })
})

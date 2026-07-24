/**
 * The durable reflection schedule, against the real database.
 *
 * One forward-only, exactly-once, reclaimable reservation per due lane, and a `memory` table that
 * only a committed job may write into. The three properties this suite exists for:
 *
 *   - a reservation NEVER moves the Sim's committed boundary — only a commit does, so a crashed
 *     attempt retries the same job, the same period and the same exact tick window;
 *   - a stage transition owns no memory window of its own: it SPAWNS an ordinary memory job and
 *     waits on it, which is exactly what `depends_on_job_id` already models;
 *   - a save reload retires the compression of the future it discarded, without deleting the
 *     record of it — and that same invalidation restores the soul the Sim had before it.
 */
import { drizzle } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import {
  advanceStageAfterMemory,
  commitMemoryWork,
  commitSoulWork,
  commitStageWork,
  ExecutionRevokedError,
  prepareSchedules,
  releaseScheduledWork,
  reserveScheduledWork,
  resolveRun,
  runIdentity,
  type Scope,
} from '../../../../packages/db/index'
import type { Db, ExecutionFence } from '../../../../packages/db/index'
import { registerSim } from '../control'
import { currentSoul, loadMemories } from '../memories'
import { loadRecentLife } from '../recent-life'
import { admittedFence } from './capture-test'
import { resetPlayers, resetUsers, seedPlayer, testDbUrl } from './test-db'

describe('durable scheduled work (postgres)', () => {
  const client = postgres(testDbUrl(), { max: 6 })
  const db = drizzle(client) as Db
  const PREFIX = `schedule-${process.pid}-${Date.now()}`
  const PLAYER = `${PREFIX}-player`
  const OWNER = `${PREFIX}-owner`
  const DAY = 2_160_000
  const scope = (simId: string): Scope => [PLAYER, simId]
  const fences = new Map<string, ExecutionFence>()
  const runs = new Map<string, string>()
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
    await resetPlayers(db, `${PREFIX}%`)
    fences.clear()
    runs.clear()
  }

  beforeEach(async () => {
    await clean()
    await seedPlayer(db, OWNER, PLAYER)
  })
  afterAll(async () => {
    await clean()
    await resetUsers(db, `${PREFIX}%`)
    await client.end()
  })

  /** One enabled Sim with an admitted request and a run to hang evidence on. */
  async function admit(simId: string): Promise<void> {
    await registerSim(db, OWNER, { playerId: PLAYER, simId }, {
      simName: null, householdId: 'household-1', householdName: 'Goth',
    })
    await db.execute(sql`
      UPDATE sim SET model = 'model-a', status = 'enabled'
      WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    fences.set(simId, await admittedFence(db, OWNER, scope(simId), 0))
    runs.set(simId, await resolveRun(db, scope(simId), runIdentity({
      provider: 'openrouter', model: 'model-a', params: {}, codeVersion: null,
    })))
  }

  async function register(simId: string, nowTicks = 0, stage = 2) {
    await admit(simId)
    await prepareSchedules(db, fence(simId), nowTicks, stage)
    await reserveScheduledWork(db, fence(simId), nowTicks, options(stage))
  }

  async function insertDecision(simId: string, label: string, absTicks: number): Promise<number> {
    const rows = (await db.execute(sql`
      INSERT INTO decision (player_id, sim_id, run_id, outcome, action_label, abs_ticks)
      VALUES (${PLAYER}, ${simId}, ${runs.get(simId)}::uuid, 'act', ${label}, ${absTicks})
      RETURNING id::text AS id`)) as { id: string }[]
    return Number(rows[0]?.id ?? 0)
  }

  /**
   * A completed job to attribute hand-written memory rows to.
   *
   * `memory.written_by_job_id` is NOT NULL and RESTRICT: every memory row is the artifact of
   * exactly one committed reflection, so a test cannot conjure one out of nothing either.
   */
  async function completedJob(simId: string, lane: 'memory' | 'stage' | 'soul'): Promise<string> {
    const rows = (await db.execute(sql`
      INSERT INTO reflection_job
        (player_id, sim_id, lane, phase, window_start_ticks, window_end_ticks,
         input_start_ticks, input_start_decision_id, input_end_decision_id)
      VALUES (${PLAYER}, ${simId}, ${lane}, 'completed', 0, 0, 0, 0, 0)
      RETURNING job_id::text AS job_id`)) as { job_id: string }[]
    return rows[0]!.job_id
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

  const soulOf = async (simId: string): Promise<string> =>
    currentSoul(await loadMemories(db, { playerId: PLAYER, simId }))

  it('initializes first-seen cutoffs and stage at nowTicks without inventing due work', async () => {
    await admit('1')
    const state = await prepareSchedules(db, fence('1'), 10 * DAY, null)
    const reserved = await reserveScheduledWork(db, fence('1'), 10 * DAY, options(2))

    expect(state).toEqual({
      memoryPeriod: 0,
      memoryWindowStartTicks: 10 * DAY,
      memoryCursorId: 0,
      soulPeriod: 0,
      soulReflectionAtTicks: 10 * DAY,
    })
    expect(reserved).toEqual({ memory: null, soul: null, stage: null })
    const rows = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks::text FROM sim
      WHERE player_id = ${PLAYER} AND sim_id = '1'`)
    expect(rows[0]).toMatchObject({
      memory_stage: 2,
      stage_start_ticks: String(10 * DAY),
    })
  })

  it('does not expose a reserved boundary, and a release retries the exact job and window', async () => {
    await register('2')
    const first = await reserveScheduledWork(db, fence('2'), 2 * DAY, options())
    expect(first.memory).not.toBeNull()
    expect(first.soul).not.toBeNull()

    // Reservations never move the Sim row: a crash here must not skip a period.
    const before = await db.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks::text,
             soul_reflection_period, soul_reflection_at_ticks::text
      FROM sim WHERE player_id = ${PLAYER} AND sim_id = '2'`)
    expect(before[0]).toMatchObject({
      memory_flush_period: 0,
      memory_window_start_ticks: '0',
      soul_reflection_period: 0,
      soul_reflection_at_ticks: '0',
    })

    await releaseScheduledWork(db, first.memory!)
    await releaseScheduledWork(db, first.soul!)
    const retry = await reserveScheduledWork(db, fence('2'), 3 * DAY, options())
    for (const lane of ['memory', 'soul'] as const) {
      expect(retry[lane]).toMatchObject({
        jobId: first[lane]!.jobId,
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
    expect(
      await commitSoulWork(db, retry.soul!, { stage: 'child', body: 'I try new things.' }),
    ).toBe(true)
    const committed = await db.execute(sql`
      SELECT memory_flush_period, memory_window_start_ticks::text,
             soul_reflection_period, soul_reflection_at_ticks::text
      FROM sim WHERE player_id = ${PLAYER} AND sim_id = '2'`)
    expect(committed[0]).toMatchObject({
      memory_flush_period: 1,
      memory_window_start_ticks: String(2 * DAY),
      soul_reflection_period: 1,
      soul_reflection_at_ticks: String(2 * DAY),
    })
    // The soul is a `memory` row like any other; the Sim config physically cannot hold one.
    await expect(soulOf('2')).resolves.toBe('I try new things.')

    await prepareSchedules(db, fence('2'), 4 * DAY, 2)
    await prepareSchedules(db, fence('2'), 2 * DAY, 2)
    expect(await loadMemories(db, { playerId: PLAYER, simId: '2' })).toEqual([])
  })

  it('allows only one concurrent reservation per due lane', async () => {
    await register('3')
    const attempts = await Promise.all(
      Array.from({ length: 8 }, () => reserveScheduledWork(db, fence('3'), 2 * DAY, options())),
    )
    expect(attempts.filter((item) => item.memory !== null)).toHaveLength(1)
    expect(attempts.filter((item) => item.soul !== null)).toHaveLength(1)
    // `reflection_job_active_lane_uq` — at most one live job per lane, enforced by the index.
    const rows = await db.execute(sql`
      SELECT lane, count(*)::int AS n FROM reflection_job
      WHERE player_id = ${PLAYER} AND sim_id = '3' AND phase NOT IN ('completed', 'canceled')
      GROUP BY lane ORDER BY lane`)
    expect(rows).toMatchObject([
      { lane: 'memory', n: 1 },
      { lane: 'soul', n: 1 },
    ])
  })

  it('partitions decisions sharing a boundary tick with a durable id cursor', async () => {
    const simId = '4'
    await admit(simId)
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
      SELECT memory_cursor_id::text FROM sim
      WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    expect(cursor[0]).toMatchObject({ memory_cursor_id: String(firstAtBoundary) })

    // Ticks alone cannot partition two rows that share one game tick; ids can, exactly.
    const secondAtBoundary = await insertDecision(simId, 'Second at boundary', DAY)
    const liveWindow = await recent(simId, DAY, DAY, firstAtBoundary, secondAtBoundary)
    expect(liveWindow.map((entry) => entry.actionLabel)).toEqual(['Second at boundary'])
  })

  it('cancels discarded-future work and rebases branch-local memory and stage state on rewind', async () => {
    const simId = '5'
    await register(simId)
    const oldFence = fence(simId)
    await prepareSchedules(db, oldFence, 8 * DAY, 2)
    const future = await reserveScheduledWork(db, oldFence, 8 * DAY, options())
    expect(future.memory).not.toBeNull()

    const writer = await completedJob(simId, 'memory')
    await db.execute(sql`
      INSERT INTO memory
        (player_id, sim_id, written_by_job_id, kind, stage, body, period, abs_ticks)
      VALUES
        (${PLAYER}, ${simId}, ${writer}::uuid, 'period', 'toddler', 'shared period', 101, ${2 * DAY}),
        (${PLAYER}, ${simId}, ${writer}::uuid, 'period', 'child', 'discarded future', 102, ${7 * DAY}),
        (${PLAYER}, ${simId}, ${writer}::uuid, 'stage', 'child', 'discarded stage', NULL, ${2 * DAY}),
        (${PLAYER}, ${simId}, ${writer}::uuid, 'stage', 'infant', 'shared stage', NULL, ${DAY})`)
    const discardedCursor = await insertDecision(simId, 'Discarded future decision', 7 * DAY)

    const currentFence = await admittedFence(db, OWNER, scope(simId), 0, {
      captureSessionId: oldFence.captureSessionId,
      captureSequence: '2',
    })
    fences.set(simId, currentFence)
    // A superseded request may not rebase anything: the fence is the whole admission, not the epoch.
    await expect(
      prepareSchedules(db, oldFence, 3 * DAY, 1),
    ).rejects.toBeInstanceOf(ExecutionRevokedError)
    const afterStale = await db.execute(sql`
      SELECT schedule_observed_at_ticks::text, memory_stage
      FROM sim WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    expect(afterStale[0]).toMatchObject({
      schedule_observed_at_ticks: String(8 * DAY),
      memory_stage: 2,
    })
    const staleWork = await db.execute(sql`
      SELECT phase FROM reflection_job WHERE job_id = ${future.memory!.jobId}::uuid`)
    expect(staleWork[0]).toMatchObject({ phase: 'generate' })
    expect(await loadMemories(db, { playerId: PLAYER, simId })).toHaveLength(4)

    const rebased = await prepareSchedules(db, currentFence, 3 * DAY, 1)
    expect(rebased).toEqual({
      memoryPeriod: 0,
      memoryWindowStartTicks: 3 * DAY,
      memoryCursorId: discardedCursor,
      soulPeriod: 0,
      soulReflectionAtTicks: 3 * DAY,
    })
    const atRewind = await reserveScheduledWork(db, fence(simId), 3 * DAY, options())
    expect(atRewind.memory).toBeNull()
    expect(atRewind.soul).toBeNull()
    const rows = await db.execute(sql`
      SELECT phase FROM reflection_job WHERE job_id = ${future.memory!.jobId}::uuid`)
    expect(rows[0]).toMatchObject({ phase: 'canceled' })
    const config = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks::text
      FROM sim WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    expect(config[0]).toMatchObject({
      memory_stage: 1,
      stage_start_ticks: String(3 * DAY),
    })
    expect((await loadMemories(db, { playerId: PLAYER, simId })).map((memory) => memory.body))
      .toEqual(['shared period', 'shared stage'])

    const replacementId = await insertDecision(simId, 'Replacement decision', 3 * DAY)
    const replacement = await recent(simId, 3 * DAY, 3 * DAY, discardedCursor, replacementId)
    expect(replacement.map((entry) => entry.actionLabel)).toEqual(['Replacement decision'])
  })

  it.each([
    ['after', 5 * DAY, false],
    ['before', 3 * DAY, true],
  ] as const)('%s-boundary teen rewind preserves exact aspiration ownership', async (boundary, rewindTicks, canceled) => {
    const simId = boundary === 'after' ? '6' : '7'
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
    // The cadence soul reflection owns no stage: only an aspiration reflection depends on one.
    const unrelatedRow = await db.execute(sql`
      SELECT depends_on_job_id FROM reflection_job
      WHERE job_id = ${unrelated.soul!.jobId}::uuid`)
    expect(unrelatedRow[0]).toMatchObject({ depends_on_job_id: null })
    expect(
      await commitSoulWork(db, unrelated.soul!, {
        stage: 'child', body: 'I reflect on childhood.',
      }),
    ).toBe(true)
    expect((await reserveTeen(2 * DAY)).soul).toBeNull()
    expect(await commitStageWork(db, firstStage.stage!, null)).toBe(true)
    await prepareSchedules(db, fence(simId), 4 * DAY, 3)
    const forced = await reserveTeen(4 * DAY)
    expect(forced.soul).toMatchObject({ dependsOnJobId: firstStage.stage!.jobId })
    expect(
      await commitSoulWork(db, forced.soul!, {
        stage: 'teen', body: 'I want to shape a creative life.',
      }),
    ).toBe(true)

    await prepareSchedules(db, fence(simId), 8 * DAY, 3)
    await prepareSchedules(db, fence(simId), rewindTicks, 3)
    const owned = await db.execute(sql`
      SELECT phase FROM reflection_job WHERE job_id = ${forced.soul!.jobId}::uuid`)
    expect(owned[0]).toMatchObject({ phase: canceled ? 'canceled' : 'completed' })
    // The newest VALID soul row IS the current soul, so the rewind restores the previous one.
    await expect(soulOf(simId)).resolves.toBe(
      canceled ? 'I reflect on childhood.' : 'I want to shape a creative life.',
    )
    const replacement = await reserveTeen(rewindTicks)
    if (!canceled) {
      expect(replacement.soul).toBeNull()
      return
    }
    expect(replacement.stage).toBeNull()
    expect(replacement.soul).toMatchObject({ dependsOnJobId: firstStage.stage!.jobId })
    expect(replacement.soul!.jobId).not.toBe(forced.soul!.jobId)
  })

  it('invalidates a soul row whose stage dependency the rewind undid, keeping the surviving one', async () => {
    const simId = '11'
    await register(simId) // stage 2, observed at tick 0
    // Advance the observed clock so the next prepare is a genuine rewind, not a first sighting.
    await prepareSchedules(db, fence(simId), 10 * DAY, 2)

    // A soul the Sim held before the discarded future: a completed soul job with no undone
    // dependency, written at a tick the rewind keeps.
    const keptJob = await completedJob(simId, 'soul')
    // The stage the discarded future reached (teen, to_stage 3) and the aspiration soul that
    // depended on it — both completed, both on the branch the reload throws away.
    const stageRows = (await db.execute(sql`
      INSERT INTO reflection_job
        (player_id, sim_id, lane, phase, window_start_ticks, window_end_ticks,
         input_start_ticks, input_start_decision_id, input_end_decision_id, to_stage)
      VALUES (${PLAYER}, ${simId}, 'stage', 'completed', 0, 0, 0, 0, 0, 3)
      RETURNING job_id::text AS job_id`)) as { job_id: string }[]
    const undoneStage = stageRows[0]!.job_id
    const orphanRows = (await db.execute(sql`
      INSERT INTO reflection_job
        (player_id, sim_id, lane, phase, window_start_ticks, window_end_ticks,
         input_start_ticks, input_start_decision_id, input_end_decision_id, depends_on_job_id)
      VALUES (${PLAYER}, ${simId}, 'soul', 'completed', 0, 0, 0, 0, 0, ${undoneStage}::uuid)
      RETURNING job_id::text AS job_id`)) as { job_id: string }[]
    const orphanSoul = orphanRows[0]!.job_id

    // The orphaned soul's write tick (5*DAY) predates the rewind boundary (6*DAY), so the abs_ticks
    // test cannot catch it and it is kind='soul' — only its canceled writer can retire it. The kept
    // soul sits earlier still.
    await db.execute(sql`
      INSERT INTO memory (player_id, sim_id, written_by_job_id, kind, stage, body, abs_ticks)
      VALUES
        (${PLAYER}, ${simId}, ${keptJob}::uuid, 'soul', 'child', 'I reflect on childhood.', ${DAY}),
        (${PLAYER}, ${simId}, ${orphanSoul}::uuid, 'soul', 'teen', 'I want a creative life.', ${5 * DAY})`)

    // Rewind past the teen age-up: observed stage 2 is below the stage (3) the orphan soul depended
    // on, so its job — and the stage's — are canceled with the discarded future.
    await prepareSchedules(db, fence(simId), 6 * DAY, 2)

    const phaseOf = async (jobId: string): Promise<string> => {
      const rows = (await db.execute(sql`
        SELECT phase FROM reflection_job WHERE job_id = ${jobId}::uuid`)) as { phase: string }[]
      return rows[0]!.phase
    }
    expect(await phaseOf(undoneStage)).toBe('canceled')
    expect(await phaseOf(orphanSoul)).toBe('canceled')
    expect(await phaseOf(keptJob)).toBe('completed')

    // The orphaned soul must NOT survive the work that wrote it; the kept soul must.
    const rows = await db.execute(sql`
      SELECT body, valid FROM memory
      WHERE player_id = ${PLAYER} AND sim_id = ${simId} AND kind = 'soul'
      ORDER BY id`)
    expect(rows).toEqual([
      { body: 'I reflect on childhood.', valid: true },
      { body: 'I want a creative life.', valid: false },
    ])
    // The soul the Sim keeps is the one a SURVIVING job wrote.
    await expect(soulOf(simId)).resolves.toBe('I reflect on childhood.')
  })

  it('rejects invalid memory, stage, and reflection-claim shapes at the schema boundary', async () => {
    const simId = '8'
    await registerSim(db, OWNER, { playerId: PLAYER, simId }, {
      simName: null, householdId: 'household-1', householdName: 'Goth',
    })
    const writer = await completedJob(simId, 'memory')
    const invalidMemories = [
      { label: 'unknown kind', kind: 'weekly', stage: 'adult', period: 1, ticks: DAY },
      { label: 'unknown stage', kind: 'period', stage: 'grownup', period: 1, ticks: DAY },
      { label: 'period without period number', kind: 'period', stage: 'adult', period: null, ticks: DAY },
      { label: 'stage with period number', kind: 'stage', stage: 'adult', period: 1, ticks: DAY },
      { label: 'stage without ticks', kind: 'stage', stage: 'adult', period: null, ticks: null },
      { label: 'negative ticks', kind: 'stage', stage: 'adult', period: null, ticks: -1 },
    ] as const
    for (const row of invalidMemories) {
      await expect(
        db.execute(sql`
        INSERT INTO memory
          (player_id, sim_id, written_by_job_id, kind, stage, body, period, abs_ticks)
        VALUES (${PLAYER}, ${simId}, ${writer}::uuid, ${row.kind}, ${row.stage}, ${row.label},
                ${row.period}, ${row.ticks})`),
        row.label,
      ).rejects.toThrow()
    }
    // A memory row is the artifact of exactly one job; there is no way to write an orphan.
    await expect(
      db.execute(sql`
      INSERT INTO memory (player_id, sim_id, written_by_job_id, kind, stage, body, abs_ticks)
      VALUES (${PLAYER}, ${simId}, NULL, 'soul', 'adult', 'orphan', 0)`),
    ).rejects.toThrow()
    // `sim_memory_stage_shape_check` — a stage the Sim was observed in always has a start tick.
    await expect(
      db.execute(sql`
      UPDATE sim SET memory_stage = 2
      WHERE player_id = ${PLAYER} AND sim_id = ${simId}`),
    ).rejects.toThrow()
    // `reflection_job_claim_shape_check` — a claim is all six columns or none of them.
    await expect(
      db.execute(sql`
      INSERT INTO reflection_job
        (player_id, sim_id, lane, phase, window_start_ticks, window_end_ticks,
         input_start_ticks, input_start_decision_id, input_end_decision_id, claim_owner)
      VALUES (${PLAYER}, ${simId}, 'memory', 'generate', 0, ${DAY}, 0, 0, 0, 'half-a-claim')`),
    ).rejects.toThrow()
  })

  it('spawns the final period as an ordinary memory job the stage transition waits on', async () => {
    const simId = '9'
    await register(simId)
    const due = await reserveScheduledWork(db, fence(simId), 8 * DAY, options(3))
    // The stage owns no window of its own: the period it still owes is a memory job like any other.
    expect(due.memory).toMatchObject({
      lane: 'memory',
      phase: 'generate',
      windowStartTicks: 0,
      windowEndTicks: 8 * DAY,
      period: 1,
    })
    expect(due.stage).toMatchObject({
      lane: 'stage',
      phase: 'await_memory',
      fromStage: 2,
      toStage: 3,
      stageStartedTicks: 0,
      transitionTicks: 8 * DAY,
      dependsOnJobId: due.memory!.jobId,
    })

    expect(
      await commitMemoryWork(db, due.memory!, {
        stage: 'child',
        body: 'I made a close friend.',
      }),
    ).toBe(true)
    // The stage boundary is NOT visible yet — only the memory window moved.
    const midway = await db.execute(sql`
      SELECT memory_stage, memory_flush_period, memory_window_start_ticks::text
      FROM sim WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    expect(midway[0]).toMatchObject({
      memory_stage: 2,
      memory_flush_period: 1,
      memory_window_start_ticks: String(8 * DAY),
    })

    const summaryPhase = await advanceStageAfterMemory(db, due.stage!)
    expect(summaryPhase).toMatchObject({
      jobId: due.stage!.jobId,
      phase: 'stage_summary',
    })
    await releaseScheduledWork(db, summaryPhase!)
    const retry = await reserveScheduledWork(db, fence(simId), 9 * DAY, options(3))
    expect(retry.stage).toMatchObject({
      jobId: due.stage!.jobId,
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
      SELECT memory_stage, stage_start_ticks::text, memory_window_start_ticks::text
      FROM sim WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    expect(final[0]).toMatchObject({
      memory_stage: 3,
      stage_start_ticks: String(8 * DAY),
      memory_window_start_ticks: String(8 * DAY),
    })
    const memories = await db.execute(sql`
      SELECT kind FROM memory
      WHERE player_id = ${PLAYER} AND sim_id = ${simId} ORDER BY id`)
    expect(memories).toMatchObject([{ kind: 'period' }, { kind: 'stage' }])
  })

  it('summarises a stage too short to be worth a final period without spawning one', async () => {
    const simId = '10'
    await register(simId)
    const short = await reserveScheduledWork(db, fence(simId), DAY, options(3))
    expect(short.memory).toBeNull()
    expect(short.stage).toMatchObject({
      phase: 'stage_summary',
      fromStage: 2,
      toStage: 3,
    })
    // Nothing worth remembering happened, so nothing is written — and the boundary still moves.
    expect(await commitStageWork(db, short.stage!, null)).toBe(true)
    const shortConfig = await db.execute(sql`
      SELECT memory_stage, stage_start_ticks::text, memory_window_start_ticks::text
      FROM sim WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    expect(shortConfig[0]).toMatchObject({
      memory_stage: 3,
      stage_start_ticks: String(DAY),
      memory_window_start_ticks: String(DAY),
    })
    const shortMemories = await db.execute(sql`
      SELECT 1 FROM memory WHERE player_id = ${PLAYER} AND sim_id = ${simId}`)
    expect(shortMemories).toHaveLength(0)
  })
})

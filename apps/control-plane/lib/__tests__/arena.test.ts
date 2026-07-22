import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import { listArenaRuns } from '../arena'
import { testDbUrl } from './test-db'

const client = postgres(testDbUrl(), { max: 3 })
const db = drizzle(client)

const marker = `arena-${process.pid}-${Date.now()}`
const USER_A = `${marker}-user-a`
const USER_B = `${marker}-user-b`
const PLAYER_A = `${marker}-player-a`
const PLAYER_B = `${marker}-player-b`

async function cleanup(): Promise<void> {
  const sims = sql`SELECT sim_uid FROM research.sim WHERE player_id LIKE ${`${marker}%`}`
  await db.execute(
    sql`DELETE FROM research.game_event WHERE sim_uid IN (${sims})`
  )
  await db.execute(
    sql`DELETE FROM research.decision WHERE sim_uid IN (${sims})`
  )
  await db.execute(
    sql`DELETE FROM research.llm_call WHERE sim_uid IN (${sims})`
  )
  await db.execute(
    sql`DELETE FROM research.tool_call WHERE sim_uid IN (${sims})`
  )
  await db.execute(
    sql`DELETE FROM research.observation WHERE sim_uid IN (${sims})`
  )
  await db.execute(
    sql`DELETE FROM research.runtime_health WHERE sim_uid IN (${sims})`
  )
  await db.execute(sql`DELETE FROM research.run WHERE sim_uid IN (${sims})`)
  await db.execute(
    sql`DELETE FROM research.sim WHERE player_id LIKE ${`${marker}%`}`
  )
  await db.execute(
    sql`DELETE FROM sim.player_owner WHERE player_id LIKE ${`${marker}%`}`
  )
}

beforeEach(cleanup)
afterAll(async () => {
  await cleanup()
  await client.end()
})

describe('Arena projection (postgres)', () => {
  it('scopes by pre-resolved ownership and aggregates each fact table independently', async () => {
    const mine = await seedRun({
      userId: USER_A,
      playerId: PLAYER_A,
      simName: 'Ada',
    })
    await seedRun({
      userId: USER_B,
      playerId: PLAYER_B,
      simName: 'Other tenant',
    })
    const logicalTools = Array.from({ length: 4 }, () => randomUUID())

    await Promise.all([
      ...Array.from({ length: 2 }, (_, i) =>
        db.execute(sql`
        INSERT INTO research.game_event (event_uid, ts, run_id, sim_uid, type, urgent)
        VALUES (${randomUUID()}::uuid, now() + ${i} * interval '1 millisecond', ${mine.runId}::uuid,
                ${mine.simUid}::uuid, 'heartbeat', false)`)
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        db.execute(sql`
        INSERT INTO research.decision (decision_uid, ts, run_id, sim_uid, outcome)
        VALUES (${randomUUID()}::uuid, now() + ${i} * interval '1 millisecond', ${mine.runId}::uuid,
                ${mine.simUid}::uuid, 'noop')`)
      ),
      ...logicalTools.map((dispatchId, i) =>
        db.execute(sql`
        INSERT INTO research.tool_call
          (tool_uid, dispatch_id, phase, revision, ts, run_id, sim_uid, name, status)
        VALUES
          (${randomUUID()}::uuid, ${dispatchId}::uuid, 'dispatch', 0,
           now() + ${i * 2} * interval '1 millisecond', ${mine.runId}::uuid,
           ${mine.simUid}::uuid, 'act', 'dispatched'),
          (${randomUUID()}::uuid, ${dispatchId}::uuid, 'result', 0,
           now() + ${i * 2 + 1} * interval '1 millisecond', ${mine.runId}::uuid,
           ${mine.simUid}::uuid, 'act', 'acted')`)
      ),
    ])
    // A retried result is the same append-only phase/revision, so it cannot inflate the run.
    await db.execute(sql`
      INSERT INTO research.tool_call
        (tool_uid, dispatch_id, phase, revision, ts, run_id, sim_uid, name, status)
      VALUES (${randomUUID()}::uuid, ${logicalTools[0]}::uuid, 'result', 0, now(),
              ${mine.runId}::uuid, ${mine.simUid}::uuid, 'act', 'acted')
      ON CONFLICT DO NOTHING`)
    await db.execute(sql`
      INSERT INTO research.llm_call
        (call_uid, ts, run_id, sim_uid, prompt_tokens, completion_tokens, total_tokens, cost_usd)
      VALUES
        (${randomUUID()}::uuid, now(), ${mine.runId}::uuid, ${mine.simUid}::uuid,
         900, 100, 1000, ${'0.10000000'}::numeric),
        (${randomUUID()}::uuid, now(), ${mine.runId}::uuid, ${mine.simUid}::uuid,
         1800, 200, 2000, ${'0.20000000'}::numeric)`)

    const rows = await listArenaRuns(db, USER_A)

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      runId: mine.runId,
      simName: 'Ada',
      eventCount: '2',
      decisionCount: '3',
      toolCallCount: '4',
      llmCallCount: '2',
      promptTokens: '2700',
      completionTokens: '300',
      totalTokens: '3000',
      costUsd: '0.30000000',
    })
    // The values crossing into the UI stay lossless even when PostgreSQL produced int8/numeric.
    expect(typeof rows[0]?.totalTokens).toBe('string')
    expect(typeof rows[0]?.costUsd).toBe('string')
    expect(rows[0]).not.toHaveProperty('ordinal')
  })

  it('returns no research rows for an account with no owned player ids', async () => {
    await seedRun({
      userId: USER_B,
      playerId: PLAYER_B,
      simName: 'Not mine',
    })
    await expect(listArenaRuns(db, USER_A)).resolves.toEqual([])
  })

  it('keeps unreported provider cost null instead of inventing zero spend', async () => {
    await seedRun({
      userId: USER_A,
      playerId: PLAYER_A,
      simName: 'Local model',
    })

    const rows = await listArenaRuns(db, USER_A)

    expect(rows[0]?.llmCallCount).toBe('0')
    expect(rows[0]?.costUsd).toBeNull()
  })

  it('surfaces monotonic run invalidation caused by missing required mod hooks', async () => {
    const seeded = await seedRun({
      userId: USER_A,
      playerId: PLAYER_A,
      simName: 'Invalid research interval',
    })
    await db.execute(sql`
      UPDATE research.run
      SET valid = false, invalid_reason = 'required_mod_runtime_unhealthy'
      WHERE run_id = ${seeded.runId}::uuid`)

    const [run] = await listArenaRuns(db, USER_A)
    expect(run).toMatchObject({
      valid: false,
      invalidReason: 'required_mod_runtime_unhealthy',
    })
  })

  it('runs the report with a role that cannot read operational state or mutate research', async () => {
    await seedRun({
      userId: USER_A,
      playerId: PLAYER_A,
      simName: 'Ada',
    })

    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE sims4ai_arena`)
        return tx.execute(sql`SELECT count(*) FROM research.run`)
      })
    ).resolves.toBeDefined()

    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE sims4ai_arena`)
        return tx.execute(sql`SELECT count(*) FROM sim.player_owner`)
      })
    ).rejects.toMatchObject({ cause: { code: '42501' } })

    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE sims4ai_arena`)
        return tx.execute(sql`SELECT count(*) FROM auth."user"`)
      })
    ).rejects.toMatchObject({ cause: { code: '42501' } })

    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE sims4ai_arena`)
        return tx.execute(sql`DELETE FROM research.run WHERE false`)
      })
    ).rejects.toMatchObject({ cause: { code: '42501' } })
  })

  it('provisions the schema owner instead of trusting the privileged provisioner', async () => {
    const suffix = randomUUID().replaceAll('-', '')
    const owner = `arena_owner_${suffix}`
    const table = `arena_default_${suffix}`
    const originalOwner = (await client<{ schema_owner: string }[]>`
      SELECT pg_get_userbyid(nspowner) AS schema_owner
      FROM pg_namespace WHERE nspname = 'research'`)[0]!.schema_owner

    await client`CREATE ROLE ${client(owner)} NOLOGIN`
    try {
      await client`ALTER SCHEMA research OWNER TO ${client(owner)}`
      execFileSync('bun', ['run', 'packages/db/provision-arena.ts', '--test'], {
        cwd: new URL('../../../..', import.meta.url).pathname,
      })

      const memberships = await client`
        SELECT 1 FROM pg_auth_members
        WHERE roleid = 'sims4ai_arena'::regrole AND member = ${owner}::regrole`
      expect(memberships).toHaveLength(1)

      const rows = await client.begin(async (tx) => {
        await tx`SET LOCAL ROLE ${tx(owner)}`
        await tx`CREATE TABLE ${tx('research')}.${tx(table)} (id integer)`
        await tx`SET LOCAL ROLE sims4ai_arena`
        return tx`SELECT * FROM ${tx('research')}.${tx(table)}`
      })
      expect(rows).toEqual([])
    } finally {
      await client`ALTER SCHEMA research OWNER TO ${client(originalOwner)}`
      await client`DROP OWNED BY ${client(owner)}`
      await client`DROP ROLE ${client(owner)}`
    }
  })
})

async function seedRun(options: {
  userId: string
  playerId: string
  simName: string
}): Promise<{ simUid: string; runId: string }> {
  const simUid = randomUUID()
  const runId = randomUUID()
  await db.execute(sql`
    INSERT INTO sim.player_owner (player_id, user_id)
    VALUES (${options.playerId}, ${options.userId})`)
  await db.execute(sql`
    INSERT INTO research.sim (sim_uid, player_id, sim_id, sim_name)
    VALUES (${simUid}::uuid, ${options.playerId}, ${`${options.playerId}-sim`}, ${options.simName})`)
  await db.execute(sql`
    INSERT INTO research.run
      (run_id, sim_uid, provider, model, config_digest, started_at, status)
    VALUES
      (${runId}::uuid, ${simUid}::uuid, 'openrouter', 'model/example',
       ${'d'.repeat(64)}, now(), 'running')`)
  return { simUid, runId }
}

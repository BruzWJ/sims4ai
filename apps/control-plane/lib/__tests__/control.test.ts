/**
 * Control-plane tests. These assert PORTING.md F2 — default-safe — which is the property a
 * rewrite most plausibly loses, because every wrong version of it still looks like it works.
 *
 * Runs against a REAL Postgres (`SIMS4AI_TEST_DATABASE_URL`, pointed at a migrated database) or
 * skips. There is no fake DB layer here on purpose: everything worth testing in this module is a
 * property of the SQL — that the upsert is one statement, that the promotion sees the model the
 * row will have, that starting without a model matches zero rows. A mock would assert the shape of
 * the code that was written rather than the behaviour of the statement that runs.
 */
import { drizzle } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

// Relative, not "@/": no vitest config declares the tsconfig path alias, so "@/db/schema" does not
// resolve at test runtime. (lib/control.ts imports Db as `import type`, which is erased.)
import * as schema from '../../../../packages/db/index'
import {
  configureSim, isPlayable, isEnabled, listSims, registerSim, setSimStatus, type SimConfig,
} from '../control'
import { testDbUrl } from './test-db'

const url = testDbUrl()

/* ─── pure predicates — no database needed ─────────────────────────────────── */

const cfg = (o: Partial<SimConfig>): SimConfig => ({
  userId: null, playerId: 'p', simId: 's', simName: null, householdId: null, householdName: null, status: 'unconfigured',
  provider: null, model: null, autonomy: 'live',
  maxLlmCallsPerHour: null, minResponseIntervalS: null, heartbeatIntervalS: null, budgetUsd: null, params: {}, soul: null, soulWeek: null, memoryStage: null, stageStartTicks: null, aspirationSet: false, ...o,
})

describe('isPlayable / isEnabled', () => {
  it('is not playable until a model is chosen', () => {
    expect(isPlayable(cfg({}))).toBe(false)
    expect(isPlayable(cfg({ model: 'gpt-4o-mini' }))).toBe(true)
  })

  it('only running is running', () => {
    for (const status of ['unconfigured', 'paused'] as const) {
      expect(isEnabled(cfg({ status }))).toBe(false)
    }
    expect(isEnabled(cfg({ status: 'enabled' }))).toBe(true)
  })
})

/* ─── the SQL ──────────────────────────────────────────────────────────────── */

const describeDb = url ? describe : describe.skip

describeDb('control plane (postgres)', () => {
  const client = postgres(url ?? '', { max: 2 })
  const db = drizzle(client)

  // Unique per run so a shared test database does not make two runs interfere.
  const PLAYER = `test-ctl-${process.pid}-${Date.now()}`
  const scope = (simId: string) => ({ playerId: PLAYER, simId })

  const cleanup = () =>
    db.execute(sql`DELETE FROM sim.config WHERE player_id LIKE ${`${PLAYER}%`}`)

  beforeEach(cleanup)
  afterAll(async () => {
    await cleanup()
    await client.end()
  })

  describe('registerSim', () => {
    it('a Sim nobody configured arrives inert — PORTING.md F2', async () => {
      const c = await registerSim(db, scope('s1'), { simName: 'Bella' })
      expect(c.status).toBe('unconfigured')
      expect(c.model).toBeNull()
      expect(isEnabled(c)).toBe(false)
      expect(isPlayable(c)).toBe(false)
      expect(c.simName).toBe('Bella')
      // Schema defaults, not silently something else. There is no `mode` any more: a Sim is
      // autonomous by construction, so a column that could only ever hold one value was a
      // setting pretending to be a choice.
      expect(c.autonomy).toBe('live')
      expect(c.params).toEqual({})
    })

    it('is idempotent — the event path calls it on every event', async () => {
      await registerSim(db, scope('s1'), { simName: 'Bella' })
      const again = await registerSim(db, scope('s1'))
      expect(again.status).toBe('unconfigured')
      // An event without a name must not erase the name we already know.
      expect(again.simName).toBe('Bella')

      const rows = await db.execute(sql`
        SELECT count(*)::int AS n FROM sim.config
        WHERE player_id = ${PLAYER} AND sim_id = 's1'`)
      expect((rows[0] as { n: number }).n).toBe(1)
    })

    it('re-registering does not move an owned Sim to another tenant', async () => {
      await registerSim(db, scope('s1'), { userId: 'user-a' })
      const stolen = await registerSim(db, scope('s1'), { userId: 'user-b' })
      expect(stolen.userId).toBe('user-a')
    })

    it('does not re-register concurrently — the upsert is one statement (C1)', async () => {
      // Awaiting inside a loop would serialise these and make the test vacuous.
      const results = await Promise.all(
        Array.from({ length: 12 }, () => registerSim(db, scope('race'), { simName: 'Race' })),
      )
      expect(results.every((r) => r.status === 'unconfigured')).toBe(true)
      const rows = await db.execute(sql`
        SELECT count(*)::int AS n FROM sim.config
        WHERE player_id = ${PLAYER} AND sim_id = 'race'`)
      expect((rows[0] as { n: number }).n).toBe(1)
    })
  })

  describe('configureSim', () => {
    it('choosing a model promotes unconfigured -> ready', async () => {
      await registerSim(db, scope('s1'))
      const c = await configureSim(db, scope('s1'), {
        provider: 'openrouter', model: 'openai/gpt-4o-mini',
      })
      expect(c.status).toBe('paused')
      expect(isPlayable(c)).toBe(true)
    })

    /**
     * A field in the dialog with no SET branch here saves nothing and reports success. That is
     * not hypothetical: the soul editor shipped exactly that way — the textareas worked, the
     * request returned 200, and `profile`/`goals`/`routine` were silently discarded, because
     * `configureSim` had no branch for them. Every configurable field needs this test.
     */
    it('persists the tempo, and clears it back to null', async () => {
      await registerSim(db, scope('s1'))

      const set = await configureSim(db, scope('s1'), { minResponseIntervalS: 45 })
      expect(set.minResponseIntervalS).toBe(45)
      // Re-read, not just the return value — the write is what matters.
      const reread = (await listSims(db)).find((x) => x.simId === 's1')
      expect(reread?.minResponseIntervalS).toBe(45)

      const cleared = await configureSim(db, scope('s1'), { minResponseIntervalS: null })
      expect(cleared.minResponseIntervalS).toBeNull()
    })

    it('a change with no model does NOT promote', async () => {
      await registerSim(db, scope('s1'))
      const c = await configureSim(db, scope('s1'), { provider: 'openrouter' })
      expect(c.status).toBe('unconfigured')
    })

    it('does not demote a running Sim', async () => {
      await registerSim(db, scope('s1'))
      await configureSim(db, scope('s1'), { model: 'm1' })
      await setSimStatus(db, scope('s1'), 'enabled')
      const c = await configureSim(db, scope('s1'), { model: 'm2' })
      expect(c.status).toBe('enabled')
      expect(c.model).toBe('m2')
    })

    it('cannot start a Sim through the settings path — F2', async () => {
      await registerSim(db, scope('s1'))
      // `status` is part of SimConfig, so a caller can plausibly pass it. It must be ignored,
      // otherwise this is a way to run a Sim with no model.
      const c = await configureSim(db, scope('s1'), { status: 'enabled', provider: 'openrouter' })
      expect(c.status).toBe('unconfigured')
    })

    it('creates the row when the UI configures a Sim the game has never sent', async () => {
      const c = await configureSim(db, scope('cold'), { model: 'm1' })
      expect(c.status).toBe('paused')
      expect(c.simId).toBe('cold')
    })

    it('keeps budget an exact decimal string — PORTING.md A1', async () => {
      await registerSim(db, scope('s1'))
      const c = await configureSim(db, scope('s1'), { budgetUsd: '12.3456' })
      expect(c.budgetUsd).toBe('12.3456')
      expect(typeof c.budgetUsd).toBe('string')
    })

    it('stores params, and survives a non-finite number — PORTING.md B4', async () => {
      await registerSim(db, scope('s1'))
      const c = await configureSim(db, scope('s1'), {
        params: { temperature: 0.7, broken: Number.NaN },
      })
      // NaN is invalid JSON and would abort the statement; it is stored as null instead.
      expect(c.params).toEqual({ temperature: 0.7, broken: null })
    })

    it('an empty change is a no-op, not a wipe', async () => {
      await registerSim(db, scope('s1'), { simName: 'Bella' })
      await configureSim(db, scope('s1'), { model: 'm1' })
      const c = await configureSim(db, scope('s1'), {})
      expect(c.model).toBe('m1')
      expect(c.simName).toBe('Bella')
      expect(c.status).toBe('paused')
    })
  })

  describe('setSimStatus', () => {
    it('REFUSES to start a Sim with no model', async () => {
      await registerSim(db, scope('s1'))
      expect(await setSimStatus(db, scope('s1'), 'enabled')).toBeNull()
      // And the refusal is real, not just an unreported return value.
      const [row] = await listSims(db)
      expect(row?.status).toBe('unconfigured')
    })

    it('starts a Sim that has one', async () => {
      await registerSim(db, scope('s1'))
      await configureSim(db, scope('s1'), { model: 'm1' })
      const c = await setSimStatus(db, scope('s1'), 'enabled')
      expect(c?.status).toBe('enabled')
      expect(isEnabled(c!)).toBe(true)
    })

    it('stops a running Sim', async () => {
      await registerSim(db, scope('s1'))
      await configureSim(db, scope('s1'), { model: 'm1' })
      await setSimStatus(db, scope('s1'), 'enabled')
      const c = await setSimStatus(db, scope('s1'), 'paused')
      expect(c?.status).toBe('paused')
      expect(isEnabled(c!)).toBe(false)
    })

    it('a stopped Sim can be started again without reconfiguring', async () => {
      await registerSim(db, scope('s1'))
      await configureSim(db, scope('s1'), { model: 'm1' })
      await setSimStatus(db, scope('s1'), 'paused')
      expect((await setSimStatus(db, scope('s1'), 'enabled'))?.status).toBe('enabled')
    })

    it('returns null for a Sim that does not exist', async () => {
      expect(await setSimStatus(db, scope('ghost'), 'paused')).toBeNull()
    })
  })

  describe('listSims', () => {
    it('scopes to one tenant, and lists all when given null', async () => {
      await registerSim(db, scope('a'), { userId: 'user-a' })
      await registerSim(db, scope('b'), { userId: 'user-b' })
      await registerSim(db, scope('c'))   // unowned local install

      const mine = (await listSims(db, 'user-a')).filter((s) => s.playerId === PLAYER)
      expect(mine.map((s) => s.simId)).toEqual(['a'])

      const all = (await listSims(db)).filter((s) => s.playerId === PLAYER)
      expect(all.map((s) => s.simId).sort()).toEqual(['a', 'b', 'c'])

      // An unowned Sim belongs to nobody — it must not leak into a tenant's list.
      const theirs = (await listSims(db, 'user-b')).filter((s) => s.playerId === PLAYER)
      expect(theirs.map((s) => s.simId)).toEqual(['b'])
    })
  })
})

/* ─── the soul's exactly-once guarantee ────────────────────────────────────── */

describeDb('memory & life stage (postgres)', () => {
  const clientM = postgres(url, { max: 4 })
  const dbM = drizzle(clientM)
  const P = `mem-${process.pid}-${Date.now()}`
  const sc = (id: string): [string, string] => [P, id]
  const clean = () => Promise.all([
    dbM.execute(sql`DELETE FROM sim.config WHERE player_id LIKE ${`${P}%`}`),
    dbM.execute(sql`DELETE FROM sim.memory WHERE player_id LIKE ${`${P}%`}`),
  ])
  beforeEach(async () => { await clean() })
  afterAll(async () => { await clean(); await clientM.end() })

  it('seeds the first-seen stage without claiming an age-up', async () => {
    const { seedMemoryStage, claimMemoryStage } = await import('../../../../packages/db/ledger')
    await registerSim(dbM, { playerId: P, simId: 's1' }, {})
    await seedMemoryStage(dbM, sc('s1'), 2, 1000) // seen first as a child
    // Seeded at 2 → claiming 2 must NOT win (no transition); only a later stage does.
    expect(await claimMemoryStage(dbM, sc('s1'), 2, 2000)).toBe(false)
    expect(await claimMemoryStage(dbM, sc('s1'), 3, 3000)).toBe(true)  // child → teen
  })

  it('claims an age-up exactly once across concurrent events', async () => {
    const { seedMemoryStage, claimMemoryStage } = await import('../../../../packages/db/ledger')
    await registerSim(dbM, { playerId: P, simId: 's2' }, {})
    await seedMemoryStage(dbM, sc('s2'), 2, 1000)
    const results = await Promise.all([3, 3, 3, 3].map((o) => claimMemoryStage(dbM, sc('s2'), o, 3000)))
    expect(results.filter(Boolean)).toHaveLength(1) // reflection/heartbeat can race — one winner
  })

  it('a save reload that rewinds the age does not re-claim a summarised stage', async () => {
    const { seedMemoryStage, claimMemoryStage } = await import('../../../../packages/db/ledger')
    await registerSim(dbM, { playerId: P, simId: 's3' }, {})
    await seedMemoryStage(dbM, sc('s3'), 1, 1000)
    expect(await claimMemoryStage(dbM, sc('s3'), 4, 4000)).toBe(true)
    expect(await claimMemoryStage(dbM, sc('s3'), 2, 2000)).toBe(false) // rewind — no re-claim
  })

  it('weekly memory is idempotent — a reload cannot append a duplicate week', async () => {
    const { writeMemory } = await import('../../../../packages/db/ledger')
    await registerSim(dbM, { playerId: P, simId: 's4' }, {})
    await writeMemory(dbM, sc('s4'), { kind: 'weekly', stage: 'child', body: 'first', simWeek: 5 })
    await writeMemory(dbM, sc('s4'), { kind: 'weekly', stage: 'child', body: 'dup', simWeek: 5 })
    const rows = await dbM.execute(sql`SELECT body FROM sim.memory WHERE player_id = ${P} AND sim_id = 's4' AND kind = 'weekly'`)
    expect((rows as unknown as unknown[]).length).toBe(1) // the unique index held
  })

  it('markAspirationSet flips the set-once flag', async () => {
    const { markAspirationSet } = await import('../../../../packages/db/ledger')
    await registerSim(dbM, { playerId: P, simId: 's5' }, {})
    await markAspirationSet(dbM, sc('s5'))
    const c = (await listSims(dbM)).find((x) => x.playerId === P && x.simId === 's5')
    expect(c?.aspirationSet).toBe(true)
  })
})

describeDb('soul week (postgres)', () => {
  const client2 = postgres(url, { max: 4 })
  const db2 = drizzle(client2)
  const P = `soul-wk-${process.pid}-${Date.now()}`
  const sc = (id: string): [string, string] => [P, id]

  const clean = () => db2.execute(sql`DELETE FROM sim.config WHERE player_id LIKE ${`${P}%`}`)
  beforeEach(clean)
  afterAll(async () => { await clean(); await client2.end() })

  it('a Sim never seen before is SEEDED, not reflected — an empty life has nothing to say', async () => {
    const { seedSoulWeek, claimSoulWeek } = await import('../../../../packages/db/ledger')
    await registerSim(db2, { playerId: P, simId: 's1' }, {})
    await seedSoulWeek(db2, sc('s1'), 10)
    // Seeded to 10, so week 10 must NOT be claimable — only a LATER week is.
    expect(await claimSoulWeek(db2, sc('s1'), 10)).toBe(false)
    expect(await claimSoulWeek(db2, sc('s1'), 11)).toBe(true)
  })

  it('two concurrent heartbeats buy the week ONCE — reflection costs a model call', async () => {
    const { seedSoulWeek, claimSoulWeek } = await import('../../../../packages/db/ledger')
    await registerSim(db2, { playerId: P, simId: 's2' }, {})
    await seedSoulWeek(db2, sc('s2'), 4)
    // The heartbeat fans out across a household on a timer, so this race is routine, not exotic.
    const results = await Promise.all([
      claimSoulWeek(db2, sc('s2'), 5), claimSoulWeek(db2, sc('s2'), 5),
      claimSoulWeek(db2, sc('s2'), 5), claimSoulWeek(db2, sc('s2'), 5),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it('a save reload rewinds the clock and must not re-buy a week already paid for', async () => {
    const { seedSoulWeek, claimSoulWeek } = await import('../../../../packages/db/ledger')
    await registerSim(db2, { playerId: P, simId: 's3' }, {})
    await seedSoulWeek(db2, sc('s3'), 1)
    expect(await claimSoulWeek(db2, sc('s3'), 9)).toBe(true)
    // Reloading an older save reports an EARLIER week. `<` not `<>` is what makes this false.
    expect(await claimSoulWeek(db2, sc('s3'), 3)).toBe(false)
  })

  it('writeSoul is the only path that can change the soul', async () => {
    const { writeSoul } = await import('../../../../packages/db/ledger')
    await registerSim(db2, { playerId: P, simId: 's4' }, {})
    await writeSoul(db2, sc('s4'), 'I keep starting things.')
    const c = (await listSims(db2)).find((x) => x.playerId === P && x.simId === 's4')
    expect(c?.soul).toBe('I keep starting things.')
    await writeSoul(db2, sc('s4'), 'I finished one.')
    const c2 = (await listSims(db2)).find((x) => x.playerId === P && x.simId === 's4')
    expect(c2?.soul).toBe('I finished one.')
  })
})


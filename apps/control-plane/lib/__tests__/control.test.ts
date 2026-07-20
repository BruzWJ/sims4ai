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
  configureSim, isPlayable, isRunning, listSims, registerSim, setSimStatus, type SimConfig,
} from '../control'

// Either variable. Gating ONLY on SIMS4AI_TEST_DATABASE_URL meant these tests skipped
// silently in every run that set the app's own DATABASE_URL — so 'tests pass'
// was reported while the entire Postgres suite never executed once.
const url = process.env.SIMS4AI_TEST_DATABASE_URL ?? process.env.DATABASE_URL

/* ─── pure predicates — no database needed ─────────────────────────────────── */

const cfg = (o: Partial<SimConfig>): SimConfig => ({
  userId: null, playerId: 'p', simId: 's', simName: null, householdId: null, householdName: null, status: 'unconfigured',
  provider: null, model: null, autonomy: 'live',
  maxLlmCallsPerHour: null, minResponseIntervalS: null, budgetUsd: null, params: {}, profile: null, goals: null, routine: null, ...o,
})

describe('isPlayable / isRunning', () => {
  it('is not playable until a model is chosen', () => {
    expect(isPlayable(cfg({}))).toBe(false)
    expect(isPlayable(cfg({ model: 'gpt-4o-mini' }))).toBe(true)
  })

  it('only running is running', () => {
    for (const status of ['unconfigured', 'ready', 'stopped'] as const) {
      expect(isRunning(cfg({ status }))).toBe(false)
    }
    expect(isRunning(cfg({ status: 'running' }))).toBe(true)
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
      expect(isRunning(c)).toBe(false)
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
      expect(c.status).toBe('ready')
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
      await setSimStatus(db, scope('s1'), 'running')
      const c = await configureSim(db, scope('s1'), { model: 'm2' })
      expect(c.status).toBe('running')
      expect(c.model).toBe('m2')
    })

    it('cannot start a Sim through the settings path — F2', async () => {
      await registerSim(db, scope('s1'))
      // `status` is part of SimConfig, so a caller can plausibly pass it. It must be ignored,
      // otherwise this is a way to run a Sim with no model.
      const c = await configureSim(db, scope('s1'), { status: 'running', provider: 'openrouter' })
      expect(c.status).toBe('unconfigured')
    })

    it('creates the row when the UI configures a Sim the game has never sent', async () => {
      const c = await configureSim(db, scope('cold'), { model: 'm1' })
      expect(c.status).toBe('ready')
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
      expect(c.status).toBe('ready')
    })
  })

  describe('setSimStatus', () => {
    it('REFUSES to start a Sim with no model', async () => {
      await registerSim(db, scope('s1'))
      expect(await setSimStatus(db, scope('s1'), 'running')).toBeNull()
      // And the refusal is real, not just an unreported return value.
      const [row] = await listSims(db)
      expect(row?.status).toBe('unconfigured')
    })

    it('starts a Sim that has one', async () => {
      await registerSim(db, scope('s1'))
      await configureSim(db, scope('s1'), { model: 'm1' })
      const c = await setSimStatus(db, scope('s1'), 'running')
      expect(c?.status).toBe('running')
      expect(isRunning(c!)).toBe(true)
    })

    it('stops a running Sim', async () => {
      await registerSim(db, scope('s1'))
      await configureSim(db, scope('s1'), { model: 'm1' })
      await setSimStatus(db, scope('s1'), 'running')
      const c = await setSimStatus(db, scope('s1'), 'stopped')
      expect(c?.status).toBe('stopped')
      expect(isRunning(c!)).toBe(false)
    })

    it('a stopped Sim can be started again without reconfiguring', async () => {
      await registerSim(db, scope('s1'))
      await configureSim(db, scope('s1'), { model: 'm1' })
      await setSimStatus(db, scope('s1'), 'stopped')
      expect((await setSimStatus(db, scope('s1'), 'running'))?.status).toBe('running')
    })

    it('returns null for a Sim that does not exist', async () => {
      expect(await setSimStatus(db, scope('ghost'), 'stopped')).toBeNull()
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

/** Tenant-scoped control-plane SQL contracts. */
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import type { Db } from '../../../../packages/db/index'
import { groupHouseholds } from '../../components/sims/households'
import {
  configureSim,
  getSim,
  listSims,
  registerSim,
  setSimStatus,
} from '../control'
import { resetPlayers, resetUsers, seedPlayer, testDbUrl } from './test-db'

const url = testDbUrl()
describe('household grouping', () => {
  const member = (playerId: string, householdId: string, simName: string | null) =>
    ({ playerId, simId: `${playerId}-${simName ?? 'x'}`, simName, householdId, householdName: 'Goth' })

  it('keeps same-name households with different IDs separate', () => {
    // Household is NOT NULL, so there is no "unnamed" bucket; the id is what separates two families
    // that happen to share a name.
    const groups = groupHouseholds([
      member('p', 'house-a', 'Ada'),
      member('p', 'house-b', 'Bea'),
      member('p', 'house-a', 'Cy'),
    ])
    expect(groups.map(({ name, rows }) => [name, rows.length])).toEqual([
      ['Goth', 2], ['Goth', 1],
    ])
  })

  it('keeps one household id owned by two installs apart', () => {
    // One account, two game installs whose saves share a household id. Merging them would put a
    // stranger's Sims in the same card grid as yours.
    const groups = groupHouseholds([
      member('install-1', 'house-a', 'Ada'),
      member('install-2', 'house-a', 'Bea'),
    ])
    expect(groups.map(({ playerId, rows }) => [playerId, rows.length])).toEqual([
      ['install-1', 1], ['install-2', 1],
    ])
  })

  it('orders Sims by name, with an unnamed Sim last rather than first', () => {
    const groups = groupHouseholds([
      member('p', 'house-a', null),
      member('p', 'house-a', 'Cy'),
      member('p', 'house-a', 'Ada'),
    ])
    expect(groups[0]!.rows.map((r) => r.simName)).toEqual(['Ada', 'Cy', null])
  })
})

describe('tenant-scoped control plane (postgres)', () => {
  const client = postgres(url, { max: 2 })
  const db = drizzle(client) as Db
  const prefix = `test-ctl-${process.pid}-${Date.now()}`
  const playerId = `${prefix}-player`
  const owner = `${prefix}-owner-a`
  const other = `${prefix}-owner-b`
  const scope = (simId: string) => ({ playerId, simId })
  const roster = { simName: null, householdId: 'house-1', householdName: 'Goth' }
  const register = (
    simId: string,
    opts: Partial<Parameters<typeof registerSim>[3]> = {},
  ) => registerSim(db, owner, scope(simId), { ...roster, ...opts })
  const configure = (simId: string, fields: Parameters<typeof configureSim>[3]) =>
    configureSim(db, owner, scope(simId), fields)
  const status = (simId: string, value: Parameters<typeof setSimStatus>[3]) =>
    setSimStatus(db, owner, scope(simId), value)

  beforeEach(async () => {
    await resetPlayers(db, `${prefix}%`)
    // `sim_owner_fk` is composite — a Sim can only be registered under a player this tenant
    // already owns, which is exactly the binding `/v1/household` establishes before any roster
    // sync. The second tenant exists but owns nothing, which is what makes the refusals below
    // about ownership rather than about a missing row.
    await seedPlayer(db, owner, playerId)
    await resetUsers(db, `${other}`)
    await db.execute(sql`
      INSERT INTO auth_user (id, name, email)
      VALUES (${other}, ${other}, ${`${other}@tests.invalid`})
      ON CONFLICT (id) DO NOTHING`)
  })

  afterAll(async () => {
    await resetPlayers(db, `${prefix}%`)
    await resetUsers(db, `${prefix}%`)
    await client.end()
  })

  it('registers inert, preserves known roster data, and is concurrency-idempotent', async () => {
    const first = await register('1', { simName: 'Bella' })
    expect(first).toMatchObject({ userId: owner, status: 'unconfigured', model: null })

    // The one roster enumeration supplies name and id together, so a NULL name is a fact.
    const again = await register('1', { simName: 'Bella' })
    expect(again.simName).toBe('Bella')
    const raced = await Promise.all(
      Array.from({ length: 8 }, () => register('2', { simName: 'Race' })),
    )
    expect(raced.every((row) => row.userId === owner)).toBe(true)
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM sim
      WHERE player_id = ${playerId} AND sim_id = '2'`)
    expect((rows[0] as { n: number }).n).toBe(1)
  })

  it('applies a genuine household move and is idempotent on a resync', async () => {
    // Household is NOT NULL: a failed read is refused at the mod, so the upsert only ever sees a
    // real household. A resync with the same one is a no-op; a move is a real UPDATE, not a null.
    await register('3', { simName: 'Bella', householdId: 'h-1', householdName: 'Goth' })
    const resynced = await register('3', { simName: 'Bella', householdId: 'h-1', householdName: 'Goth' })
    expect(resynced).toMatchObject({ householdId: 'h-1', householdName: 'Goth' })

    const moved = await register('3', { simName: 'Bella', householdId: 'h-2', householdName: 'Landgraab' })
    expect(moved).toMatchObject({ householdId: 'h-2', householdName: 'Landgraab' })
  })

  it('refuses an ownership transfer at the storage boundary', async () => {
    await register('4')
    await expect(registerSim(db, other, scope('4'), roster)).rejects.toThrow('owner mismatch')
    expect((await getSim(db, owner, scope('4')))?.userId).toBe(owner)
    expect(await getSim(db, other, scope('4'))).toBeNull()
  })

  it('promotes only after model configuration and persists exact settings', async () => {
    await register('5')
    const configured = await configure('5', {
      provider: 'openrouter',
      model: 'model-a',
      minResponseIntervalSimMin: 45,
      budgetUsd: '12.3456',
      params: { temperature: 0.7, broken: Number.NaN },
    })
    expect(configured).toMatchObject({
      status: 'paused',
      minResponseIntervalSimMin: 45,
      // numeric(12,4) read as a string, never through a float — ARCHITECTURE.md §7.
      budgetUsd: '12.3456',
      params: { temperature: 0.7, broken: null },
    })
    expect((await listSims(db, owner)).map((row) => row.simId)).toContain('5')
    expect(await listSims(db, other)).toEqual([])
  })

  it('scopes configure and status updates by owner', async () => {
    await register('6')
    expect(await configureSim(db, other, scope('6'), { model: 'stolen' })).toBeNull()
    expect(await setSimStatus(db, other, scope('6'), 'paused')).toBeNull()
    expect((await getSim(db, owner, scope('6')))?.model).toBeNull()
  })

  it('enforces model-backed lifecycle transitions atomically', async () => {
    await register('7')
    expect(await status('7', 'enabled')).toBeNull()
    await configure('7', { model: 'model-a', provider: 'provider-a', budgetUsd: '5' })
    expect(await status('7', 'enabled')).toMatchObject({ status: 'enabled', controlEpoch: 1 })
    expect(await status('7', 'enabled')).toMatchObject({ status: 'enabled', controlEpoch: 1 })
    expect(await configure('7', {
      model: null, provider: 'provider-b', budgetUsd: '99',
    })).toBeNull()
    expect(await getSim(db, owner, scope('7'))).toMatchObject({
      status: 'enabled', model: 'model-a', provider: 'provider-a', budgetUsd: '5.0000',
    })
    // `sim_enabled_model_check` — the database, not the route, is what makes this impossible.
    await expect(db.execute(sql`
      UPDATE sim SET model = NULL
      WHERE player_id = ${playerId} AND sim_id = '7'`)).rejects.toThrow()
    expect(await status('7', 'paused')).toMatchObject({ status: 'paused', controlEpoch: 2 })
    expect(await status('7', 'enabled')).toMatchObject({ status: 'enabled', controlEpoch: 3 })
  })

  it('serializes concurrent start and model clear without an enabled model-less state', async () => {
    await register('8')
    await configure('8', { model: 'model-a' })

    const [started, cleared] = await Promise.all([
      status('8', 'enabled'),
      configure('8', { model: null }),
    ])
    const final = await getSim(db, owner, scope('8'))

    expect([started, cleared].filter((value) => value !== null)).toHaveLength(1)
    expect(final?.status === 'enabled' && final.model === null).toBe(false)
    expect(final).toEqual(started ?? cleared)
  })
})

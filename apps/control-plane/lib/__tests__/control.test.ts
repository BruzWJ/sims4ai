/** Tenant-scoped control-plane SQL contracts. */
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import {
  configureSim,
  getSim,
  isEnabled,
  isPlayable,
  listSims,
  registerSim,
  setSimStatus,
  type SimConfig,
} from '../control'
import { testDbUrl } from './test-db'

const url = testDbUrl()
const cfg = (o: Partial<SimConfig>): SimConfig => ({
  userId: 'owner',
  playerId: 'p',
  simId: 's',
  simName: null,
  householdId: null,
  householdName: null,
  status: 'unconfigured',
  provider: null,
  model: null,
  maxLlmCallsPerHour: null,
  minResponseIntervalS: null,
  memoryFlushIntervalDays: 7,
  soulReflectionIntervalDays: 7,
  budgetUsd: null,
  params: {},
  soul: null,
  memoryFlushPeriod: null,
  soulReflectionPeriod: null,
  memoryWindowStartTicks: null,
  memoryCursorId: 0,
  soulReflectionAtTicks: null,
  memoryStage: null,
  stageStartTicks: null,
  ...o,
})

describe('control predicates', () => {
  it('requires a model to be playable and enabled status to run', () => {
    expect(isPlayable(cfg({}))).toBe(false)
    expect(isPlayable(cfg({ model: 'model' }))).toBe(true)
    expect(isEnabled(cfg({ status: 'paused' }))).toBe(false)
    expect(isEnabled(cfg({ status: 'enabled' }))).toBe(true)
  })
})

const describeDb = url ? describe : describe.skip

describeDb('tenant-scoped control plane (postgres)', () => {
  const client = postgres(url ?? '', { max: 2 })
  const db = drizzle(client)
  const playerId = `test-ctl-${process.pid}-${Date.now()}`
  const owner = 'owner-a'
  const other = 'owner-b'
  const scope = (simId: string) => ({ playerId, simId })
  const register = (simId: string, opts: Parameters<typeof registerSim>[3] = {}) =>
    registerSim(db, owner, scope(simId), opts)
  const configure = (simId: string, fields: Parameters<typeof configureSim>[3]) =>
    configureSim(db, owner, scope(simId), fields)
  const status = (simId: string, value: Parameters<typeof setSimStatus>[3]) =>
    setSimStatus(db, owner, scope(simId), value)

  const cleanup = () => db.execute(sql`DELETE FROM sim.config WHERE player_id = ${playerId}`)

  beforeEach(cleanup)
  afterAll(async () => {
    await cleanup()
    await client.end()
  })

  it('registers inert, preserves known roster data, and is concurrency-idempotent', async () => {
    const first = await register('one', { simName: 'Bella' })
    expect(first).toMatchObject({ userId: owner, status: 'unconfigured', model: null })

    const again = await register('one')
    expect(again.simName).toBe('Bella')
    const raced = await Promise.all(
      Array.from({ length: 8 }, () => register('race', { simName: 'Race' })),
    )
    expect(raced.every((row) => row.userId === owner)).toBe(true)
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM sim.config
      WHERE player_id = ${playerId} AND sim_id = 'race'`)
    expect((rows[0] as { n: number }).n).toBe(1)
  })

  it('refuses an ownership transfer at the storage boundary', async () => {
    await register('owned')
    await expect(registerSim(db, other, scope('owned'))).rejects.toThrow('owner mismatch')
    expect((await getSim(db, owner, scope('owned')))?.userId).toBe(owner)
    expect(await getSim(db, other, scope('owned'))).toBeNull()
  })

  it('promotes only after model configuration and persists exact settings', async () => {
    await register('configured')
    const configured = await configure('configured', {
      provider: 'openrouter',
      model: 'model-a',
      minResponseIntervalS: 45,
      budgetUsd: '12.3456',
      params: { temperature: 0.7, broken: Number.NaN },
    })
    expect(configured).toMatchObject({
      status: 'paused',
      minResponseIntervalS: 45,
      budgetUsd: '12.3456',
      params: { temperature: 0.7, broken: null },
    })
    expect((await listSims(db, owner)).map((row) => row.simId)).toContain('configured')
    expect(await listSims(db, other)).toEqual([])
  })

  it('scopes configure and status updates by owner', async () => {
    await register('protected')
    expect(await configureSim(db, other, scope('protected'), { model: 'stolen' })).toBeNull()
    expect(await setSimStatus(db, other, scope('protected'), 'paused')).toBeNull()
    expect((await getSim(db, owner, scope('protected')))?.model).toBeNull()
  })

  it('enforces model-backed lifecycle transitions atomically', async () => {
    await register('life')
    expect(await status('life', 'enabled')).toBeNull()
    await configure('life', { model: 'model-a', provider: 'provider-a', budgetUsd: '5' })
    expect((await status('life', 'enabled'))?.status).toBe('enabled')
    expect(await configure('life', {
      model: null, provider: 'provider-b', budgetUsd: '99',
    })).toBeNull()
    expect(await getSim(db, owner, scope('life'))).toMatchObject({
      status: 'enabled', model: 'model-a', provider: 'provider-a', budgetUsd: '5.0000',
    })
    await expect(db.execute(sql`
      UPDATE sim.config SET model = NULL
      WHERE player_id = ${playerId} AND sim_id = 'life'`)).rejects.toThrow()
    expect((await status('life', 'paused'))?.status).toBe('paused')
    expect((await status('life', 'enabled'))?.status).toBe('enabled')
  })

  it('serializes concurrent start and model clear without an enabled model-less state', async () => {
    await register('start-clear-race')
    await configure('start-clear-race', { model: 'model-a' })

    const [started, cleared] = await Promise.all([
      status('start-clear-race', 'enabled'),
      configure('start-clear-race', { model: null }),
    ])
    const final = await getSim(db, owner, scope('start-clear-race'))

    expect([started, cleared].filter((value) => value !== null)).toHaveLength(1)
    expect(final?.status === 'enabled' && final.model === null).toBe(false)
    expect(final).toEqual(started ?? cleared)
  })
})

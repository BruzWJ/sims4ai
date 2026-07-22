import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import type { Db } from '../../../../packages/db/index'
import { claimOwnership, verifyOwnership } from '../auth'
import { testDbUrl } from './test-db'

const url = testDbUrl()
const describeDb = url ? describe : describe.skip

describeDb('player ownership (postgres)', () => {
  const client = postgres(url ?? '', { max: 4 })
  const db = drizzle(client) as Db
  const prefix = `ownership-${process.pid}-${Date.now()}`

  afterEach(async () => {
    await db.execute(sql`DELETE FROM sim.player_owner WHERE player_id LIKE ${`${prefix}%`}`)
  })

  afterAll(async () => {
    await client.end()
  })

  it('verification is read-only and cannot reserve an unclaimed install', async () => {
    const playerId = `${prefix}-verify`
    await expect(verifyOwnership(db, { userId: 'attacker' }, playerId)).resolves.toEqual({
      ok: false,
      reason: 'unclaimed',
    })
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM sim.player_owner WHERE player_id = ${playerId}`) as { n: number }[]
    expect(Number(rows[0]?.n)).toBe(0)
  })

  it('atomically lets exactly one concurrent household sync claim a player id', async () => {
    const playerId = `${prefix}-race`
    const [a, b] = await Promise.all([
      claimOwnership(db, { userId: 'user-a' }, playerId),
      claimOwnership(db, { userId: 'user-b' }, playerId),
    ])

    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1)
    const winner = a.ok ? 'user-a' : 'user-b'
    const loser = winner === 'user-a' ? 'user-b' : 'user-a'
    await expect(verifyOwnership(db, { userId: winner }, playerId)).resolves.toEqual({ ok: true })
    await expect(verifyOwnership(db, { userId: loser }, playerId)).resolves.toEqual({
      ok: false,
      reason: 'owned_by_another_tenant',
    })
  })
})

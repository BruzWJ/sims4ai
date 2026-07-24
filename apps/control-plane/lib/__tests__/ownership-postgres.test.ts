import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Db } from '../../../../packages/db/index'
import { claimOwnership, verifyOwnership } from '../auth'
import { resetPlayers, resetUsers, seedUser, testDbUrl } from './test-db'

describe('player ownership (postgres)', () => {
  const client = postgres(testDbUrl(), { max: 4 })
  const db = drizzle(client) as Db
  const prefix = `ownership-${process.pid}-${Date.now()}`
  const attacker = `${prefix}-attacker`
  const userA = `${prefix}-user-a`
  const userB = `${prefix}-user-b`

  // `player.user_id` is a real foreign key to `auth_user`, so a claim can only ever name an
  // account that exists. That is the point: tenancy has one authority, and it is the database.
  beforeEach(async () => {
    for (const userId of [attacker, userA, userB]) await seedUser(db, userId)
  })

  afterEach(async () => { await resetPlayers(db, `${prefix}%`) })

  afterAll(async () => {
    await resetPlayers(db, `${prefix}%`)
    await resetUsers(db, `${prefix}%`)
    await client.end()
  })

  it('verification is read-only and cannot reserve an unclaimed install', async () => {
    const playerId = `${prefix}-verify`
    await expect(verifyOwnership(db, { userId: attacker }, playerId)).resolves.toEqual({
      ok: false,
      reason: 'unclaimed',
    })
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM player WHERE player_id = ${playerId}`) as { n: number }[]
    expect(Number(rows[0]?.n)).toBe(0)
  })

  it('atomically lets exactly one concurrent household sync claim a player id', async () => {
    const playerId = `${prefix}-race`
    const [a, b] = await Promise.all([
      claimOwnership(db, { userId: userA }, playerId),
      claimOwnership(db, { userId: userB }, playerId),
    ])

    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1)
    const winner = a.ok ? userA : userB
    const loser = winner === userA ? userB : userA
    await expect(verifyOwnership(db, { userId: winner }, playerId)).resolves.toEqual({ ok: true })
    await expect(verifyOwnership(db, { userId: loser }, playerId)).resolves.toEqual({
      ok: false,
      reason: 'owned_by_another_tenant',
    })
  })
})

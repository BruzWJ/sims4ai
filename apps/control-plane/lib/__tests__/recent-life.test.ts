/**
 * RECENT LIFE — the Sim's own account of its week, and the only continuity it carries between turns.
 *
 * Rebuilt from `decision` on every turn (durable, never dropped), so a change to this query
 * silently changes what every Sim remembers. The properties asserted here, each a real decision:
 *   - a DELIBERATED decision reads back in the Sim's own words (the sentence IS the line),
 *   - an AUTOPILOT act (drive / survival fallback, no reason) reads as the bare label — reflex is
 *     lighter than choice, and nothing synthetic is invented for it,
 *   - a thought with no action occupies a slot exactly like an act — that IS the inner voice,
 *   - a failed action is marked so it cannot repeat a doomed action forever; success is silent,
 *   - the server's own refusals are OUR bookkeeping and never reach the Sim's memory,
 *   - the window is the current sim-week, bounded on `abs_ticks` (a reload rewinds the clock).
 */
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import {
  resolveRun,
  runIdentity,
  type Db,
  type DecisionOutcome,
  type Scope,
} from '../../../../packages/db/index'
import { formatRecentLife, loadRecentLife, type LifeEntry } from '../recent-life'

import { resetPlayers, resetUsers, seedSim, testDbUrl } from './test-db'

const url = testDbUrl()

/* ─── the formatter — pure, no database ────────────────────────────────────── */

const entry = (o: Partial<LifeEntry> = {}): LifeEntry => ({
  reason: null, actionLabel: null, status: null,
  causedBy: null, simDay: null, simHour: null, ...o,
})

describe('formatRecentLife — what the Sim reads back', () => {
  it('renders a deliberated decision in the Sim\'s own words — the sentence is the line', () => {
    const line = formatRecentLife([
      entry({ actionLabel: 'Talk to Mortimer', reason: 'want to check on Mortimer, he looked upset', simDay: 3, simHour: 14 }),
    ])

    // No trigger, no mechanical action_label, no parenthetical — the model's own sentence stands.
    expect(line).toContain('want to check on Mortimer, he looked upset')
    expect(line).toContain('day 3 14:00')
    expect(line).not.toContain('Talk to Mortimer')
  })

  it('renders an autopilot act as the bare label, with no invented reason', () => {
    // Drive / survival-fallback acts carry no first-person reason; they read as the plain thing done.
    const line = formatRecentLife([entry({ actionLabel: 'Grab a Plate of Leftovers' })])
    expect(line).toContain('Grab a Plate of Leftovers')
    expect(line).not.toContain('because')
  })

  it('renders a thought as its own line when nothing was done', () => {
    const line = formatRecentLife([entry({ reason: 'too wiped for the gym, letting it pass' })])
    expect(line).toContain('too wiped for the gym, letting it pass')
  })

  it('marks a failure, and stays silent about success', () => {
    const failed = formatRecentLife([entry({ actionLabel: 'Make Breakfast', reason: 'want to make breakfast', status: 'failed' })])
    const gone = formatRecentLife([entry({ actionLabel: 'Watch TV', status: 'gone' })])
    const ok = formatRecentLife([entry({ actionLabel: 'Read Book', status: 'acted' })])

    expect(failed).toContain('[failed]')
    expect(gone).toContain('[gone]')
    expect(ok).not.toContain('[')
  })

  it('survives entries with nothing in them', () => {
    expect(() => formatRecentLife([entry({})])).not.toThrow()
    expect(formatRecentLife([entry({})])).toBe('')
    expect(formatRecentLife([])).toBe('')
  })
})

/* ─── the query ────────────────────────────────────────────────────────────── */

describe('loadRecentLife (postgres)', () => {
  const client = postgres(url, { max: 2 })
  const db = drizzle(client) as Db
  const prefix = `rl-${process.pid}-${Date.now()}`
  const userId = `${prefix}-user`
  const scope = { playerId: `${prefix}-player`, simId: '1' }
  const key: Scope = [scope.playerId, scope.simId]
  let runId = ''

  beforeEach(async () => {
    await resetPlayers(db, `${prefix}%`)
    await seedSim(db, userId, key)
    runId = await resolveRun(db, key, runIdentity({
      provider: 'openrouter', model: 'model-a', params: {}, codeVersion: null,
    }))
  })

  afterAll(async () => {
    await resetPlayers(db, `${prefix}%`)
    await resetUsers(db, `${prefix}%`)
    await client.end({ timeout: 5 })
  })

  /**
   * One durable decision row, written the way the turn writes it: `reason` null = autopilot,
   * `action` null = a thought. No fence here — this suite is about the READ.
   */
  const decide = async (o: {
    action?: string | null
    reason?: string | null
    status?: string | null
    outcome?: DecisionOutcome
    causedBy?: string
    simDay?: number
    absTicks: number
  }): Promise<void> => {
    await db.execute(sql`
      INSERT INTO decision
        (player_id, sim_id, run_id, outcome, caused_by, action_id, action_label, description,
         status, abs_ticks, sim_day, sim_hour)
      VALUES (${scope.playerId}, ${scope.simId}, ${runId}::uuid,
              ${o.outcome ?? (o.action == null ? 'noop' : 'act')},
              ${o.causedBy ?? 'queue_idle'}, ${o.action ?? null}, ${o.action ?? null},
              ${o.reason ?? null}, ${o.status ?? null},
              ${o.absTicks}, ${o.simDay ?? 3}, 12)`)
  }

  it('remembers what the Sim did on autopilot, not just what a model decided', async () => {
    // The drive layer records no reason at all and still produces real living.
    await decide({ action: 'Have Grilled Cheese', outcome: 'drive', absTicks: 900 })
    const got = await loadRecentLife(db, scope)
    expect(got.map((e) => e.actionLabel)).toContain('Have Grilled Cheese')
    // It has no reason, so it renders as the bare label.
    expect(formatRecentLife(got)).toContain('Have Grilled Cheese')
  })

  it('keeps acts and thoughts, in oldest-first order', async () => {
    await decide({ action: 'Eat', reason: 'want to eat, I am starving', absTicks: 1000 })
    await decide({ reason: 'not hungry yet, letting it pass', absTicks: 1001 })

    const got = await loadRecentLife(db, scope)

    expect(got).toHaveLength(2)
    expect(got.map((e) => e.actionLabel)).toEqual(['Eat', null])
    expect(got[1]?.reason).toBe('not hungry yet, letting it pass')
  })

  it('gives a thought a slot, so the inner voice reaches the next turn', async () => {
    await decide({
      reason: 'I keep thinking about the fire', causedBy: 'intrusive_thought', absTicks: 2000,
    })

    const got = await loadRecentLife(db, scope)

    expect(got).toHaveLength(1)
    expect(got[0]?.reason).toBe('I keep thinking about the fire')
  })

  it('excludes a technical ingress failure that has no authored prose or action', async () => {
    await decide({ outcome: 'error', causedBy: 'heartbeat', absTicks: 2001 })

    expect(await loadRecentLife(db, scope)).toEqual([])
  })

  it('excludes the server\'s own refusals — they are our bookkeeping, not the Sim\'s life', async () => {
    await decide({ action: 'Read Book', reason: 'want to read', absTicks: 2500 })
    for (const outcome of ['budget', 'no_lease', 'capacity', 'deadline'] as const) {
      await decide({ action: 'Refused', reason: `refused: ${outcome}`, outcome, absTicks: 2501 })
    }

    const got = await loadRecentLife(db, scope)
    expect(got.map((e) => e.actionLabel)).toEqual(['Read Book'])
  })

  it('reads the outcome status written back onto the decision row', async () => {
    await decide({
      action: 'Make Breakfast', reason: 'want to make breakfast', status: 'failed', absTicks: 3000,
    })

    const got = await loadRecentLife(db, scope)

    expect(got).toHaveLength(1)
    expect(got[0]?.status).toBe('failed')
    expect(formatRecentLife(got)).toContain('[failed]')
  })

  it('remembers life-management outcomes as ordinary actions', async () => {
    await decide({
      action: 'Sell Apple',
      reason: 'I sell the apple because I no longer need it.',
      status: 'failed',
      causedBy: 'body_result',
      absTicks: 3001,
    })

    const got = await loadRecentLife(db, scope)

    expect(got).toEqual([
      expect.objectContaining({
        actionLabel: 'Sell Apple',
        reason: 'I sell the apple because I no longer need it.',
        status: 'failed',
        causedBy: 'body_result',
      }),
    ])
    expect(formatRecentLife(got)).toContain('[failed]')
  })

  it('carries the whole window, not a fixed 24', async () => {
    for (let i = 0; i < 30; i += 1) {
      await decide({ action: `Act ${i}`, absTicks: i })
    }
    const got = await loadRecentLife(db, scope)
    expect(got).toHaveLength(30)
    expect(got[29]?.actionLabel).toBe('Act 29')
  })

  it('does NOT go blank on Sunday, when the weekday index wraps to 0', async () => {
    for (let d = 1; d <= 6; d += 1) {
      await decide({ action: `Day ${d}`, simDay: d, absTicks: d * 1000 })
    }
    // Sunday: weekday 0, but LATER in absolute time than everything above.
    const got = await loadRecentLife(db, scope, { upToAbsTicks: 7000 })

    expect(got).toHaveLength(6)
    expect(got.map((e) => e.actionLabel)).toContain('Day 6')
  })

  it('the reflection lower bound excludes events from before the last reflection', async () => {
    await decide({ action: 'Old week', absTicks: 1000 })
    await decide({ action: 'This week', absTicks: 5000 })

    const got = await loadRecentLife(db, scope, { sinceAbsTicks: 4000 })
    expect(got.map((e) => e.actionLabel)).toEqual(['This week'])
  })

  it('hides a future the save undid, when the clock rewinds', async () => {
    await decide({ action: 'Before', absTicks: 1000 })
    await decide({ action: 'Undone future', absTicks: 9000 })

    // Player reloaded an earlier save: abs_ticks back at 2000. The Sim must not recall the undone future.
    const got = await loadRecentLife(db, scope, { upToAbsTicks: 2000 })

    expect(got.map((e) => e.actionLabel)).toEqual(['Before'])
  })

  it('partitions rows that share one game tick by decision id, exactly', async () => {
    await decide({ action: 'First', absTicks: 4000 })
    await decide({ action: 'Second', absTicks: 4000 })
    const ids = await db.execute(sql`
      SELECT id::text FROM decision
      WHERE player_id = ${scope.playerId} AND sim_id = ${scope.simId}
      ORDER BY id`) as { id: string }[]

    // Ticks alone cannot separate these two; the operational journal's own ids can.
    const after = await loadRecentLife(db, scope, { afterDecisionId: Number(ids[0]!.id) })
    expect(after.map((e) => e.actionLabel)).toEqual(['Second'])
    const through = await loadRecentLife(db, scope, { throughDecisionId: Number(ids[0]!.id) })
    expect(through.map((e) => e.actionLabel)).toEqual(['First'])
  })
})

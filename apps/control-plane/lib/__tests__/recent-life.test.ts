/**
 * The event window — everything the Sim carries from one turn to the next.
 *
 * This file exists because the window had NO test at all while being the only continuity the Sim
 * has. Nothing about it is persisted: it is rebuilt from the record on every turn, which is what
 * makes it fair across models (no model can forget to write its memory, or buy more of it by being
 * verbose). That also means a change to this query silently changes what every Sim remembers, with
 * nothing to catch it.
 *
 * The properties asserted here, each of which was a real decision:
 *   - a turn the SIM lived through is kept; a turn the SERVER refused is not (`used_llm`),
 *   - a thought with no action occupies a slot exactly like an action — that IS the inner voice,
 *   - the trigger is rendered, so the Sim can see what prompted it and not just what it did,
 *   - a failed action is marked, so it cannot repeat a doomed action forever,
 *   - the outcome comes from the LATEST tool_call row, because a dispatch and its result are two
 *     rows sharing one id.
 */
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import { formatRecentLife, loadRecentLife, WINDOW, type LifeEntry } from '../recent-life'

import { testDbUrl } from './test-db'

const url = testDbUrl()

/* ─── the formatter — pure, no database ────────────────────────────────────── */

const entry = (o: Partial<LifeEntry> = {}): LifeEntry => ({
  trigger: null, action: null, reason: null, status: null, simDay: null, simHour: null, ...o,
})

describe('formatRecentLife — what the Sim reads back', () => {
  it('renders what happened, not just what it did', () => {
    const line = formatRecentLife([
      entry({ trigger: 'social_incoming', action: 'Talk to Mortimer', reason: 'he looked upset', simDay: 3, simHour: 14 }),
    ])

    // The trigger used to be SELECTed and then dropped at formatting, so every entry read as an
    // unprompted impulse — the Sim knew it talked to Mortimer, never that Mortimer approached it.
    expect(line).toContain('social_incoming')
    expect(line).toContain('Talk to Mortimer')
    expect(line).toContain('he looked upset')
    expect(line).toContain('day 3 14:00')
  })

  it('renders a thought as its own entry when nothing was done', () => {
    const line = formatRecentLife([entry({ trigger: 'ai.chat', reason: 'I should call my sister' })])

    expect(line).toContain('thought:')
    expect(line).toContain('I should call my sister')
  })

  it('marks a failure, and stays silent about success', () => {
    const failed = formatRecentLife([entry({ action: 'Make Breakfast', status: 'failed' })])
    const gone = formatRecentLife([entry({ action: 'Watch TV', status: 'gone' })])
    const ok = formatRecentLife([entry({ action: 'Read Book', status: 'acted' })])

    // A Sim whose history says it simply "made breakfast" will try again forever. It learns of the
    // failure inside the turn and, without this, never again.
    expect(failed).toContain('[failed]')
    // `gone` is a different thing to say than `failed` — the object was sold out from under it.
    expect(gone).toContain('[gone]')
    // The normal state of the LATEST action: the game reports back on a later request. Marking it
    // told the Sim its most recent act had gone wrong, using an internal state-machine word.
    expect(formatRecentLife([entry({ action: 'Cook', status: 'dispatched' })])).not.toContain('[')
    // Annotating every success with "(worked)" would spend tokens stating the default.
    expect(ok).not.toContain('[')
  })

  it('survives entries with nothing in them', () => {
    expect(() => formatRecentLife([entry({})])).not.toThrow()
    expect(formatRecentLife([])).toBe('')
  })
})

/* ─── the query ────────────────────────────────────────────────────────────── */

const describeDb = url ? describe : describe.skip

describeDb('loadRecentLife (postgres)', () => {
  const client = postgres(url ?? '', { max: 2 })
  const db = drizzle(client)
  const scope = { playerId: 'rl-player', simId: 'rl-sim' }
  let simUid = ''

  afterAll(async () => {
    await client`DELETE FROM research.sim WHERE player_id = ${scope.playerId}`.catch(() => undefined)
    await client.end({ timeout: 5 })
  })

  beforeEach(async () => {
    await db.execute(sql`DELETE FROM research.sim WHERE player_id = ${scope.playerId}`)
    const rows = await db.execute(sql`
      INSERT INTO research.sim (sim_uid, player_id, sim_id)
      VALUES (gen_random_uuid(), ${scope.playerId}, ${scope.simId})
      RETURNING sim_uid`)
    simUid = (rows as unknown as { sim_uid: string }[])[0]?.sim_uid ?? ''
  })

  /** One decision row. `usedLlm` is the line between "the Sim lived this" and "the server refused". */
  const decide = async (o: {
    outcome: string; usedLlm: boolean; action?: string | null; reason?: string | null
    trigger?: string; ts: number; simDay?: number; absTicks?: number
  }): Promise<string> => {
    const rows = await db.execute(sql`
      INSERT INTO research.decision
        (decision_uid, sim_uid, ts, trigger, outcome, used_llm, action_label, reason,
         sim_day, sim_hour, abs_ticks)
      VALUES (gen_random_uuid(), ${simUid}, to_timestamp(${o.ts}), ${o.trigger ?? 'queue_idle'},
              ${o.outcome}, ${o.usedLlm}, ${o.action ?? null}, ${o.reason ?? null},
              ${o.simDay ?? 3}, 12, ${o.absTicks ?? o.ts * 1000})
      RETURNING decision_uid`)
    return (rows as unknown as { decision_uid: string }[])[0]?.decision_uid ?? ''
  }

  it('remembers what the Sim did on its OWN initiative, not just what a model decided', async () => {
    // The deterministic drive layer records usedLlm=false and produces MOST of what a Sim does.
    // Filtering the window on `used_llm` excluded all of it: the Sim could recall conversations
    // and nothing it had ever chosen to do by itself.
    await decide({ outcome: 'drive', usedLlm: false, action: 'Have Grilled Cheese', ts: 900 })
    const got = await loadRecentLife(db, scope)
    expect(got.map((e) => e.action)).toContain('Have Grilled Cheese')
  })

  it('keeps a turn the Sim lived through, drops one the server refused', async () => {
    await decide({ outcome: 'act', usedLlm: true, action: 'Eat', ts: 1000 })
    await decide({ outcome: 'noop', usedLlm: true, reason: 'not hungry yet', ts: 1001 })
    // Gated before the model ever ran — real research data, but nobody experienced it.
    await decide({ outcome: 'fast_forward', usedLlm: false, ts: 1002 })
    await decide({ outcome: 'off_lot', usedLlm: false, ts: 1003 })

    const got = await loadRecentLife(db, scope)

    expect(got).toHaveLength(2)
    expect(got.map((e) => e.action)).toEqual(['Eat', null])
    expect(got[1]?.reason).toBe('not hungry yet')
  })

  it('gives a thought a slot, so the inner voice reaches the next turn', async () => {
    await decide({ outcome: 'noop', usedLlm: true, reason: 'I keep thinking about the fire', trigger: 'ai.chat', ts: 2000 })

    const got = await loadRecentLife(db, scope)

    // The old filter was `action_label IS NOT NULL`, so a thought was recorded and then never
    // re-entered the prompt — the inner voice existed for exactly one turn and vanished.
    expect(got).toHaveLength(1)
    expect(got[0]?.reason).toBe('I keep thinking about the fire')
  })

  it('reads the LATEST tool_call state, not the stale dispatch', async () => {
    const uid = await decide({ outcome: 'act', usedLlm: true, action: 'Make Breakfast', ts: 3000 })
    // A dispatch and its result are two rows carrying the SAME tool_call_id. A plain join would
    // duplicate the entry and show `dispatched` half the time.
    await db.execute(sql`
      INSERT INTO research.tool_call (tool_uid, sim_uid, decision_uid, ts, tool_call_id, name, status, ok)
      VALUES (gen_random_uuid(), ${simUid}, ${uid}, to_timestamp(3000), 'tc1', 'act', 'dispatched', NULL),
             (gen_random_uuid(), ${simUid}, ${uid}, to_timestamp(3001), 'tc1', 'act', 'failed', false)`)

    const got = await loadRecentLife(db, scope)

    expect(got).toHaveLength(1)
    expect(got[0]?.status).toBe('failed')
    expect(formatRecentLife(got)).toContain('[failed]')
  })

  it(`carries ${WINDOW} events and lets the oldest fall off`, async () => {
    for (let i = 0; i < WINDOW + 6; i += 1) {
      await decide({ outcome: 'act', usedLlm: true, action: `Act ${i}`, ts: 4000 + i })
    }

    const got = await loadRecentLife(db, scope)

    expect(got).toHaveLength(WINDOW)
    // Oldest first, so it reads as a narrative — and the first six are simply gone.
    expect(got[0]?.action).toBe('Act 6')
    expect(got[WINDOW - 1]?.action).toBe(`Act ${WINDOW + 5}`)
  })

  /**
   * The bug that cost a migration to fix properly.
   *
   * `sim_day` is `DateAndTime.day()` — `absolute_seconds() / SECONDS_PER_DAY % DAYS_PER_WEEK` —
   * a weekday index that WRAPS 0..6 (decompiled EA source, unchanged 2014→2025). The guard used to
   * be `WHERE sim_day < :today`, which on a SUNDAY (`today = 0`) matched nothing at all: the Sim
   * woke up every seventh day with no recent life whatsoever, and the blackout was
   * indistinguishable from the memory decay this platform exists to measure.
   */
  it('does NOT go blank on Sunday, when the weekday index wraps to 0', async () => {
    // Six days of life, Monday..Saturday, with a monotonic tick that keeps climbing.
    for (let d = 1; d <= 6; d += 1) {
      await decide({ outcome: 'act', usedLlm: true, action: `Day ${d}`, ts: 7000 + d, simDay: d, absTicks: d * 1000 })
    }
    // Now it is Sunday: weekday 0, but LATER in absolute time than everything above.
    const got = await loadRecentLife(db, scope, { upToAbsTicks: 7000 })

    expect(got).toHaveLength(6)
    expect(got.map((e) => e.action)).toContain('Day 6')
  })

  it('the reflection lower bound excludes events from before the last reflection', async () => {
    // The weekly reflection reads everything SINCE it last reflected — a lower bound on abs_ticks.
    // An ordinary turn has no lower bound and sees the 24 most recent; the reflection is the only
    // caller that passes `sinceAbsTicks`, so this pins that the SQL clause actually filters.
    await decide({ outcome: 'act', usedLlm: true, action: 'Old week', ts: 9000, absTicks: 1000 })
    await decide({ outcome: 'act', usedLlm: true, action: 'This week', ts: 9001, absTicks: 5000 })

    const got = await loadRecentLife(db, scope, { sinceAbsTicks: 4000 })
    expect(got.map((e) => e.action)).toEqual(['This week'])
  })

  it('hides a future the save undid, when the clock rewinds', async () => {
    await decide({ outcome: 'act', usedLlm: true, action: 'Before', ts: 8000, absTicks: 1000 })
    await decide({ outcome: 'act', usedLlm: true, action: 'Undone future', ts: 8001, absTicks: 9000 })

    // Player reloaded an earlier save: abs_ticks is back at 2000. The Sim must not recall a thing
    // that, from where it now stands, has not happened.
    const got = await loadRecentLife(db, scope, { upToAbsTicks: 2000 })

    expect(got.map((e) => e.action)).toEqual(['Before'])
  })
})

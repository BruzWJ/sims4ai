/**
 * The Sim-life query layer, against the real database.
 *
 * Postgres-backed rather than mocked for the same two reasons the Arena suite was: ownership is a
 * property of the SQL (tenancy is proved by `user_id`, never remembered by the caller), and every
 * count / sum / cost / bigint crosses into the UI as an EXACT STRING. The tests that matter here
 * are the ones a mock could not catch — that the row list never names the TOASTed text columns,
 * that a save-reload tick regression surfaces as a branch boundary, and that lifetime totals sum
 * across every run of a life.
 */
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import type { Db } from '../../../../packages/db/index'
import {
  getLifeGrid, getLifeHeader, getLifeMinimap, getMemories, getSegmentBoundaries,
  getTurn, listSimSummaries, listTurns, resolveSim,
} from '../life'
import { resetPlayers, resetUsers, seedSim, testDbUrl } from './test-db'

const client = postgres(testDbUrl(), { max: 3 })
const db = drizzle(client) as Db

const marker = `life-${process.pid}-${Date.now()}`
const USER_A = `${marker}-user-a`
const USER_B = `${marker}-user-b`
const PLAYER_A = `${marker}-player-a`
const SIM = 'sim-1'
const DAY_TICKS = 2_160_000

beforeEach(async () => { await resetPlayers(db, `${marker}%`) })
afterAll(async () => {
  await resetPlayers(db, `${marker}%`)
  await resetUsers(db, `${marker}%`)
  await client.end()
})

describe('life query layer (postgres)', () => {
  it('sums lifetime totals across every run of one Sim', async () => {
    await seedSim(db, USER_A, [PLAYER_A, SIM], {
      simName: 'Ada', householdId: 'hh-1', householdName: 'Byte House',
    })
    const run1 = await seedRun(PLAYER_A, SIM, 'model/a', 'a'.repeat(64))
    const run2 = await seedRun(PLAYER_A, SIM, 'model/b', 'b'.repeat(64))
    const d1 = await insertDecision({ runId: run1, outcome: 'act', actionId: 'cook', absTicks: 1000 })
    const d2 = await insertDecision({ runId: run2, outcome: 'act', actionId: 'sleep', absTicks: 2000 })
    await insertLlmCall({ runId: run1, decisionId: d1, totalTokens: 1000, costUsd: '0.10000000' })
    await insertLlmCall({ runId: run2, decisionId: d2, totalTokens: 2000, costUsd: '0.20000000' })
    // A call whose turn ended in a refusal keeps decision_id NULL — real spend the per-turn sum
    // cannot attribute, which the header prints as `unattributedCalls` rather than losing.
    await insertLlmCall({ runId: run1, decisionId: null, totalTokens: 500, costUsd: '0.05000000' })

    const header = await getLifeHeader(db, USER_A, SIM)
    expect(header).not.toBeNull()
    expect(header).toMatchObject({
      simName: 'Ada', householdId: 'hh-1', householdName: 'Byte House',
      turns: '2', acts: '2', runs: '2', distinctActions: '2',
      calls: '3', totalTokens: '3500', costUsd: '0.35000000', unattributedCalls: '1',
    })
    // Lossless even though Postgres produced int8 / numeric.
    expect(typeof header!.totalTokens).toBe('string')
    expect(typeof header!.costUsd).toBe('string')
    expect(typeof header!.minId).toBe('string')
  })

  it('resolves a Sim only for its owner, and returns nothing to another tenant', async () => {
    await seedSim(db, USER_A, [PLAYER_A, SIM], {
      simName: 'Ada', householdId: 'hh-1', householdName: 'Byte House',
    })

    const mine = await resolveSim(db, USER_A, SIM)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({
      playerId: PLAYER_A, simId: SIM, householdId: 'hh-1', householdName: 'Byte House',
    })

    // Tenancy is in the SQL: another account asking for the same sim_id gets nothing to render,
    // and the page never has to confirm the Sim exists for someone else.
    await expect(resolveSim(db, USER_B, SIM)).resolves.toEqual([])
  })

  it('never selects the heavy text columns in the row-list query', async () => {
    let captured: SQL | undefined
    const recording = {
      execute: (q: SQL) => { captured = q; return db.execute(q) },
    } as unknown as Db

    await listTurns(recording, USER_A, SIM, {
      from: '1', to: '9999', cursor: '500',
    })

    expect(captured).toBeDefined()
    const { sql: text } = new PgDialect().sqlToQuery(captured!)
    // The literal guard against the Langfuse >4MB RSC blow-up: the list query cannot detoast these.
    // sim_context earns its place by the same rule: reaching into it for even one scalar
    // (->'needs'->>'hunger') detoasts the whole datum once per fetched row.
    for (const forbidden of [
      'prompt_text', 'reasoning_text', 'response_text', 'character_sheet', 'body', 'sim_context',
    ]) {
      expect(text).not.toContain(forbidden)
    }
    // It DOES carry the allowed size/model signal — an EXISTS flag, not the columns themselves.
    expect(text).toContain('has_llm')
  })

  it('reports a backward abs_ticks jump as a branch boundary with its exact abandoned span', async () => {
    await seedSim(db, USER_A, [PLAYER_A, SIM])
    const run = await seedRun(PLAYER_A, SIM)
    // Forward to tick 300, then a save reload lands back on 150, then forward again.
    const ids: string[] = []
    for (const t of [100, 200, 300, 150, 250]) {
      ids.push(await insertDecision({ runId: run, outcome: 'noop', absTicks: t }))
    }

    const boundaries = await getSegmentBoundaries(db, USER_A, SIM)
    expect(boundaries).toHaveLength(1)
    const b = boundaries[0]!
    expect(b.id).toBe(ids[3])          // the '150' row: first on the replacement timeline
    expect(b.prevId).toBe(ids[2])      // immediately after the '300' row in id order
    expect(b.absTicks).toBe('150')
    expect(b.prevTicks).toBe('300')
    // Last surviving turn with abs_ticks <= 150 and id < boundary is the '100' row; the abandoned
    // span is therefore (ids[0], ids[3]) — the 200 and 300 turns.
    expect(b.lastSurvivingId).toBe(ids[0])
    expect(typeof b.absTicks).toBe('string')
  })

  it('reports the newest VALID soul as current, keeping superseded rows in place', async () => {
    await seedSim(db, USER_A, [PLAYER_A, SIM])
    // Three souls in id order; the newest was invalidated by a rewind, so it is NOT current.
    const s1 = await insertSoul({ absTicks: 1000, inputEndDecisionId: 10, valid: true })
    const s2 = await insertSoul({ absTicks: 2000, inputEndDecisionId: 20, valid: true })
    const s3 = await insertSoul({ absTicks: 3000, inputEndDecisionId: 30, valid: false })

    const memories = await getMemories(db, USER_A, SIM)
    // `valid` is a display filter, never a hard WHERE — the superseded row is still returned.
    expect(memories.rows).toHaveLength(3)
    expect(memories.currentSoulId).toBe(s2)
    expect(memories.rows.find((r) => r.id === s3)?.valid).toBe(false)
    expect(memories.rows.find((r) => r.id === s1)?.valid).toBe(true)
    // Each row is anchored into decision-id space by its job's input_end_decision_id.
    expect(memories.rows.map((r) => r.anchorId)).toEqual(['10', '20', '30'])
  })

  it('is the one read that returns the heavy columns, every attempt, and only for the owner', async () => {
    await seedSim(db, USER_A, [PLAYER_A, SIM])
    const run = await seedRun(PLAYER_A, SIM)
    const eventId = await insertEvent({
      runId: run, type: 'social',
      simContext: { needs: { hunger: 42 }, mood: 'Happy' },
      characterSheet: 'traits: bookish',
    })
    const decId = await insertDecision({
      runId: run, outcome: 'act', eventId: Number(eventId),
      actionId: 'chat', actionLabel: 'Chat', description: 'Say hi', absTicks: 500,
    })
    await insertLlmCall({
      runId: run, decisionId: decId, totalTokens: 15, costUsd: '0.00100000',
      servedModel: 'model/a', finishReason: 'stop',
      promptText: 'THE PROMPT', responseText: 'THE REPLY', reasoningText: 'THE THOUGHT',
    })

    const turn = await getTurn(db, USER_A, SIM, decId)
    expect(turn).not.toBeNull()
    expect(turn!.decision).toMatchObject({ id: decId, outcome: 'act', actionLabel: 'Chat', description: 'Say hi' })
    expect(turn!.event).not.toBeNull()
    expect(turn!.event!.type).toBe('social')
    expect(turn!.event!.characterSheet).toBe('traits: bookish')
    expect(turn!.event!.simContext).toMatchObject({ mood: 'Happy' })
    expect(turn!.llmCalls).toHaveLength(1)
    expect(turn!.llmCalls[0]).toMatchObject({
      promptText: 'THE PROMPT', responseText: 'THE REPLY', reasoningText: 'THE THOUGHT',
      servedModel: 'model/a', costUsd: '0.00100000',
    })
    expect(typeof turn!.llmCalls[0]!.costUsd).toBe('string')

    // Not owned → null, the same shape as "does not exist".
    await expect(getTurn(db, USER_B, SIM, decId)).resolves.toBeNull()
  })

  it('keyset-pages newest-first, flags a backing model call, and applies the STORY predicate', async () => {
    await seedSim(db, USER_A, [PLAYER_A, SIM])
    const run = await seedRun(PLAYER_A, SIM)
    const ids: string[] = []
    for (let i = 0; i < 5; i += 1) {
      ids.push(await insertDecision({
        runId: run, outcome: 'act', absTicks: 100 * (i + 1),
        // Even turns carry an action_label; odd turns are bare — the STORY predicate splits them.
        actionLabel: i % 2 === 0 ? `act ${i}` : null,
      }))
    }
    // A model call backs only the newest turn.
    await insertLlmCall({ runId: run, decisionId: ids[4]!, totalTokens: 1, costUsd: '0.001' })

    const p1 = await listTurns(db, USER_A, SIM, { limit: 2 })
    expect(p1.hasMore).toBe(true)
    expect(p1.rows.map((r) => r.id)).toEqual([ids[4], ids[3]])
    expect(p1.rows[0]!.hasLlm).toBe(true)
    expect(p1.rows[1]!.hasLlm).toBe(false)
    expect(typeof p1.rows[0]!.id).toBe('string')

    // The cursor is exclusive: the older page starts strictly past it, so pages never overlap.
    const p2 = await listTurns(db, USER_A, SIM, { limit: 2, cursor: ids[3]! })
    expect(p2.rows.map((r) => r.id)).toEqual([ids[2], ids[1]])
  })

  it('groups the day grid by segment so a sim-day that recurs across a rewind is not merged', async () => {
    await seedSim(db, USER_A, [PLAYER_A, SIM])
    const run = await seedRun(PLAYER_A, SIM)
    await insertDecision({ runId: run, outcome: 'act', absTicks: 1000 })          // seg 0, day 0
    await insertDecision({ runId: run, outcome: 'noop', absTicks: DAY_TICKS + 5 }) // seg 0, day 1
    await insertDecision({ runId: run, outcome: 'drive', absTicks: 500 })          // rewind → seg 1, day 0

    const grid = await getLifeGrid(db, USER_A, SIM)
    expect(grid.map((g) => [g.segment, g.dayOrd])).toEqual([['0', '0'], ['0', '1'], ['1', '0']])
    expect(grid[0]).toMatchObject({ turns: '1', acts: '1', modalOutcome: 'act' })
  })

  it('buckets the minimap by ordinal id, not by sim time', async () => {
    await seedSim(db, USER_A, [PLAYER_A, SIM])
    const run = await seedRun(PLAYER_A, SIM)
    const ids: string[] = []
    // Every turn shares one tick — a tick histogram would collapse them into a single bar; the
    // ordinal buckets still spread them out.
    for (let i = 0; i < 4; i += 1) {
      ids.push(await insertDecision({ runId: run, outcome: i < 2 ? 'act' : 'noop', absTicks: 100 }))
    }

    const buckets = await getLifeMinimap(db, USER_A, SIM, { minId: ids[0]!, maxId: ids[3]! }, 4)
    expect(buckets.length).toBeGreaterThan(1)
    for (const b of buckets) expect(typeof b.count).toBe('string')
    const total = buckets.reduce((n, b) => n + Number(b.count), 0)
    expect(total).toBe(4)
  })

  it('summarizes every owned Sim, across households, and nothing another account owns', async () => {
    await seedSim(db, USER_A, [PLAYER_A, SIM], {
      simName: 'Ada', householdId: 'hh-7', householdName: 'Byte House', status: 'enabled',
    })
    await seedSim(db, USER_A, [PLAYER_A, 'sim-2'], {
      simName: 'Bea', householdId: 'hh-7', householdName: 'Byte House', status: 'paused',
    })
    // A second household: the roster reads every one of them in a single query, so this Sim must
    // come back too — it is grouped in the page, not filtered in SQL.
    await seedSim(db, USER_A, [PLAYER_A, 'sim-3'], {
      simName: 'Cy', householdId: 'hh-other', householdName: 'Other House',
    })
    const run = await seedRun(PLAYER_A, SIM)
    await insertLlmCall({ runId: run, decisionId: null, totalTokens: 10, costUsd: '0.42000000' })

    const summaries = await listSimSummaries(db, USER_A)
    expect(summaries.map((s) => s.simId).sort()).toEqual([SIM, 'sim-2', 'sim-3'])
    const ada = summaries.find((s) => s.simId === SIM)!
    expect(ada.lifetimeCostUsd).toBe('0.42000000')
    // Never null: `last_seen` is set when the roster row is created, so every Sim has an activity
    // stamp even before it has done anything.
    expect(Number.isNaN(Date.parse(ada.lastActivityIso))).toBe(false)
    // No calls → null spend, not an invented zero.
    expect(summaries.find((s) => s.simId === 'sim-2')!.lifetimeCostUsd).toBeNull()

    // Tenancy is in the SQL: another account sees none of them.
    await expect(listSimSummaries(db, USER_B)).resolves.toEqual([])
  })
})

/* ─── fixtures ─────────────────────────────────────────────────────────────── */

async function seedRun(
  playerId: string,
  simId: string,
  model = 'model/a',
  digest = 'a'.repeat(64),
): Promise<string> {
  const rows = (await db.execute(sql`
    INSERT INTO run (player_id, sim_id, provider, model, config_digest)
    VALUES (${playerId}, ${simId}, 'openrouter', ${model}, ${digest})
    RETURNING run_id::text AS run_id`)) as unknown as { run_id: string }[]
  return rows[0]!.run_id
}

async function insertEvent(opts: {
  runId: string
  type?: string
  absTicks?: number | null
  simContext?: unknown
  characterSheet?: string | null
}): Promise<string> {
  const rows = (await db.execute(sql`
    INSERT INTO game_event (run_id, player_id, sim_id, type, urgent, abs_ticks,
                            sim_context, character_sheet)
    VALUES (${opts.runId}::uuid, ${PLAYER_A}, ${SIM}, ${opts.type ?? 'heartbeat'}, false,
            ${opts.absTicks ?? null}::bigint,
            ${JSON.stringify(opts.simContext ?? {})}::jsonb, ${opts.characterSheet ?? null})
    RETURNING id::text AS id`)) as unknown as { id: string }[]
  return rows[0]!.id
}

async function insertDecision(opts: {
  runId: string
  outcome?: string
  absTicks?: number | null
  eventId?: number | null
  actionId?: string | null
  actionLabel?: string | null
  description?: string | null
}): Promise<string> {
  const rows = (await db.execute(sql`
    INSERT INTO decision (player_id, sim_id, run_id, event_id, outcome, abs_ticks,
                          action_id, action_label, description)
    VALUES (${PLAYER_A}, ${SIM}, ${opts.runId}::uuid, ${opts.eventId ?? null}::bigint,
            ${opts.outcome ?? 'noop'}, ${opts.absTicks ?? null}::bigint,
            ${opts.actionId ?? null}, ${opts.actionLabel ?? null}, ${opts.description ?? null})
    RETURNING id::text AS id`)) as unknown as { id: string }[]
  return rows[0]!.id
}

async function insertLlmCall(opts: {
  runId: string
  decisionId?: string | null
  jobId?: string | null
  totalTokens?: number
  costUsd?: string | null
  servedModel?: string | null
  finishReason?: string | null
  promptText?: string | null
  responseText?: string | null
  reasoningText?: string | null
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO llm_call (player_id, sim_id, run_id, decision_id, job_id, provider,
                          requested_model, served_model, finish_reason, outcome,
                          total_tokens, cost_usd, prompt_text, response_text, reasoning_text,
                          completed_at)
    VALUES (${PLAYER_A}, ${SIM}, ${opts.runId}::uuid, ${opts.decisionId ?? null}::bigint,
            ${opts.jobId ?? null}::uuid, 'openrouter', 'model/a', ${opts.servedModel ?? null},
            ${opts.finishReason ?? null}, 'ok', ${opts.totalTokens ?? 0},
            ${opts.costUsd ?? null}::numeric, ${opts.promptText ?? null},
            ${opts.responseText ?? null}, ${opts.reasoningText ?? null}, now())`)
}

/** A completed soul reflection and the soul memory it wrote, anchored at `inputEndDecisionId`. */
async function insertSoul(opts: {
  absTicks: number
  inputEndDecisionId: number
  valid?: boolean
  body?: string
}): Promise<string> {
  const jobRows = (await db.execute(sql`
    INSERT INTO reflection_job (player_id, sim_id, lane, phase, window_start_ticks, window_end_ticks,
                                input_start_ticks, input_start_decision_id, input_end_decision_id)
    VALUES (${PLAYER_A}, ${SIM}, 'soul', 'completed', 0, ${opts.absTicks}, 0, 0,
            ${opts.inputEndDecisionId})
    RETURNING job_id::text AS job_id`)) as unknown as { job_id: string }[]
  const rows = (await db.execute(sql`
    INSERT INTO memory (player_id, sim_id, written_by_job_id, kind, stage, body, abs_ticks, valid)
    VALUES (${PLAYER_A}, ${SIM}, ${jobRows[0]!.job_id}::uuid, 'soul', 'youngadult',
            ${opts.body ?? 'I am me.'}, ${opts.absTicks}, ${opts.valid ?? true})
    RETURNING id::text AS id`)) as unknown as { id: string }[]
  return rows[0]!.id
}

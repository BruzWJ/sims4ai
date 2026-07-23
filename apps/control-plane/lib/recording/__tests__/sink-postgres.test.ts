import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'

import type { Db } from '../../../../../packages/db/index'
import { testDbUrl } from '../../__tests__/test-db'
import type { CallMeta } from '../../llm'
import {
  eventRecord,
  jsonBlobOf,
  llmCallRecord,
  promptLayerBlobsOf,
  stableStringify,
  toolCallRecord,
  uuidv7,
  type EventRecordInit,
  type LlmCallRecordInit,
  type ResearchRecord,
  type RunIdentity,
  type TextBlob,
  type ToolCallRecordInit,
} from '../models'
import { configDigest } from '../run'
import { PostgresSink } from '../sink'
import { DecisionTrace, type TraceBody } from '../trace'
import type { SimContext } from '../../wire'
import {
  READY_ACTION_HEALTH,
  SELL_APPLE,
  SIM_CONTEXT,
  availableActions,
} from '../../__tests__/game-event.fixture'
import { MemoryRecorder } from '../../__tests__/recorder.fixture'

const url = testDbUrl()
const identity = (
  value: Omit<RunIdentity, 'configDigest'>,
): RunIdentity => ({ ...value, configDigest: configDigest(value) })

describe('PostgresSink run attribution', () => {
  const client = postgres(url, { max: 2 })
  const db = drizzle(client) as Db
  const playerId = `recording-${process.pid}-${Date.now()}`
  const simId = 'same-sim'
  const sink = new PostgresSink(db, { sessionMeta: { codeVersion: 'process-version' } })
  const baseFactTime = Math.floor(Date.now() / 1000) - 60
  const ownedBlobDigests = new Set<string>()
  const eventFact = (over: Partial<EventRecordInit> = {}) => eventRecord({
    playerId,
    simId,
    sessionId: null,
    clock: { simDay: null, simHour: null, absTicks: null },
    runIdentity: undefined,
    eventId: 'event',
    type: 'heartbeat',
    dedupeKey: null,
    onLot: true,
    gameSpeed: 1,
    urgent: false,
    payload: {},
    actions: null,
    actionsHealth: structuredClone(READY_ACTION_HEALTH),
    ...over,
  })
  const toolFact = (over: Partial<ToolCallRecordInit> = {}) => toolCallRecord({
    playerId,
    simId,
    sessionId: null,
    clock: { simDay: null, simHour: null, absTicks: null },
    runIdentity: undefined,
    dispatchId: uuidv7(),
    phase: 'dispatch',
    revision: 0,
    decisionUid: null,
    requestId: 'request',
    name: 'act',
    args: {},
    status: 'dispatched',
    result: null,
    error: null,
    latencyMs: 0,
    ...over,
  })
  const llmFact = (over: Partial<LlmCallRecordInit> = {}) => llmCallRecord({
    playerId,
    simId,
    sessionId: null,
    clock: { simDay: null, simHour: null, absTicks: null },
    runIdentity: undefined,
    decisionUid: null,
    provider: 'openrouter',
    model: 'model',
    generationId: null,
    finishReason: null,
    attempt: 1,
    latencyMs: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    cachedPromptTokens: 0,
    costUsd: null,
    outcome: 'ok',
    error: null,
    promptLayers: null,
    promptLayerBodies: [],
    messages: null,
    rawResponse: null,
    responseText: null,
    reasoningText: null,
    rawUsage: null,
    ...over,
  })
  const traceBody = (
    eventId: string,
    traceSimId: string,
    context: Record<string, unknown> = {},
  ): TraceBody => ({
    event_id: eventId,
    type: 'queue_idle',
    scope: { player_id: playerId, sim_id: traceSimId },
    urgent: false,
    payload: {},
    sim_context: {
      ...structuredClone(SIM_CONTEXT),
      sim_name: 'Location Sim',
      sim_id: traceSimId,
      age: 'YOUNGADULT',
      mood: { name: 'Neutral', intensity: 0 },
      needs: {},
      ...context,
      world: {
        ...SIM_CONTEXT.world,
        day: 2, sim_time: '09:00', abs_ticks: 100,
        ...(context['world'] as Record<string, unknown> | undefined),
      },
    },
    available_actions: availableActions([]),
  })

  afterAll(async () => {
    await sink.close()
    const sims = sql`SELECT sim_uid FROM research.sim WHERE player_id = ${playerId}`
    await db.execute(sql`DELETE FROM research.game_event WHERE sim_uid IN (${sims})`)
    await db.execute(sql`DELETE FROM research.decision WHERE sim_uid IN (${sims})`)
    await db.execute(sql`DELETE FROM research.llm_call WHERE sim_uid IN (${sims})`)
    await db.execute(sql`DELETE FROM research.tool_call WHERE sim_uid IN (${sims})`)
    await db.execute(sql`DELETE FROM research.observation WHERE sim_uid IN (${sims})`)
    await db.execute(sql`DELETE FROM research.runtime_health WHERE sim_uid IN (${sims})`)
    await db.execute(sql`DELETE FROM research.run WHERE sim_uid IN (${sims})`)
    await db.execute(sql`DELETE FROM research.sim WHERE player_id = ${playerId}`)
    if (ownedBlobDigests.size > 0) {
      const digests = [...ownedBlobDigests].map((digest) => sql`${digest}`)
      await db.execute(sql`
        DELETE FROM research.text_blob WHERE digest IN (${sql.join(digests, sql`, `)})`)
    }
    if (sink.sessionId !== null) {
      await db.execute(sql`DELETE FROM research.session WHERE session_id = ${sink.sessionId}::uuid`)
    }
    await client.end()
  })

  it('keeps two model/config identities distinct within one batch for one Sim', async () => {
    await sink.connect()
    await sink.write([
      eventFact({
        playerId,
        simId,
        eventId: 'event-a',
        type: 'heartbeat',
        urgent: true,
        runIdentity: identity({
          provider: 'provider-a', model: 'model-a', params: { menuLimit: 8 }, codeVersion: 'code-a',
        }),
      }),
      eventFact({
        playerId,
        simId,
        eventId: 'event-b',
        type: 'queue_idle',
        runIdentity: identity({
          provider: 'provider-b', model: 'model-b', params: { menuLimit: 16 }, codeVersion: 'code-b',
        }),
      }),
    ])

    const rows = await db.execute(sql`
      SELECT e.event_id, e.urgent, r.provider, r.model, r.params, r.code_version
      FROM research.game_event e
      JOIN research.run r ON r.run_id = e.run_id
      JOIN research.sim s ON s.sim_uid = e.sim_uid
      WHERE s.player_id = ${playerId}
      ORDER BY e.event_id`) as unknown as {
        event_id: string
        urgent: boolean
        provider: string
        model: string
        params: Record<string, unknown>
        code_version: string
      }[]

    expect(rows).toEqual([
      {
        event_id: 'event-a', urgent: true, provider: 'provider-a', model: 'model-a',
        params: { menuLimit: 8 }, code_version: 'code-a',
      },
      {
        event_id: 'event-b', urgent: false, provider: 'provider-b', model: 'model-b',
        params: { menuLimit: 16 }, code_version: 'code-b',
      },
    ])
  })

  it('concurrent writers resolve one open run for the same identity', async () => {
    const concurrentSimId = 'concurrent-run'
    const runIdentity = identity({
      provider: 'provider-concurrent',
      model: 'model-concurrent',
      params: { temperature: 0.2 },
      codeVersion: 'code-concurrent',
    })
    const secondSink = new PostgresSink(db)
    await Promise.all([
      sink.write([eventFact({
        playerId,
        simId: concurrentSimId,
        eventId: 'concurrent-a',
        type: 'heartbeat',
        runIdentity,
      })]),
      secondSink.write([eventFact({
        playerId,
        simId: concurrentSimId,
        eventId: 'concurrent-b',
        type: 'queue_idle',
        runIdentity,
      })]),
    ])

    const [row] = await db.execute(sql`
      SELECT count(DISTINCT e.run_id)::int AS run_count, count(*)::int AS event_count
      FROM research.game_event e
      JOIN research.sim s ON s.sim_uid = e.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${concurrentSimId}`) as unknown as {
      run_count: number
      event_count: number
    }[]
    expect(row).toEqual({ run_count: 1, event_count: 2 })
  })

  it('extracts location.current from the actual mod wire and preserves the full map blob', async () => {
    await sink.connect()
    const locationSimId = 'location-wire'
    const runMeta = identity({
      provider: 'provider-location', model: 'model-location', params: {}, codeVersion: 'code-location',
    })
    const recorder = new MemoryRecorder()
    const capture = (eventId: string, location: SimContext['location']) => {
      const trace = new DecisionTrace(recorder, traceBody(eventId, locationSimId, {
        location,
        world: {
          day: null, sim_time: null, abs_ticks: null, game_speed: 1,
          build_mode: false, household_funds: 42,
        },
      }))
      trace.setRunIdentity(runMeta)
      trace.begin()
      trace.decision('noop')
    }
    capture('location-present', {
      current: 'area 8',
      map: [{ name: 'area 8', notable: [] }],
    })
    capture('location-null', { current: null, map: [] })
    for (const record of recorder.records) {
      if (record.kind === 'observation' && record.context !== null) {
        ownedBlobDigests.add(record.context.digest)
      }
    }
    await sink.write(recorder.records)
    const observed = recorder.records.find((record) => record.kind === 'observation')!
    const named = (simName: string | null, ts: Date): ResearchRecord => ({
      ...observed, obsUid: uuidv7(), eventUid: null, simName, ts,
    })
    const oldNameAt = new Date('2099-01-01T00:00:00.000Z')
    const currentNameAt = new Date('2099-01-02T00:00:00.000Z')
    await sink.write([
      named('Older name', oldNameAt),
      named('First current name', currentNameAt),
    ])
    await sink.write([
      named('Current name', new Date('2099-01-03')),
      named('Equal-time ignored', new Date('2099-01-03')),
      named('Delayed old name', oldNameAt),
      named(null, new Date('2099-01-04')),
    ])

    const rows = await db.execute(sql`
      SELECT e.event_id, o.location, context.body AS context, s.sim_name,
        (SELECT array_agg(raw.sim_name ORDER BY raw.ts) FROM research.observation AS raw
          WHERE raw.sim_uid = s.sim_uid) AS raw_names
      FROM research.observation o
      JOIN research.game_event e ON e.event_uid = o.event_uid
      JOIN research.sim s ON s.sim_uid = o.sim_uid
      JOIN research.text_blob context ON context.digest = o.context
      WHERE s.player_id = ${playerId} AND s.sim_id = ${locationSimId}
      ORDER BY e.event_id DESC`) as unknown as {
      event_id: string
      location: string | null
      context: string
      sim_name: string
      raw_names: (string | null)[]
    }[]

    expect(rows.map((row) => ({ event: row.event_id, location: row.location }))).toEqual([
      { event: 'location-present', location: 'area 8' },
      { event: 'location-null', location: null },
    ])
    expect(JSON.parse(rows[0]!.context)).toMatchObject({
      location: { current: 'area 8', map: [{ name: 'area 8', notable: [] }] },
    })
    expect(rows[0]).toMatchObject({ sim_name: 'Current name' })
    expect(rows[0]!.raw_names).toHaveLength(8)
    expect(rows[0]!.raw_names).toEqual(expect.arrayContaining([
      'Older name', 'Equal-time ignored', 'Delayed old name',
    ]))
  })

  it('persists one complete Sim clock on every research fact kind', async () => {
    await sink.connect()
    const clockSimId = 'complete-clock'
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, {
      ...traceBody('complete-clock-event', clockSimId, {
        world: { day: 6, sim_time: '23:00', abs_ticks: 987_654, game_speed: 1 },
      }),
      available_actions: availableActions([], [SELL_APPLE]),
    })
    trace.setRunIdentity(identity({
      provider: 'provider-clock', model: 'model-clock', params: {}, codeVersion: 'code-clock',
    }))
    trace.begin()
    trace.runtimeHealth({ zone_generation: 1, healthy: true })
    const meta: CallMeta = {
      provider: 'openrouter',
      model: 'model-clock',
      generationId: 'generation-clock',
      finishReason: 'stop',
      latencyMs: 1,
      attempt: 1,
      usage: {
        promptTokens: 1,
        completionTokens: 1,
        totalTokens: 2,
        reasoningTokens: 0,
        cachedPromptTokens: 0,
      },
      costUsd: '0.01',
      reasoningText: null,
      rawUsage: null,
    }
    trace.llmCall(meta)
    trace.toolCall('act', { action_id: SELL_APPLE.id }, { dispatchId: uuidv7() })
    trace.decision('act', {
      actionId: SELL_APPLE.id, actionLabel: 'Sell Apple for §5', reason: 'I sell the apple.',
    })
    await sink.write(recorder.records)

    const rows = await db.execute(sql`
      SELECT 'event' AS kind, e.ts IS NOT NULL AS has_ts,
             e.sim_day, e.sim_hour, e.abs_ticks::text AS abs_ticks
      FROM research.game_event e
      JOIN research.sim s ON s.sim_uid = e.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${clockSimId}
      UNION ALL
      SELECT 'runtime_health', h.ts IS NOT NULL, h.sim_day, h.sim_hour, h.abs_ticks::text
      FROM research.runtime_health h
      JOIN research.sim s ON s.sim_uid = h.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${clockSimId}
      UNION ALL
      SELECT 'decision', d.ts IS NOT NULL, d.sim_day, d.sim_hour, d.abs_ticks::text
      FROM research.decision d
      JOIN research.sim s ON s.sim_uid = d.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${clockSimId}
      UNION ALL
      SELECT 'llm_call', l.ts IS NOT NULL, l.sim_day, l.sim_hour, l.abs_ticks::text
      FROM research.llm_call l
      JOIN research.sim s ON s.sim_uid = l.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${clockSimId}
      UNION ALL
      SELECT 'tool_call', t.ts IS NOT NULL, t.sim_day, t.sim_hour, t.abs_ticks::text
      FROM research.tool_call t
      JOIN research.sim s ON s.sim_uid = t.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${clockSimId}
      UNION ALL
      SELECT 'observation', o.ts IS NOT NULL, o.sim_day, o.sim_hour, o.abs_ticks::text
      FROM research.observation o
      JOIN research.sim s ON s.sim_uid = o.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${clockSimId}
      ORDER BY kind`) as unknown as {
        kind: string
        has_ts: boolean
        sim_day: number
        sim_hour: number
        abs_ticks: string
      }[]

    expect(rows.map(({ kind }) => kind)).toEqual([
      'decision', 'event', 'llm_call', 'observation', 'runtime_health', 'tool_call',
    ])
    expect(rows.every(({ has_ts }) => has_ts)).toBe(true)
    expect(rows.map(({ sim_day, sim_hour, abs_ticks }) => ({
      sim_day, sim_hour, abs_ticks,
    }))).toEqual(Array.from({ length: 6 }, () => ({
      sim_day: 6, sim_hour: 23, abs_ticks: '987654',
    })))

    const ownerRows = await db.execute(sql`
      SELECT d.action_id, d.action_label, d.reason, actions.body AS actions,
             e.actions_health
      FROM research.decision d
      JOIN research.sim s ON s.sim_uid = d.sim_uid
      JOIN research.game_event e ON e.event_uid = d.event_uid
      LEFT JOIN research.text_blob actions ON actions.digest = e.actions
      WHERE s.player_id = ${playerId} AND s.sim_id = ${clockSimId}`)
    expect(ownerRows).toEqual([{
      action_id: SELL_APPLE.id, action_label: 'Sell Apple for §5',
      reason: 'I sell the apple.',
      actions: expect.stringContaining('Sell Apple for §5'),
      actions_health: READY_ACTION_HEALTH,
    }])

    const constraints = await db.execute(sql`
      SELECT c.conname, pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = 'research' AND c.conname IN (
        'game_event_clock_check',
        'runtime_health_clock_check',
        'decision_clock_check',
        'llm_call_clock_check',
        'tool_call_clock_check',
        'observation_clock_check'
      )
      ORDER BY c.conname`) as unknown as { conname: string; definition: string }[]
    expect(constraints.map(({ conname }) => conname)).toEqual([
      'decision_clock_check',
      'game_event_clock_check',
      'llm_call_clock_check',
      'observation_clock_check',
      'runtime_health_clock_check',
      'tool_call_clock_check',
    ])
    for (const { definition } of constraints) {
      expect(definition).toMatch(/sim_day.*0.*6/i)
      expect(definition).toMatch(/sim_hour.*0.*23/i)
      expect(definition).toMatch(/abs_ticks.*0/i)
    }
    const indexes = await db.execute(sql`
      SELECT pg_get_indexdef('research.tool_call_run_idx'::regclass) AS definition`)
    expect(indexes).toEqual([{ definition: expect.stringMatching(/\(run_id, ts DESC(?: NULLS LAST)?\)$/) }])
  })

  it('appends runtime-health evidence and makes an unhealthy run monotonically invalid', async () => {
    await sink.connect()
    const healthSimId = 'runtime-health'
    const runMeta = identity({
      provider: 'provider-health', model: 'model-health', params: {}, codeVersion: 'code-health',
    })
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, {
      ...traceBody('health-event', healthSimId, {
        world: { day: null, sim_time: null, abs_ticks: 500, game_speed: 1 },
      }),
      type: 'heartbeat',
    })
    trace.setRunIdentity(runMeta)
    trace.begin()
    trace.runtimeHealth({
      zone_generation: 7,
      active: true,
      healthy: false,
      components: {
        world_hook: { installed: true, healthy: true },
        state_bus: { installed: false, healthy: false, registered_members: [] },
        heartbeat: { installed: true, healthy: true },
      },
      errors: [{ stage: 'state_bus_install', message: 'registration failed' }],
    })
    // A duplicate method call cannot append a second fact for the same received event.
    trace.runtimeHealth({ zone_generation: 7, healthy: true })
    await sink.write(recorder.records)

    const rows = await db.execute(sql`
      SELECT h.event_id, h.zone_generation, h.healthy, h.snapshot,
             r.valid, r.invalid_reason
      FROM research.runtime_health h
      JOIN research.run r ON r.run_id = h.run_id
      JOIN research.sim s ON s.sim_uid = h.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${healthSimId}`) as unknown as {
        event_id: string
        zone_generation: number
        healthy: boolean
        snapshot: Record<string, unknown>
        valid: boolean
        invalid_reason: string
      }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      event_id: 'health-event',
      zone_generation: 7,
      healthy: false,
      valid: false,
      invalid_reason: 'required_mod_runtime_unhealthy',
    })

    await sink.write([eventFact({
      playerId,
      simId: healthSimId,
      eventId: 'healthy-later',
      type: 'heartbeat',
      runIdentity: runMeta,
    })])
    const [run] = await db.execute(sql`
      SELECT r.valid, r.invalid_reason FROM research.run r
      JOIN research.sim s ON s.sim_uid = r.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${healthSimId}`) as unknown as {
        valid: boolean
        invalid_reason: string
      }[]
    expect(run).toEqual({ valid: false, invalid_reason: 'required_mod_runtime_unhealthy' })
  })

  it('deduplicates tool phases by dispatch identity while retaining correction revisions', async () => {
    await sink.connect()
    const toolSimId = 'logical-tools'
    const logicalA = uuidv7()
    const logicalB = uuidv7()
    const runMeta = identity({
      provider: 'provider-tools', model: 'model-tools', params: {}, codeVersion: 'code-tools',
    })
    const fact = (options: {
      dispatchId: string
      phase: 'dispatch' | 'result'
      revision?: number
      status: string
    }) => toolFact({
      playerId,
      simId: toolSimId,
      runIdentity: runMeta,
      dispatchId: options.dispatchId,
      phase: options.phase,
      revision: options.revision ?? 0,
      name: 'act',
      status: options.status,
    })
    await sink.write([
      fact({ dispatchId: logicalA, phase: 'dispatch', status: 'dispatched' }),
      fact({ dispatchId: logicalA, phase: 'result', status: 'acted' }),
      fact({ dispatchId: logicalA, phase: 'result', status: 'acted' }),
      fact({ dispatchId: logicalA, phase: 'result', revision: 1, status: 'failed' }),
      fact({ dispatchId: logicalB, phase: 'dispatch', status: 'dispatched' }),
      fact({ dispatchId: logicalB, phase: 'result', status: 'gone' }),
    ])

    const rows = await db.execute(sql`
      SELECT dispatch_id, phase, revision, status
      FROM research.tool_call t
      JOIN research.sim s ON s.sim_uid = t.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${toolSimId}
      ORDER BY dispatch_id, phase, revision`) as unknown as {
        dispatch_id: string
        phase: string
        revision: number
        status: string
      }[]
    expect(rows).toHaveLength(5)
    expect(new Set(rows.map((row) => row.dispatch_id))).toEqual(new Set([logicalA, logicalB]))
    expect(rows.filter((row) => row.dispatch_id === logicalA && row.phase === 'result'))
      .toEqual([
        { dispatch_id: logicalA, phase: 'result', revision: 0, status: 'acted' },
        { dispatch_id: logicalA, phase: 'result', revision: 1, status: 'failed' },
      ])
  })

  it('maps delayed A facts back to A while keeping B as a distinct identity', async () => {
    await sink.connect()
    const temporalSimId = 'temporal-sim'
    const aMeta = identity({
      provider: 'provider-a', model: 'model-a', params: { temperature: 0 }, codeVersion: 'code-a',
    })
    const bMeta = identity({
      provider: 'provider-b', model: 'model-b', params: { temperature: 1 }, codeVersion: 'code-b',
    })
    const fact = (
      eventId: string,
      startedAt: number,
      runIdentity: RunIdentity,
    ) => eventFact({
      playerId,
      simId: temporalSimId,
      ts: new Date(startedAt * 1000),
      eventId,
      type: 'queue_idle',
      runIdentity,
    })

    await sink.write([
      fact('event-a-delayed', baseFactTime + 20, aMeta),
      fact('event-a-original', baseFactTime, aMeta),
      fact('event-b', baseFactTime + 10, bMeta),
    ])

    const rows = await db.execute(sql`
      SELECT r.run_id, r.model, r.status,
             extract(epoch FROM r.started_at)::bigint AS started_at
      FROM research.run r
      JOIN research.sim s ON s.sim_uid = r.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${temporalSimId}
      ORDER BY r.model`) as unknown as {
      run_id: string
      model: string
      status: string
      started_at: string
    }[]

    expect(rows.map((row) => ({
      model: row.model,
      status: row.status,
      started: Number(row.started_at),
    }))).toEqual([
      { model: 'model-a', status: 'running', started: baseFactTime },
      { model: 'model-b', status: 'running', started: baseFactTime + 10 },
    ])

    const eventRuns = await db.execute(sql`
      SELECT e.event_id, e.run_id
      FROM research.game_event e
      JOIN research.sim s ON s.sim_uid = e.sim_uid
      WHERE s.player_id = ${playerId} AND s.sim_id = ${temporalSimId}
      ORDER BY e.event_id`) as unknown as { event_id: string; run_id: string }[]
    expect(eventRuns[0]?.run_id).toBe(eventRuns[1]?.run_id)
    expect(eventRuns[2]?.run_id).not.toBe(eventRuns[0]?.run_id)
  })

  it('keeps a delayed tool result on its dispatch-time identity after config B appears', async () => {
    const delayedSimId = 'delayed-result'
    const aIdentity = identity({
      provider: 'provider-a', model: 'model-a', params: { temperature: 0 }, codeVersion: 'code-a',
    })
    const bIdentity = identity({
      provider: 'provider-b', model: 'model-b', params: { temperature: 1 }, codeVersion: 'code-b',
    })
    await sink.write([eventFact({
      playerId,
      simId: delayedSimId,
      eventId: 'dispatch-a',
      type: 'queue_idle',
      runIdentity: aIdentity,
    })])
    await sink.write([eventFact({
      playerId,
      simId: delayedSimId,
      eventId: 'config-b-event',
      type: 'heartbeat',
      runIdentity: bIdentity,
    })])
    await sink.write([toolFact({
      playerId,
      simId: delayedSimId,
      requestId: 'dispatch-a',
      dispatchId: '00000000-0000-4000-8000-000000000031',
      phase: 'result',
      status: 'acted',
      runIdentity: aIdentity,
    })])

    const rows = await db.execute(sql`
      SELECT source, run_id FROM (
        SELECT event_id AS source, run_id
        FROM research.game_event e
        JOIN research.sim s USING (sim_uid)
        WHERE s.player_id = ${playerId} AND s.sim_id = ${delayedSimId}
        UNION ALL
        SELECT 'tool-result' AS source, run_id
        FROM research.tool_call t
        JOIN research.sim s USING (sim_uid)
        WHERE s.player_id = ${playerId} AND s.sim_id = ${delayedSimId}
      ) facts ORDER BY source`) as unknown as { source: string; run_id: string }[]
    const bySource = new Map(rows.map((row) => [row.source, row.run_id]))
    expect(bySource.get('tool-result')).toBe(bySource.get('dispatch-a'))
    expect(bySource.get('config-b-event')).not.toBe(bySource.get('dispatch-a'))
  })

  it('persists deduplicated layer bodies and ordered manifests for exact reconstruction', async () => {
    await sink.connect()
    const promptSimId = 'prompt-sim'
    const stable = [
      { name: 'SELF', text: `Self prefix for ${playerId}.\r\n\r\n` },
      { name: 'CHARACTER SHEET', text: 'Exact traits: café-loving, kind.  \n\n' },
    ]
    const firstLayers = [
      ...stable,
      { name: 'RIGHT NOW', text: 'Hungry; standing in the kitchen.\n\n' },
    ]
    const secondLayers = [
      ...stable,
      { name: 'RIGHT NOW', text: 'Rested; sitting by the window.\n\n' },
    ]
    const firstBundle = promptLayerBlobsOf(firstLayers)
    const secondBundle = promptLayerBlobsOf(secondLayers)
    const firstMessages = [{ role: 'user' as const, content: 'Someone waved.  ' }]
    const secondMessages = [{ role: 'user' as const, content: 'It started raining.\n' }]
    const firstMessageBlob = jsonBlobOf(firstMessages, 'messages')
    const secondMessageBlob = jsonBlobOf(secondMessages, 'messages')
    const allBlobs: (TextBlob | null)[] = [
      firstBundle.manifest,
      ...firstBundle.bodies,
      firstMessageBlob,
      secondBundle.manifest,
      ...secondBundle.bodies,
      secondMessageBlob,
    ]
    for (const blob of allBlobs) {
      if (blob !== null) ownedBlobDigests.add(blob.digest)
    }
    const runMeta = identity({
      provider: 'provider-prompt',
      model: 'model-prompt',
      params: { temperature: 0 },
      codeVersion: 'prompt-code',
    })
    await sink.write([
      llmFact({
        playerId,
        simId: promptSimId,
        runIdentity: runMeta,
        generationId: 'prompt-a',
        provider: 'provider-prompt',
        model: 'model-prompt',
        costUsd: '0.30',
        promptLayers: firstBundle.manifest,
        promptLayerBodies: firstBundle.bodies,
        messages: firstMessageBlob,
      }),
    ])
    // A separate writer batch exercises the committed seen-blob cache as well as the PK dedupe.
    await sink.write([
      llmFact({
        playerId,
        simId: promptSimId,
        runIdentity: runMeta,
        generationId: 'prompt-b',
        provider: 'provider-prompt',
        model: 'model-prompt',
        costUsd: '0.20',
        promptLayers: secondBundle.manifest,
        promptLayerBodies: secondBundle.bodies,
        messages: secondMessageBlob,
      }),
    ])
    const calls = await db.execute(sql`
      SELECT l.generation_id, manifest.body AS manifest, messages.body AS messages
      FROM research.llm_call l
      JOIN research.sim s ON s.sim_uid = l.sim_uid
      JOIN research.text_blob manifest ON manifest.digest = l.prompt_layers
      JOIN research.text_blob messages ON messages.digest = l.messages
      WHERE s.player_id = ${playerId} AND s.sim_id = ${promptSimId}
      ORDER BY l.generation_id`) as unknown as {
      generation_id: string
      manifest: string
      messages: string
    }[]
    expect(calls).toHaveLength(2)

    const layerDigests = [...new Set(
      [...firstBundle.bodies, ...secondBundle.bodies].map((blob) => blob.digest),
    )]
    const persistedBodies = await db.execute(sql`
      SELECT digest, body FROM research.text_blob
      WHERE digest IN (${sql.join(layerDigests.map((digest) => sql`${digest}`), sql`, `)})`) as unknown as {
      digest: string
      body: string
    }[]
    // Six layer references contain two stable bodies and two distinct volatile bodies.
    expect(persistedBodies).toHaveLength(4)
    const bodyByDigest = new Map(persistedBodies.map((blob) => [blob.digest, blob.body]))
    const reconstruct = (manifestBody: string): { name: string; text: string | undefined }[] => {
      const manifest = JSON.parse(manifestBody) as { name: string; digest: string }[]
      return manifest.map((entry) => ({ name: entry.name, text: bodyByDigest.get(entry.digest) }))
    }

    expect(reconstruct(calls[0]?.manifest ?? '[]')).toEqual(firstLayers)
    expect(reconstruct(calls[1]?.manifest ?? '[]')).toEqual(secondLayers)
    expect(calls[0]?.messages).toBe(stableStringify(firstMessages))
    expect(calls[1]?.messages).toBe(stableStringify(secondMessages))
  })

  it('the Arena role can read research and cannot read operational or auth data', async () => {
    const roleClient = postgres(url, { max: 1 })
    try {
      await roleClient.unsafe('SET ROLE sims4ai_arena')
      await expect(roleClient.unsafe('SELECT 1 FROM research.sim LIMIT 1')).resolves.toBeDefined()
      await expect(roleClient.unsafe('SELECT 1 FROM sim.user_setting LIMIT 1')).rejects.toMatchObject({
        code: '42501',
      })
      await expect(roleClient.unsafe('SELECT 1 FROM auth.account LIMIT 1')).rejects.toMatchObject({
        code: '42501',
      })
    } finally {
      await roleClient.unsafe('RESET ROLE').catch(() => undefined)
      await roleClient.end()
    }
  })
})

/**
 * Invariant tests for the recording layer.
 *
 * Each block below corresponds to an entry in docs/PORTING.md and asserts the PROPERTY, not the
 * shape — these are the defects two adversarial review passes found in the Python original, and
 * every one of them is something a competent rewrite reintroduces naturally.
 *
 * No database: the sink is faked in memory. Imports are relative and never reach `./sink`, so
 * nothing here pulls in a Postgres connection at import time.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  costString,
  eventRecord,
  jsonSafe,
  llmCallRecord,
  llmCallRecordFromMeta,
  stableStringify,
  usageOf,
  uuidv7,
  type ResearchRecord,
} from '../models'
import { DecisionTrace, recordToolResult, resultStatus, TraceIndex } from '../trace'
import { QueueRecorder, type Recorder } from '../writer'

/* ─── fakes ────────────────────────────────────────────────────────────────── */

/** In-memory stand-in for `PostgresSink`. `poison` marks records it refuses, like a bad value. */
class FakeSink {
  written: ResearchRecord[] = []
  batches: number = 0
  failBatchesOfSize: number | null = null
  poison: (r: ResearchRecord) => boolean = () => false
  connected = false
  closed = false

  async connect(): Promise<void> {
    this.connected = true
  }

  async write(records: readonly ResearchRecord[]): Promise<void> {
    this.batches += 1
    if (this.failBatchesOfSize !== null && records.length >= this.failBatchesOfSize) {
      throw new Error('batch too large for this fake')
    }
    for (const r of records) {
      if (this.poison(r)) throw new Error('poison record')
    }
    this.written.push(...records)
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

/** A recorder that collects. */
class MemoryRecorder implements Recorder {
  stats() {
    return { queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
             running: false, startError: null }
  }
  readonly enabled = true
  records: ResearchRecord[] = []
  emit(record: ResearchRecord): void {
    this.records.push(record)
  }
  async start(): Promise<void> {}
  async close(): Promise<void> {}
  of<K extends ResearchRecord['kind']>(kind: K): Extract<ResearchRecord, { kind: K }>[] {
    return this.records.filter((r): r is Extract<ResearchRecord, { kind: K }> => r.kind === kind)
  }
}

/** A recorder that throws on EVERY call — the B1 adversary. */
class ThrowingRecorder implements Recorder {
  stats() {
    return { queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
             running: false, startError: null }
  }
  readonly enabled = true
  calls = 0
  emit(): void {
    this.calls += 1
    throw new Error('database is on fire')
  }
  async start(): Promise<void> {}
  async close(): Promise<void> {}
}

const silent = { onError: () => {} }

const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  event_id: 'evt-1',
  type: 'sim.idle',
  scope: { player_id: 'p1', sim_id: 's1' },
  game_time: { sim_day: 3, sim_hour: 14, abs_ticks: 999, save_gen: 'gen-a' },
  on_lot: true,
  game_speed: 1,
  available_actions: [{ id: 'a1', label: 'Make Espresso' }],
  sim_context: { sim_name: 'Bella', needs: { Hunger: 42.5 }, world: { household_funds: 1800 } },
  ...over,
})

/* ─── C5: uuidv7 ───────────────────────────────────────────────────────────── */

describe('uuidv7 (C5)', () => {
  it('is a well-formed v7 UUID: version nibble 7, variant bits 0b10', () => {
    for (let i = 0; i < 200; i += 1) {
      const id = uuidv7()
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
    }
  })

  it('encodes the timestamp big-endian, so lexical order IS time order', () => {
    const ids = [1, 2, 3, 4, 5].map((n) => uuidv7(1_700_000_000_000 + n * 1000))
    expect([...ids].sort()).toEqual(ids)
  })

  it('is unique within a single millisecond (random tail), though unordered there', () => {
    const ms = 1_700_000_000_000
    const ids = new Set(Array.from({ length: 500 }, () => uuidv7(ms)))
    expect(ids.size).toBe(500)
  })

  it('never emits a v4 uuid — mixing them into fact keys destroys index locality', () => {
    expect(uuidv7().charAt(14)).toBe('7')
  })
})

/* ─── A1: cost is a decimal string ─────────────────────────────────────────── */

describe('cost (A1)', () => {
  it("round-trips '0.00031415' byte-for-byte", () => {
    expect(costString('0.00031415')).toBe('0.00031415')
    expect(llmCallRecord({ costUsd: '0.00031415' }).costUsd).toBe('0.00031415')
  })

  it('never parses to a float — a lossy value would differ from the string', () => {
    // The canonical demonstration: 0.1 + 0.2 !== 0.3 in binary floating point.
    const record = llmCallRecord({ costUsd: '0.30000000' })
    expect(record.costUsd).toBe('0.30000000')
    expect(typeof record.costUsd).toBe('string')
    // A float round-trip would have collapsed the trailing zeros.
    expect(record.costUsd).not.toBe(String(0.3))
  })

  it('tolerates a provider that sends a JSON number rather than dropping the record', () => {
    expect(costString(0.00031415)).toBe('0.00031415')
    expect(llmCallRecordFromMeta({ costUsd: 0.5 }).costUsd).toBe('0.5')
  })

  it('expands exponential notation, so recorded costs compare as strings', () => {
    expect(costString(1e-7)).toBe('0.0000001')
    expect(costString('1E-7')).toBe('0.0000001')
  })

  it('rejects junk instead of letting it abort a numeric column', () => {
    expect(costString('free')).toBeNull()
    expect(costString(Number.NaN)).toBeNull()
    expect(costString(Number.POSITIVE_INFINITY)).toBeNull()
    expect(costString({})).toBeNull()
    expect(costString(null)).toBeNull()
    expect(costString('')).toBeNull()
  })
})

/* ─── A2: reasoning ⊂ completion ───────────────────────────────────────────── */

describe('token accounting (A2)', () => {
  it('does NOT add reasoning_tokens to the total', () => {
    const usage = usageOf({
      prompt_tokens: 1200,
      completion_tokens: 80,
      reasoning_tokens: 50,
    })
    expect(usage.totalTokens).toBe(1280) // not 1330
    expect(usage.reasoningTokens).toBe(50)
  })

  it('does NOT add cached_prompt_tokens to the total either', () => {
    const usage = usageOf({
      prompt_tokens: 1200,
      cached_prompt_tokens: 900,
      completion_tokens: 80,
    })
    expect(usage.totalTokens).toBe(1280)
    expect(usage.cachedPromptTokens).toBe(900)
  })

  it("prefers the provider's own total when it sends one", () => {
    expect(usageOf({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }).totalTokens)
      .toBe(15)
  })

  it('reads nested detail blocks and Ollama-style top-level counts', () => {
    expect(
      usageOf({
        prompt_tokens: 1200,
        completion_tokens: 80,
        completion_tokens_details: { reasoning_tokens: 50 },
        prompt_tokens_details: { cached_tokens: 900 },
      }),
    ).toMatchObject({ totalTokens: 1280, reasoningTokens: 50, cachedPromptTokens: 900 })

    // Ollama puts counts at the top level, with no `usage` object at all (§G).
    expect(usageOf({ prompt_eval_count: 30, eval_count: 12 })).toMatchObject({
      promptTokens: 30,
      completionTokens: 12,
      totalTokens: 42,
    })
  })

  it('carries the subsets through a record built from provider meta', () => {
    const record = llmCallRecordFromMeta({
      model: 'served-model',
      usage: { prompt_tokens: 1200, completion_tokens: 80, reasoning_tokens: 50 },
    })
    expect(record.totalTokens).toBe(1280)
    expect(record.promptTokens + record.completionTokens).toBe(record.totalTokens)
    // §G: record the model that came BACK.
    expect(record.model).toBe('served-model')
  })
})

/* ─── B1: recording never changes a decision ───────────────────────────────── */

describe('recording cannot break a decision (B1)', () => {
  it('a recorder that throws on every call leaves the caller intact', () => {
    const recorder = new ThrowingRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)

    // This is the shape of the real decision path: recording calls interleaved with the work.
    let chosenAction: string | null = null
    let usedLlm = false
    expect(() => {
      trace.begin()
      trace.menu({ offered: 12, blocked: 3, ranked: 9, text: '[a1] Make Espresso' })
      trace.llmCall({ provider: 'openrouter', model: 'm', costUsd: 0.001 })
      chosenAction = 'a1'
      usedLlm = true
      trace.toolCall('act', { action_id: 'a1' }, { callId: 'call_1' })
      trace.decision('act', { usedLlm, actionId: chosenAction })
    }).not.toThrow()

    expect(chosenAction).toBe('a1')
    expect(usedLlm).toBe(true)
    expect(recorder.calls).toBeGreaterThan(0)
  })

  it('a FLOAT cost cannot throw during record construction — the original worst bug', () => {
    // The failure it re-creates: construction threw inside the decision's try block, was caught
    // as a PROVIDER failure, the Sim was rerouted to the drive layer, and the record then
    // claimed used_llm:false. The decision must survive AND still read used_llm:true.
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)

    let outcome: string
    try {
      trace.llmCall({ provider: 'openrouter', model: 'm', costUsd: 0.000_314_15 })
      outcome = 'act'
    } catch {
      outcome = 'error' // must NOT happen
    }
    trace.decision(outcome as 'act', { usedLlm: true, actionId: 'a1' })

    const [decision] = recorder.of('decision')
    expect(decision?.outcome).toBe('act')
    expect(decision?.usedLlm).toBe(true)
    const [call] = recorder.of('llm_call')
    expect(call?.costUsd).toBe('0.00031415')
  })

  it('guards record CONSTRUCTION, not just the emit', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)
    // A getter that throws mid-build is the generic form of the float-cost bug.
    const hostile = {
      get action_id(): string {
        throw new Error('exploded while building the record')
      },
    }
    expect(() => {
      trace.toolCall('act', hostile as unknown as Record<string, unknown>, { callId: 'c1' })
    }).not.toThrow()
    // …and the decision still records afterwards.
    trace.decision('act', { usedLlm: true })
    expect(recorder.of('decision')).toHaveLength(1)
  })

  it('QueueRecorder.emit never throws, even with a broken logger', () => {
    const recorder = new QueueRecorder(new FakeSink(), {
      maxQueue: 0,
      onError: () => {
        throw new Error('logger is broken too')
      },
    })
    expect(() => {
      recorder.emit(eventRecord())
    }).not.toThrow()
    expect(recorder.stats().dropped).toBe(1)
  })
})

/* ─── B2: bounded queue, counted drops ─────────────────────────────────────── */

describe('bounded queue (B2)', () => {
  it('with the writer stopped, 50 records onto a queue of 5 leaves queued:5 dropped:45', () => {
    const recorder = new QueueRecorder(new FakeSink(), { maxQueue: 5, ...silent })
    for (let i = 0; i < 50; i += 1) recorder.emit(eventRecord({ eventId: `e${i}` }))

    const stats = recorder.stats()
    expect(stats.queued).toBe(5)
    expect(stats.dropped).toBe(45)
    expect(stats.pending).toBe(5)
    expect(stats.written).toBe(0)
  })

  it('never blocks: emit is synchronous and returns void, not a promise', () => {
    const recorder = new QueueRecorder(new FakeSink(), { maxQueue: 2, ...silent })
    const started = performance.now()
    for (let i = 0; i < 10_000; i += 1) recorder.emit(eventRecord())
    expect(recorder.emit(eventRecord())).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(1000)
    // Memory is bounded by maxQueue, NOT by how much was offered — the whole point.
    expect(recorder.stats().pending).toBe(2)
  })

  it('drains the tail on close and reports the drops it made', async () => {
    const sink = new FakeSink()
    const recorder = new QueueRecorder(sink, { maxQueue: 4, batchSize: 10, flushIntervalMs: 5, ...silent })
    await recorder.start()
    for (let i = 0; i < 6; i += 1) recorder.emit(eventRecord({ eventId: `e${i}` }))
    await recorder.close(2000)

    expect(sink.written).toHaveLength(4)
    expect(recorder.stats().dropped).toBe(2)
    expect(sink.closed).toBe(true)
  })
})

/* ─── B3: poison salvage ───────────────────────────────────────────────────── */

describe('poison salvage (B3)', () => {
  it('a batch of 5 with one bad record writes 4 and drops 1', async () => {
    const sink = new FakeSink()
    sink.poison = (r) => r.kind === 'event' && r.eventId === 'bad'
    const recorder = new QueueRecorder(sink, {
      maxQueue: 100,
      batchSize: 5,
      flushIntervalMs: 5,
      writeRetries: 2,
      ...silent,
    })
    await recorder.start()
    for (const id of ['a', 'b', 'bad', 'c', 'd']) recorder.emit(eventRecord({ eventId: id }))
    await recorder.close(2000)

    const stats = recorder.stats()
    expect(stats.written).toBe(4)
    expect(stats.failed).toBe(1)
    expect(sink.written.map((r) => (r.kind === 'event' ? r.eventId : ''))).toEqual(
      expect.arrayContaining(['a', 'b', 'c', 'd']),
    )
    expect(sink.written.some((r) => r.kind === 'event' && r.eventId === 'bad')).toBe(false)
  })

  it('retries the whole batch before falling back to per-record salvage', async () => {
    const sink = new FakeSink()
    // Fails as a batch, succeeds individually — proves the salvage path is reached, not just retry.
    sink.failBatchesOfSize = 2
    const recorder = new QueueRecorder(sink, {
      maxQueue: 100,
      batchSize: 4,
      flushIntervalMs: 5,
      writeRetries: 2,
      ...silent,
    })
    await recorder.start()
    for (const id of ['a', 'b', 'c', 'd']) recorder.emit(eventRecord({ eventId: id }))
    await recorder.close(3000)

    expect(recorder.stats().written).toBe(4)
    expect(recorder.stats().failed).toBe(0)
    expect(sink.batches).toBeGreaterThanOrEqual(3) // 2 batch attempts + individual retries
  })
})

/* ─── B4: NaN / Infinity are not JSON ──────────────────────────────────────── */

describe('non-finite numbers (B4)', () => {
  it('sanitises NaN and Infinity to null so the batch is not rejected', () => {
    const payload = {
      mood: Number.NaN,
      funds: Number.POSITIVE_INFINITY,
      drift: Number.NEGATIVE_INFINITY,
      hunger: 42.5,
      nested: { bad: Number.NaN, good: 'ok' },
      list: [1, Number.NaN, 3],
    }
    expect(jsonSafe(payload)).toEqual({
      mood: null,
      funds: null,
      drift: null,
      hunger: 42.5,
      nested: { bad: null, good: 'ok' },
      list: [1, null, 3],
    })
  })

  it('produces JSON that actually parses — the property Postgres jsonb requires', () => {
    const text = JSON.stringify(jsonSafe({ a: Number.NaN, b: [Number.POSITIVE_INFINITY] }))
    expect(() => JSON.parse(text)).not.toThrow()
    expect(text).not.toMatch(/NaN|Infinity/)
  })

  it('survives shapes that make JSON.stringify throw outright', () => {
    // A BigInt throws in JSON.stringify; a cycle recurses until the stack dies.
    expect(jsonSafe({ big: BigInt(10) })).toEqual({ big: '10' })
    const cyclic: Record<string, unknown> = { name: 'sim' }
    cyclic.self = cyclic
    expect(() => JSON.stringify(jsonSafe(cyclic))).not.toThrow()
  })

  it('records the rest of the event when one field is non-finite', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(
      recorder,
      body({ sim_context: { sim_name: 'Bella', needs: { Hunger: Number.NaN, Energy: 60 } } }),
      silent,
    )
    trace.begin()
    const [obs] = recorder.of('observation')
    expect(obs?.simName).toBe('Bella')
    expect(obs?.needs).toEqual({ energy: 60 }) // the NaN need is dropped, the rest survives
  })

  it('stable-stringifies with sorted keys, so identical state hashes identically', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(stableStringify({ a: { c: 3, d: 2 }, b: 1 }))
  })
})

/* ─── content addressing ───────────────────────────────────────────────────── */

describe('content addressing', () => {
  it('gives byte-identical text the same digest, so a repeated response crosses the wire once', () => {
    const recorder = new MemoryRecorder()
    const response = 'x'.repeat(2500)
    for (let i = 0; i < 3; i += 1) {
      new DecisionTrace(recorder, body(), silent).llmCall({}, { responseText: response })
    }
    const digests = recorder.of('llm_call').map((c) => c.responseText?.digest)
    expect(new Set(digests).size).toBe(1)
  })

  it('key order does not change the digest of the action menu', () => {
    const one = new MemoryRecorder()
    const two = new MemoryRecorder()
    new DecisionTrace(one, body({ available_actions: [{ id: 'a1', label: 'Nap' }] }), silent).begin()
    new DecisionTrace(two, body({ available_actions: [{ label: 'Nap', id: 'a1' }] }), silent).begin()
    expect(one.of('event')[0]?.actions?.digest).toBe(two.of('event')[0]?.actions?.digest)
  })
})

/* ─── D1 / D2: the record must be complete ─────────────────────────────────── */

describe('completeness (D1, D2)', () => {
  it('D1: the event is recorded BEFORE any gate, so a gated event still leaves a row', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)

    trace.begin() // must happen first, unconditionally
    // …a gate ends the request here. `off_lot` rather than the old 'disabled': a not-running Sim
    // is now refused above the recorder entirely, so it never reaches a trace at all.
    trace.decision('off_lot')

    const [event] = recorder.of('event')
    const [decision] = recorder.of('decision')
    expect(event).toBeDefined()
    expect(event?.type).toBe('sim.idle')
    expect(decision?.outcome).toBe('off_lot')
    // The decision points at the event it came from (soft link, C3).
    expect(decision?.eventUid).toBe(event?.eventUid)
  })

  it('D1: a deduped event is still recorded in full', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)
    trace.begin({ dedupeKey: 'idle:kitchen' })
    trace.decision('deduped')

    expect(recorder.of('event')[0]?.dedupeKey).toBe('idle:kitchen')
    expect(recorder.of('decision')[0]?.outcome).toBe('deduped')
  })

  it('D2: decision() is idempotent — only the first call counts', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)
    trace.begin()

    trace.decision('off_lot')
    trace.decision('act', { usedLlm: true, actionId: 'a1' }) // a branch that forgot it already ended
    trace.decision('error')

    const decisions = recorder.of('decision')
    expect(decisions).toHaveLength(1)
    expect(decisions[0]?.outcome).toBe('off_lot')
    expect(trace.hasDecided).toBe(true)
  })

  it('D3: gate outcomes are distinct values, never collapsed into noop', () => {
    const outcomes = ['fast_forward', 'rejected_action', 'loop_guard', 'budget', 'noop'] as const
    const recorded = outcomes.map((outcome) => {
      const recorder = new MemoryRecorder()
      new DecisionTrace(recorder, body(), silent).decision(outcome)
      return recorder.of('decision')[0]?.outcome
    })
    expect(recorded).toEqual([...outcomes])
  })

  it('D7: the action menu and the sim context are recorded as replay inputs', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)
    trace.begin()
    trace.menu({ offered: 12, blocked: 3, ranked: 9, text: '[a1] Make Espresso' })
    trace.decision('act', { usedLlm: true, actionId: 'a1' })

    const [event] = recorder.of('event')
    expect(event?.actions?.body).toContain('Make Espresso')
    expect(recorder.of('observation')[0]?.context?.kind).toBe('sim_context')

    const [decision] = recorder.of('decision')
    expect(decision).toMatchObject({ actionsOffered: 12, actionsBlocked: 3, actionsRanked: 9 })
  })

  it('menu(ranked omitted) leaves a previously recorded rank alone', () => {
    // The LLM→drive fallback: the model HAD a ranked menu before the provider failed.
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)
    trace.menu({ offered: 12, blocked: 3, ranked: 9 })
    trace.menu({ offered: 12, blocked: 3 }) // drive layer re-records, without a rank
    trace.decision('drive')
    expect(recorder.of('decision')[0]?.actionsRanked).toBe(9)
  })

  it('D5: an error noted by US survives onto whatever outcome is finally recorded', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)
    trace.noteError('memory recall failed')
    trace.decision('drive') // NOT provider_error — the model was never invoked
    expect(recorder.of('decision')[0]?.error).toBe('memory recall failed')
  })

  it('C4: both clocks land on every fact', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)
    trace.begin()
    trace.llmCall({ provider: 'p', model: 'm' })
    trace.toolCall('act', { action_id: 'a1' }, { callId: 'c1' })
    trace.decision('act', { usedLlm: true })

    expect(recorder.records).toHaveLength(5) // event, observation, llm_call, tool_call, decision
    for (const record of recorder.records) {
      expect(record.ts).toBeInstanceOf(Date) // wall clock — the only safe ordering key
      expect(record.clock).toMatchObject({ simDay: 3, simHour: 14, saveGen: 'gen-a' })
    }
  })

  it('reads the mod snake_case wire form AND a camelCase parse', () => {
    const recorder = new MemoryRecorder()
    new DecisionTrace(
      recorder,
      { eventId: 'evt-9', type: 't', scope: { playerId: 'p', simId: 's' }, gameTime: { simDay: 7 } },
      silent,
    ).begin()
    const [event] = recorder.of('event')
    expect(event?.eventId).toBe('evt-9')
    expect(event?.playerId).toBe('p')
    expect(event?.clock.simDay).toBe(7)
  })

  it('is inert when the recorder is disabled', () => {
    const disabled: Recorder = {
      enabled: false,
      stats: () => ({ queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
                      running: false, startError: null }),
      emit: () => {
        throw new Error('must not be called')
      },
      start: async () => {},
      close: async () => {},
    }
    const trace = new DecisionTrace(disabled, body(), silent)
    expect(() => {
      trace.begin()
      trace.menu({ offered: 1, blocked: 0 })
      trace.decision('noop')
    }).not.toThrow()
  })
})

/* ─── E1: the mod's result vocabulary ──────────────────────────────────────── */

describe("the mod's result vocabulary (E1)", () => {
  // The literal dicts `available_actions.execute()` and `tool_executor.execute()` return.
  // There is NO `ok` key anywhere in here — checking for one records 100% success.
  it.each([
    ['acted', { call_1: { status: 'acted', action_id: 'a1' } }, 'acted', true],
    ['failed', { call_1: { status: 'failed', action_id: 'a1' } }, 'failed', false],
    ['gone', { call_1: { status: 'gone', action_id: 'a1' } }, 'gone', false],
    ['unavailable', { call_1: { status: 'unavailable' } }, 'unavailable', false],
    ['no_career', { call_1: { status: 'no_career' } }, 'no_career', false],
    ['error', { call_1: { error: 'unknown tool: act' } }, 'error', false],
  ])('%s → status %s, ok %s', (_name, results, status, ok) => {
    expect(resultStatus(results)).toEqual([status, ok])
  })

  it('an absent ok key is NEVER read as success', () => {
    const [, ok] = resultStatus({ call_1: { status: 'failed' } })
    expect(ok).toBe(false)
    expect(ok).not.toBeNull()
  })

  it('preserves gone vs failed — they are different phenomena, not both "failure"', () => {
    expect(resultStatus({ c: { status: 'gone' } })[0]).toBe('gone')
    expect(resultStatus({ c: { status: 'failed' } })[0]).toBe('failed')
  })

  it('reports the WORST outcome when a multi-act reply mixes them', () => {
    expect(resultStatus({ c1: { status: 'acted' }, c2: { status: 'gone' } })).toEqual(['gone', false])
  })

  it('says "unknown" rather than guessing when the game reported nothing', () => {
    expect(resultStatus({})).toEqual(['unknown', null])
    expect(resultStatus(null)).toEqual(['unknown', null])
    expect(resultStatus({ c1: {} })).toEqual(['unknown', null])
  })
})

/* ─── E3 / E4: correlating deferred results ────────────────────────────────── */

describe('deferred tool results (E3, E4)', () => {
  let recorder: MemoryRecorder
  let index: TraceIndex

  beforeEach(() => {
    recorder = new MemoryRecorder()
    index = new TraceIndex(4)
  })

  it('E4: a two-act reply produces TWO rows, each with its own args and status', () => {
    const trace = new DecisionTrace(recorder, body(), silent)
    index.put('evt-1', trace, [
      { id: 'call_1', name: 'act', args: { action_id: 'a1' } },
      { id: 'call_2', name: 'act', args: { action_id: 'a2' } },
    ])

    recordToolResult(recorder, index, 'evt-1', {
      call_1: { status: 'acted' },
      call_2: { status: 'gone' },
    }, silent)

    const tools = recorder.of('tool_call')
    expect(tools).toHaveLength(2)
    expect(tools[0]).toMatchObject({ toolCallId: 'call_1', status: 'acted', ok: true, args: { action_id: 'a1' } })
    expect(tools[1]).toMatchObject({ toolCallId: 'call_2', status: 'gone', ok: false, args: { action_id: 'a2' } })
  })

  it('E3: the result is bound to the decision that dispatched it', () => {
    const trace = new DecisionTrace(recorder, body(), silent)
    index.put('evt-1', trace, [{ id: 'call_1', args: { action_id: 'a1' } }])
    recordToolResult(recorder, index, 'evt-1', { call_1: { status: 'acted' } }, silent)

    expect(recorder.of('tool_call')[0]?.decisionUid).toBe(trace.decisionUid)
    expect(recorder.of('tool_call')[0]?.clock.saveGen).toBe('gen-a')
  })

  it('E3: re-registering the same request id refreshes t0, giving PER-HOP latency', async () => {
    const trace = new DecisionTrace(recorder, body(), silent)
    index.put('evt-1', trace, [{ id: 'call_1', args: {} }])
    await new Promise((r) => setTimeout(r, 30))

    // Hop two of a chained loop reuses the request id.
    index.put('evt-1', trace, [{ id: 'call_2', args: {} }])
    recordToolResult(recorder, index, 'evt-1', { call_2: { status: 'acted' } }, silent)

    const latency = recorder.of('tool_call')[0]?.latencyMs ?? Number.MAX_SAFE_INTEGER
    expect(latency).toBeLessThan(25) // per-hop, not 30ms+ accumulated
  })

  it('lookup does not consume the entry — a chained loop reports more than once', () => {
    const trace = new DecisionTrace(recorder, body(), silent)
    index.put('evt-1', trace, [{ id: 'c1', args: {} }])
    recordToolResult(recorder, index, 'evt-1', { c1: { status: 'acted' } }, silent)
    recordToolResult(recorder, index, 'evt-1', { c1: { status: 'acted' } }, silent)
    expect(recorder.of('tool_call')).toHaveLength(2)
  })

  it('is bounded and LRU-evicting, so a result that never arrives cannot leak', () => {
    const trace = new DecisionTrace(recorder, body(), silent)
    for (let i = 0; i < 10; i += 1) index.put(`req-${i}`, trace, [])
    expect(index.size).toBe(4)
    expect(index.get('req-0')).toBeNull()
    expect(index.get('req-9')).not.toBeNull()
  })

  it('drops silently when the correlation is gone rather than recording a lie', () => {
    expect(() => {
      recordToolResult(recorder, index, 'never-registered', { c1: { status: 'acted' } }, silent)
    }).not.toThrow()
    expect(recorder.records).toHaveLength(0)
  })

  it('never throws even on a malformed result payload', () => {
    const trace = new DecisionTrace(recorder, body(), silent)
    index.put('evt-1', trace, [])
    for (const junk of [null, 'a string', 42, [], { c1: 'not an object' }]) {
      expect(() => {
        recordToolResult(recorder, index, 'evt-1', junk, silent)
      }).not.toThrow()
    }
  })
})

/* ─── A4: both calls of an act round trip ──────────────────────────────────── */

describe('model call counting (A4)', () => {
  it('one act round trip records TWO llm_call rows', async () => {
    const { recordLlmCallFor } = await import('../trace')
    const recorder = new MemoryRecorder()
    const index = new TraceIndex()
    const trace = new DecisionTrace(recorder, body(), silent)

    // Call one: the decision.
    trace.llmCall({ provider: 'openrouter', model: 'm', costUsd: '0.001' })
    trace.decision('act', { usedLlm: true, actionId: 'a1' })
    index.put('evt-1', trace, [{ id: 'call_1', args: { action_id: 'a1' } }])

    // Call two: the resume that narrates the tool result, on a LATER request.
    recordLlmCallFor(recorder, index, 'evt-1', { provider: 'openrouter', model: 'm', costUsd: '0.0004' }, silent)

    const calls = recorder.of('llm_call')
    expect(calls).toHaveLength(2)
    // Both attributed to the same decision, so per-decision spend is complete.
    expect(new Set(calls.map((c) => c.decisionUid))).toEqual(new Set([trace.decisionUid]))
    expect(calls.map((c) => c.costUsd)).toEqual(['0.001', '0.0004'])
  })
})

/* ─── writer lifecycle ─────────────────────────────────────────────────────── */

describe('writer lifecycle', () => {
  it('writes what it queued and reports honest stats', async () => {
    const sink = new FakeSink()
    const recorder = new QueueRecorder(sink, { batchSize: 10, flushIntervalMs: 5, ...silent })
    await recorder.start()
    expect(sink.connected).toBe(true)

    for (let i = 0; i < 25; i += 1) recorder.emit(eventRecord({ eventId: `e${i}` }))
    await recorder.close(2000)

    expect(sink.written).toHaveLength(25)
    expect(recorder.stats()).toMatchObject({ queued: 25, written: 25, dropped: 0, failed: 0, pending: 0 })
  })

  it('close() is safe when start() was never called', async () => {
    const sink = new FakeSink()
    const recorder = new QueueRecorder(sink, silent)
    await expect(recorder.close(100)).resolves.toBeUndefined()
    expect(sink.closed).toBe(true)
  })

  it('a sink that fails to close does not throw out of close()', async () => {
    const sink = new FakeSink()
    sink.close = async () => {
      throw new Error('connection already gone')
    }
    const onError = vi.fn()
    const recorder = new QueueRecorder(sink, { onError })
    await expect(recorder.close(100)).resolves.toBeUndefined()
    expect(onError).toHaveBeenCalled()
  })
})

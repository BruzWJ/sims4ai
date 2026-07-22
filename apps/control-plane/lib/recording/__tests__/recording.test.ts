/**
 * Invariant tests for the recording layer.
 *
 * Each block below corresponds to docs/ARCHITECTURE.md §7-§8 and asserts the PROPERTY, not the
 * shape — these are defects earlier review passes found in the Python original, and
 * every one of them is something a competent rewrite reintroduces naturally.
 *
 * No database: the sink is faked in memory. Imports are relative and never reach `./sink`, so
 * nothing here pulls in a Postgres connection at import time.
 */
import { describe, expect, it, vi } from 'vitest'

import {
  eventRecord,
  jsonSafe,
  llmCallRecord,
  llmCallRecordFromMeta,
  stableStringify,
  uuidv7,
  type EventRecordInit,
  type LlmCallFromMetaInit,
  type LlmCallRecordInit,
  type ResearchRecord,
} from '../models'
import { toDecimalString, type CallMeta } from '../../llm'
import type { AvailableAction } from '../../actions'
import {
  DecisionTrace,
  type TraceBody,
  type TraceSimContext,
  type TraceWorld,
} from '../trace'
import { BufferedRecorder } from '../buffered'
import { configDigest } from '../run'
import { QueueRecorder, type Recorder } from '../writer'

const callMeta = (over: Partial<CallMeta> = {}): CallMeta => ({
  provider: 'openrouter',
  model: 'served/model',
  generationId: 'generation-1',
  finishReason: 'stop',
  latencyMs: 10,
  attempt: 1,
  usage: {
    promptTokens: 20,
    completionTokens: 5,
    totalTokens: 25,
    reasoningTokens: 0,
    cachedPromptTokens: 0,
  },
  costUsd: '0.0001',
  reasoningText: null,
  rawUsage: { cost: '0.0001' },
  ...over,
})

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

const action = (over: Partial<AvailableAction> = {}): AvailableAction => ({
  id: 'a1',
  label: 'Make Espresso',
  target: 'Espresso Machine',
  category: 'Food',
  commodities: ['hunger'],
  social: false,
  ...over,
})

type ContextOverrides = Omit<Partial<TraceSimContext>, 'location' | 'mood' | 'world'> & {
  location?: Partial<TraceSimContext['location']> | undefined
  mood?: Partial<TraceSimContext['mood']> | undefined
  world?: Partial<TraceWorld> | undefined
}
type BodyOverrides = Omit<Partial<TraceBody>, 'sim_context'> & {
  sim_context?: ContextOverrides | undefined
}

const body = (over: BodyOverrides = {}): TraceBody => {
  const baseContext: TraceSimContext = {
    sim_name: 'Bella',
    age: 'YOUNGADULT',
    mood: { name: 'Neutral', intensity: 0 },
    needs: { hunger: 42.5 },
    traits: [],
    skills: {},
    relationships: [],
    career: null,
    location: { current: 'Willow Creek Library', map: [] },
    world: {
      day: 3,
      sim_time: '14:00',
      abs_ticks: 999,
      game_speed: 1,
      household_funds: 1800,
    },
    on_lot: true,
    is_idle: true,
  }
  const context = over.sim_context
  const simContext: TraceSimContext = context === undefined
    ? baseContext
    : {
        ...baseContext,
        ...context,
        location: { ...baseContext.location, ...context.location },
        mood: { ...baseContext.mood, ...context.mood },
        world: { ...baseContext.world, ...context.world },
      }
  return {
    event_id: 'evt-1',
    type: 'sim.idle',
    scope: { player_id: 'p1', sim_id: 's1' },
    game_time: { sim_day: 3, sim_hour: 14, abs_ticks: 999 },
    on_lot: true,
    game_speed: 1,
    urgent: false,
    payload: {},
    available_actions: [action()],
    available_actions_health: { status: 'ready', reasons: [] },
    ...over,
    sim_context: simContext,
  }
}

const eventFact = (over: Partial<EventRecordInit> = {}) => eventRecord({
  playerId: 'p1',
  simId: 's1',
  sessionId: null,
  clock: { simDay: 3, simHour: 14, absTicks: 999 },
  runIdentity: undefined,
  eventId: 'evt-1',
  type: 'sim.idle',
  dedupeKey: null,
  onLot: true,
  gameSpeed: 1,
  urgent: false,
  payload: {},
  actions: null,
  actionsHealth: { status: 'ready', reasons: [] },
  ...over,
})

const llmFact = (over: Partial<LlmCallRecordInit> = {}) => llmCallRecord({
  playerId: 'p1',
  simId: 's1',
  sessionId: null,
  clock: { simDay: 3, simHour: 14, absTicks: 999 },
  runIdentity: undefined,
  decisionUid: null,
  provider: 'openrouter',
  model: 'served/model',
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

const llmFromMeta = (meta: CallMeta, over: Partial<LlmCallFromMetaInit> = {}) =>
  llmCallRecordFromMeta(meta, {
    playerId: 'p1',
    simId: 's1',
    sessionId: null,
    clock: { simDay: 3, simHour: 14, absTicks: 999 },
    runIdentity: undefined,
    decisionUid: null,
    outcome: 'ok',
    error: null,
    promptLayers: null,
    promptLayerBodies: [],
    messages: null,
    rawResponse: null,
    responseText: null,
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
    expect(toDecimalString('0.00031415')).toBe('0.00031415')
    expect(llmFact({ costUsd: '0.00031415' }).costUsd).toBe('0.00031415')
  })

  it('never parses to a float — a lossy value would differ from the string', () => {
    // The canonical demonstration: 0.1 + 0.2 !== 0.3 in binary floating point.
    const record = llmFact({ costUsd: '0.30000000' })
    expect(record.costUsd).toBe('0.30000000')
    expect(typeof record.costUsd).toBe('string')
    // A float round-trip would have collapsed the trailing zeros.
    expect(record.costUsd).not.toBe(String(0.3))
  })

  it('expands exponential notation, so recorded costs compare as strings', () => {
    expect(toDecimalString(1e-7)).toBe('0.0000001')
    expect(toDecimalString('1E-7')).toBe('0.0000001')
  })

  it('rejects junk instead of letting it abort a numeric column', () => {
    expect(toDecimalString('free')).toBeNull()
    expect(toDecimalString(Number.NaN)).toBeNull()
    expect(toDecimalString(Number.POSITIVE_INFINITY)).toBeNull()
    expect(toDecimalString({})).toBeNull()
    expect(toDecimalString(null)).toBeNull()
    expect(toDecimalString('')).toBeNull()
  })
})

/* ─── A2: reasoning ⊂ completion ───────────────────────────────────────────── */

describe('token accounting (A2)', () => {
  it('carries the canonical SDK token subsets without adding them to the total', () => {
    const record = llmFromMeta(callMeta({
      model: 'served-model',
      usage: {
        promptTokens: 1200,
        completionTokens: 80,
        totalTokens: 1280,
        reasoningTokens: 50,
        cachedPromptTokens: 900,
      },
    }))
    expect(record.totalTokens).toBe(1280)
    expect(record.promptTokens + record.completionTokens).toBe(record.totalTokens)
    expect(record.reasoningTokens).toBe(50)
    expect(record.cachedPromptTokens).toBe(900)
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
      trace.menu({ offered: 12, blocked: 3, ranked: 9 })
      trace.llmCall(callMeta({ model: 'm', costUsd: '0.001' }))
      chosenAction = 'a1'
      usedLlm = true
      trace.toolCall('act', { action_id: 'a1' }, {
        dispatchId: '00000000-0000-4000-8000-000000000001',
      })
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
      trace.llmCall(callMeta({ model: 'm', costUsd: '0.00031415' }))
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

  it('guards invalid internal construction, not just emit', () => {
    const recorder = new MemoryRecorder()
    const onError = vi.fn()
    const trace = new DecisionTrace(recorder, body(), { onError })
    expect(() => trace.llmCall(callMeta(), {
      promptLayers: [{ name: 'BROKEN', text: '' }],
    })).not.toThrow()
    expect(recorder.of('llm_call')).toEqual([])
    expect(onError).toHaveBeenCalledOnce()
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
      recorder.emit(eventFact())
    }).not.toThrow()
    expect(recorder.stats().dropped).toBe(1)
  })

  it('buffered recording cannot raise around operational settlement', () => {
    const buffered = new BufferedRecorder(new ThrowingRecorder())
    expect(() => buffered.emit(llmFact())).not.toThrow()
    buffered.emit(eventFact())
    expect(() => buffered.flush()).not.toThrow()
  })
})

/* ─── B2: bounded queue, counted drops ─────────────────────────────────────── */

describe('bounded queue (B2)', () => {
  it('with the writer stopped, 50 records onto a queue of 5 leaves queued:5 dropped:45', () => {
    const recorder = new QueueRecorder(new FakeSink(), { maxQueue: 5, ...silent })
    for (let i = 0; i < 50; i += 1) recorder.emit(eventFact({ eventId: `e${i}` }))

    const stats = recorder.stats()
    expect(stats.queued).toBe(5)
    expect(stats.dropped).toBe(45)
    expect(stats.pending).toBe(5)
    expect(stats.written).toBe(0)
  })

  it('never blocks: emit is synchronous and returns void, not a promise', () => {
    const recorder = new QueueRecorder(new FakeSink(), { maxQueue: 2, ...silent })
    const started = performance.now()
    for (let i = 0; i < 10_000; i += 1) recorder.emit(eventFact())
    expect(recorder.emit(eventFact())).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(1000)
    // Memory is bounded by maxQueue, NOT by how much was offered — the whole point.
    expect(recorder.stats().pending).toBe(2)
  })

  it('drains the tail on close and reports the drops it made', async () => {
    const sink = new FakeSink()
    const recorder = new QueueRecorder(sink, { maxQueue: 4, batchSize: 10, flushIntervalMs: 5, ...silent })
    await recorder.start()
    for (let i = 0; i < 6; i += 1) recorder.emit(eventFact({ eventId: `e${i}` }))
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
    for (const id of ['a', 'b', 'bad', 'c', 'd']) recorder.emit(eventFact({ eventId: id }))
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
    for (const id of ['a', 'b', 'c', 'd']) recorder.emit(eventFact({ eventId: id }))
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

  it('records the already-validated current need identities without a second adapter', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(
      recorder,
      body({ sim_context: { needs: { hunger: 42, energy: 60 } } }),
      silent,
    )
    trace.begin()
    trace.decision('noop')
    const [obs] = recorder.of('observation')
    expect(obs?.needs).toEqual({ hunger: 42, energy: 60 })
  })

  it('stable-stringifies run inputs canonically and rejects failed canonicalization', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(stableStringify({ a: { c: 3, d: 2 }, b: 1 }))
    const broken = new Proxy({}, { ownKeys() { throw new Error('broken input') } })
    expect(() => configDigest({ params: broken })).toThrow('not serializable')
  })
})

/* ─── content addressing ───────────────────────────────────────────────────── */

describe('content addressing', () => {
  it('gives byte-identical text the same digest, so a repeated response crosses the wire once', () => {
    const recorder = new MemoryRecorder()
    const response = 'x'.repeat(2500)
    for (let i = 0; i < 3; i += 1) {
      new DecisionTrace(recorder, body(), silent).llmCall(callMeta(), { responseText: response })
    }
    const digests = recorder.of('llm_call').map((c) => c.responseText?.digest)
    expect(new Set(digests).size).toBe(1)
  })

  it('key order does not change the digest of the action menu', () => {
    const one = new MemoryRecorder()
    const two = new MemoryRecorder()
    const first = new DecisionTrace(one, body({ available_actions: [action({ label: 'Nap' })] }), silent)
    const second = new DecisionTrace(two, body({
      available_actions: [{
        label: 'Nap',
        id: 'a1',
        social: false,
        commodities: ['hunger'],
        category: 'Food',
        target: 'Espresso Machine',
      }],
    }), silent)
    first.begin()
    first.decision('noop')
    second.begin()
    second.decision('noop')
    expect(one.of('event')[0]?.actions?.digest).toBe(two.of('event')[0]?.actions?.digest)
  })

  it('deduplicates stable prompt layers independently from volatile layers', () => {
    const recorder = new MemoryRecorder()
    const stable = [
      { name: 'SELF', text: 'You are Bella.\n\n' },
      { name: 'CHARACTER SHEET', text: 'Kind, ambitious, young adult.\n\n' },
    ]

    new DecisionTrace(recorder, body(), silent).llmCall(callMeta(), {
      promptLayers: [...stable, { name: 'RIGHT NOW', text: 'You feel hungry.\n\n' }],
    })
    new DecisionTrace(recorder, body(), silent).llmCall(callMeta(), {
      promptLayers: [...stable, { name: 'RIGHT NOW', text: 'You feel rested.\n\n' }],
    })

    const [first, second] = recorder.of('llm_call')
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    const firstByName = new Map(first?.promptLayerBodies.map((layer) => [layer.kind, layer.digest]))
    const secondByName = new Map(second?.promptLayerBodies.map((layer) => [layer.kind, layer.digest]))

    expect(firstByName.get('prompt_layer:SELF')).toBe(secondByName.get('prompt_layer:SELF'))
    expect(firstByName.get('prompt_layer:CHARACTER SHEET'))
      .toBe(secondByName.get('prompt_layer:CHARACTER SHEET'))
    expect(firstByName.get('prompt_layer:RIGHT NOW'))
      .not.toBe(secondByName.get('prompt_layer:RIGHT NOW'))

    // Six references collapse to four content identities: two stable, two volatile.
    const digests = [
      ...(first?.promptLayerBodies ?? []),
      ...(second?.promptLayerBodies ?? []),
    ].map((layer) => layer.digest)
    expect(new Set(digests).size).toBe(4)
  })

  it('stores an ordered layer manifest and reconstructs every body byte-for-byte', () => {
    const recorder = new MemoryRecorder()
    const layers = [
      { name: 'SELF', text: '  leading spaces stay\r\nUnicode: café 🐈\n\n' },
      { name: 'RIGHT NOW', text: 'Line one\nLine two with trailing spaces   \n\n' },
      { name: 'EVENT', text: '\n\nSomeone waved — what do you do?  ' },
    ]
    const messages = [
      { role: 'user' as const, content: 'Someone waved — what do you do?  ' },
    ]

    new DecisionTrace(recorder, body(), silent).llmCall(callMeta(), { promptLayers: layers, messages })
    const [call] = recorder.of('llm_call')
    expect(call?.promptLayers).not.toBeNull()
    expect(call?.messages).not.toBeNull()

    const manifest = JSON.parse(call?.promptLayers?.body ?? '[]') as {
      name: string
      digest: string
    }[]
    expect(manifest.map((entry) => entry.name)).toEqual(['SELF', 'RIGHT NOW', 'EVENT'])
    expect(manifest).toEqual((call?.promptLayerBodies ?? []).map((body, index) => ({
      name: layers[index]?.name,
      digest: body.digest,
    })))

    const bodies = new Map(
      (call?.promptLayerBodies ?? []).map((layer) => [layer.digest, layer.body]),
    )
    const reconstructed = manifest.map((entry) => ({
      name: entry.name,
      text: bodies.get(entry.digest),
    }))
    expect(reconstructed).toEqual(layers)
    expect(reconstructed.slice(0, -1).map((layer) => layer.text).join(''))
      .toBe(layers.slice(0, -1).map((layer) => layer.text).join(''))

    // This is the exact message array handed to the provider, including order and whitespace.
    expect(JSON.parse(call?.messages?.body ?? 'null')).toEqual(messages)
    expect(call?.messages?.body).toBe(stableStringify(messages))
  })
})

/* ─── D1 / D2: the record must be complete ─────────────────────────────────── */

describe('completeness (D1, D2)', () => {
  it('queues immutable run identity without resolving a database run on the request path', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body(), silent)
    const runIdentity = {
      provider: 'openrouter',
      model: 'served/model',
      configDigest: 'd'.repeat(64),
      params: { temperature: 0.7 },
      codeVersion: null,
    }

    trace.runtimeHealth({ zone_generation: 7, healthy: false })
    expect(recorder.records).toEqual([])
    trace.begin({ dedupeKey: 'queue_idle:dispatch-1' })
    expect(recorder.records).toEqual([])
    trace.setRunIdentity(runIdentity)
    expect(recorder.records).toEqual([])
    trace.decision('noop')

    expect(recorder.of('event')).toHaveLength(1)
    expect(recorder.of('observation')).toHaveLength(1)
    trace.runtimeHealth({ zone_generation: 7, healthy: true })
    expect(recorder.records.filter((record) => record.kind === 'runtime_health')).toHaveLength(1)
    for (const record of recorder.records) {
      expect(record.runIdentity).toEqual(runIdentity)
    }
  })

  it('D1: begin records an accepted event before the recorded gates', () => {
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
    trace.menu({ offered: 12, blocked: 3, ranked: 9 })
    trace.decision('act', { usedLlm: true, actionId: 'a1' })

    const [event] = recorder.of('event')
    expect(event?.actions?.body).toContain('Make Espresso')
    expect(event?.actionsHealth).toEqual({ status: 'ready', reasons: [] })
    expect(recorder.of('observation')[0]).toMatchObject({
      location: 'Willow Creek Library',
      context: { kind: 'sim_context' },
    })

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
    trace.runtimeHealth({ zone_generation: 1, healthy: true })
    trace.llmCall(callMeta({ provider: 'p', model: 'm' }))
    trace.toolCall('act', { action_id: 'a1' }, {
      dispatchId: '00000000-0000-4000-8000-000000000003',
    })
    trace.decision('act', { usedLlm: true })

    expect(recorder.records).toHaveLength(6)
    for (const record of recorder.records) {
      expect(record.ts).toBeInstanceOf(Date) // wall clock — the only safe ordering key
      expect(record.clock).toEqual({ simDay: 3, simHour: 14, absTicks: 999 })
    }
  })

  it('copies the exact typed event identity and disposition without fallback values', () => {
    const recorder = new MemoryRecorder()
    const trace = new DecisionTrace(recorder, body({
      event_id: 'evt-exact',
      type: 'action_result',
      game_time: { sim_day: null, sim_hour: 22, abs_ticks: 44 },
      on_lot: false,
      game_speed: 3,
      urgent: true,
    }), silent)
    trace.begin()
    trace.decision('noop')
    const [event] = recorder.of('event')
    expect(event).toMatchObject({
      eventId: 'evt-exact',
      type: 'action_result',
      onLot: false,
      gameSpeed: 3,
      urgent: true,
      clock: { simDay: null, simHour: 22, absTicks: 44 },
    })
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

/* ─── writer lifecycle ─────────────────────────────────────────────────────── */

describe('writer lifecycle', () => {
  it('surfaces a failed sink startup and clears the error after a successful retry', async () => {
    const sink = new FakeSink()
    let fail = true
    sink.connect = async () => {
      if (fail) throw new Error('database unavailable')
      sink.connected = true
    }
    const recorder = new QueueRecorder(sink, silent)

    await expect(recorder.start()).rejects.toThrow('database unavailable')
    expect(recorder.stats()).toMatchObject({ running: false, startError: 'database unavailable' })

    fail = false
    await recorder.start()
    expect(recorder.stats()).toMatchObject({ running: true, startError: null })
    await recorder.close(100)
  })

  it('writes what it queued and reports honest stats', async () => {
    const sink = new FakeSink()
    const recorder = new QueueRecorder(sink, { batchSize: 10, flushIntervalMs: 5, ...silent })
    await recorder.start()
    expect(sink.connected).toBe(true)

    for (let i = 0; i < 25; i += 1) recorder.emit(eventFact({ eventId: `e${i}` }))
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

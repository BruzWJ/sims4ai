/**
 * Tests for the autonomy decision path.
 *
 * The thing under test is not really "does it pick an action" — it is **which outcome gets
 * recorded**, because that is what every downstream comparison is computed from and every one of
 * these distinctions was a real defect once (docs/PORTING.md §D, §F). So most of what follows
 * asserts the RECORD, not the response: that a fast-forward is not credited to the model, that a
 * hallucinated affordance is not filed as "chose to do nothing", that an unconfigured Sim never
 * reaches a provider, and that a recorder which throws on every call cannot change any of it.
 *
 * Infrastructure is injected through `DecidePorts`, so the whole gate matrix is reachable without
 * a database or a provider account. That is not just convenience: `fast_forward`,
 * `rejected_action` and `no_lease` are precisely the states you cannot provoke on demand against
 * a running game.
 *
 * A real Postgres is used only when `SIMS4AI_TEST_DATABASE_URL` is set, and only for the gates whose
 * correctness IS the SQL (dedupe, lease, latch) — a mock of those would assert the shape of the
 * code rather than the behaviour of the statement.
 */
import { afterAll, describe, expect, it } from 'vitest'

import type { NewAgentState } from '../agent'
import type { SimConfig } from '../control'
import {
  credentialKeyFor,
  decideEvent,
  deriveDedupeKey,
  gameEventSchema,
  isRoutine,
  isValidScope,
  resolveConfig,
  type DecideDeps,
  type DecidePorts,
  type EventResponseBody,
} from '../decide'
import type { CallMeta, GenerateResult } from '../llm'
import type { DecisionRecord, ResearchRecord, ToolCallRecord } from '../recording/models'
import { TraceIndex } from '../recording/trace'
import type { Recorder } from '../recording/writer'

import { testDbUrl } from './test-db'

/* ─── fakes ────────────────────────────────────────────────────────────────── */

class FakeRecorder implements Recorder {
  stats() {
    return {
      queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
      running: false, startError: null
    }
  }
  readonly enabled = true
  readonly records: ResearchRecord[] = []
  emit(record: ResearchRecord): void {
    this.records.push(record)
  }
  async start(): Promise<void> { }
  async close(): Promise<void> { }
}

/** Throws on every emit. B1: decision-wise this must be indistinguishable from a working one. */
class HostileRecorder implements Recorder {
  stats() {
    return {
      queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
      running: false, startError: null
    }
  }
  readonly enabled = true
  emit(): void {
    throw new Error('sink exploded')
  }
  async start(): Promise<void> { }
  async close(): Promise<void> { }
}

const META: CallMeta = {
  provider: 'openrouter',
  model: 'test/model',
  generationId: 'gen-1',
  finishReason: 'stop',
  latencyMs: 12,
  attempt: 1,
  usage: {
    promptTokens: 1200, completionTokens: 80, totalTokens: 1280,
    reasoningTokens: 50, cachedPromptTokens: 0,
  },
  costUsd: '0.00031415',
  reasoningText: null,
  rawUsage: { cost: '0.00031415' },
}

const replyOf = (o: Partial<GenerateResult> = {}): GenerateResult => ({
  text: null, toolCalls: [], meta: META, ...o,
})

const actReply = (id: string, callId = 't1'): GenerateResult =>
  replyOf({ toolCalls: [{ id: callId, name: 'act', args: { action_id: id } }] })

const simCfg = (o: Partial<SimConfig> = {}): SimConfig => ({
  userId: null, playerId: 'p1', simId: 's1', simName: 'Bella', householdId: null, householdName: null, status: 'enabled',
  provider: 'openrouter', model: 'test/model', autonomy: 'live',
  maxLlmCallsPerHour: null, minResponseIntervalS: null, heartbeatIntervalS: null, budgetUsd: null, params: {}, soul: null, soulWeek: null, memoryStage: null, stageStartTicks: null, aspirationSet: false, ...o,
})

/** Hunger 10 is below the critical threshold, so this scores far above `actThreshold`. */
const EAT = {
  id: 'a-eat', label: 'Eat Leftovers', target: 'Fridge',
  category: 'object', commodities: ['hunger'], social: false,
}
const NAP = {
  id: 'a-nap', label: 'Nap', target: 'Bed',
  category: 'object', commodities: ['energy'], social: false,
}
/** Enumeration surfaces debug/cheat interactions; `isBlocked` must withhold this from the menu. */
const CHEAT = {
  id: 'a-cheat', label: 'Set Money', target: 'Sim',
  category: 'debug', commodities: [], social: false,
}

const evt = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  event_id: 'e1',
  type: 'social_incoming', // NOT routine -> the model path
  scope: { player_id: 'p1', sim_id: 's1' },
  ts: 1_700_000_000,
  game_time: { sim_day: 3, sim_hour: 9, abs_ticks: 42, save_gen: 1 },
  on_lot: true,
  game_speed: 1,
  payload: { from: 'Mortimer' },
  sim_context: { sim_name: 'Bella', needs: { Hunger: 10 }, mood: { name: 'Tense', intensity: 2 } },
  available_actions: [EAT, NAP],
  ...o,
})

interface Harness {
  deps: DecideDeps
  ports: DecidePorts
  recorder: FakeRecorder
  index: TraceIndex
  /** Every port called, in order — so ordering invariants (A4, gate order) are directly assertable. */
  log: string[]
}

function harness(over: Partial<DecidePorts> = {}, extra: Partial<DecideDeps> = {}): Harness {
  const log: string[] = []
  // Ports are wrapped structurally rather than one-by-one so that adding a port to the interface
  // cannot silently drop it out of the call log — which is what the ordering assertions read.
  const traced =
    (name: string, fn: (...a: never[]) => unknown) =>
      (...a: unknown[]): unknown => {
        log.push(name)
        return fn(...(a as never[]))
      }

  const base: Record<string, unknown> = {
    claimOwnership: async () => ({ ok: true }),
    registerSim: async () => simCfg(),
    providerCredential: async () => 'sk-test',
    // A Sim whose soulWeek is null just gets SEEDED, so the default harness never reflects —
    // reflection tests opt in by setting soulWeek and an abs_ticks a week later.
    seedSoulWeek: async () => {},
    claimSoulWeek: async () => true,
    writeSoul: async () => {},
    seedMemoryStage: async () => {},
    claimMemoryStage: async () => true,
    writeMemory: async () => {},
    markAspirationSet: async () => {},
    loadMemories: async () => [],
    claim: async () => 'ok',
    acquireLease: async () => true,
    releaseLease: async () => { },
    parkTurn: async () => true,
    recentActionIds: async () => [],
    consecutiveSameAction: async () => 0,
    noteDecision: async () => { },
    noteLlmCall: async () => { },
    secondsSinceLastDecision: async () => null,
    llmCallsLastHour: async () => 0,
    spendSince: async () => '0',
    recentLife: async () => [],
    generate: async () => replyOf(),
  }
  // Overrides are wrapped too, so the call log stays complete when a test replaces a port.
  const merged: Record<string, unknown> = { ...base, ...(over as Record<string, unknown>) }
  const ports: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(merged)) ports[k] = traced(k, v as (...a: never[]) => unknown)

  const recorder = extra.recorder instanceof FakeRecorder ? extra.recorder : new FakeRecorder()
  const index = new TraceIndex()
  return {
    ports: ports as unknown as DecidePorts,
    recorder,
    index,
    log,
    deps: {
      ports: ports as unknown as DecidePorts,
      recorder,
      traceIndex: index,
      tenant: { userId: 'u1' },
      ...extra,
    },
  }
}

const kinds = (h: Harness, kind: string): ResearchRecord[] =>
  h.recorder.records.filter((r) => r.kind === kind)

const decisionOf = (h: Harness): DecisionRecord | undefined =>
  kinds(h, 'decision')[0] as DecisionRecord | undefined

const wire = (body: unknown): EventResponseBody => body as EventResponseBody

/* ─── pure helpers ─────────────────────────────────────────────────────────── */

describe('event taxonomy', () => {
  it('routes ONLY the heartbeat to the free path — idle and needs now reach the model', () => {
    // The living-loop change: heartbeat (the 90s "nothing happened" poll) is the one high-frequency
    // event the deterministic drive layer still answers. queue_idle (finished an action, choose the
    // next) and need_low (got hungry) are proactive life decisions the model must make.
    expect(isRoutine('heartbeat')).toBe(true)
    for (const t of ['queue_idle', 'need_low', 'session_start', 'sim_respawn', 'work_window',
      'social_incoming', 'arrived', 'life_event']) {
      expect(isRoutine(t)).toBe(false)
    }
  })

  /**
   * `"0"` is the mod's "no active Sim" sentinel. Accepting it merges every id-less Sim in every
   * household into one shared life, memory and budget.
   */
  it('rejects the no-active-Sim sentinel and blank ids', () => {
    expect(isValidScope({ player_id: 'p', sim_id: 's' })).toBe(true)
    expect(isValidScope({ player_id: 'p', sim_id: '0' })).toBe(false)
    expect(isValidScope({ player_id: 'p', sim_id: '' })).toBe(false)
    expect(isValidScope({ player_id: '', sim_id: 's' })).toBe(false)
  })

  /** State-shaped, so a retry and "eat leftovers" vs "eat grilled cheese" collapse onto one key. */
  /**
   * ONE derivation, for a type space that is open by construction.
   *
   * This asserted a five-case switch whose every case was dead or degenerate: three named event
   * types nothing emits any more, `heartbeat` rebuilt the default with a shorter prefix, and
   * `queue_idle` read an `idle_epoch` the mod has never sent — so it always fell through to the
   * hour and dropped the day, collapsing 2pm on every weekday onto one key.
   */
  it('derives one dedupe key shape for any event type, known or not', () => {
    const of = (o: Record<string, unknown>): string =>
      deriveDedupeKey(gameEventSchema.parse(evt(o)))

    // An affordance-derived type the server has never seen keys correctly with no registration.
    expect(of({ type: 'a7f3c1' })).toBe('a7f3c1:s1:3:9')
    expect(of({ type: 'queue_idle' })).toBe('queue_idle:s1:3:9')
    expect(of({ type: 'heartbeat' })).toBe('heartbeat:s1:3:9')

    // The payload never contributes: it varies per occurrence, so folding it in would make every
    // event unique and dedupe nothing at all.
    expect(of({ type: 'a7f3c1', payload: { from: 'Mortimer' } })).toBe(
      of({ type: 'a7f3c1', payload: { from: 'Bella' } }),
    )

    // Different sim-hours are different situations.
    expect(of({ type: 'a7f3c1', game_time: { sim_day: 3, sim_hour: 10 } })).not.toBe(
      of({ type: 'a7f3c1', game_time: { sim_day: 3, sim_hour: 9 } }),
    )
  })
})

describe('resolveConfig', () => {
  it('lets the Sim override deployment defaults', () => {
    const c = resolveConfig(simCfg({ params: { act_threshold: 99, blocked_tools: ['woohoo'] } }))
    expect(c.actThreshold).toBe(99)
    expect(c.blockedTools).toEqual(['woohoo'])
  })

  /**
   * A junk value must fall BACK, never coerce to NaN: `score >= NaN` is false for every score, so
   * one bad param would silently idle the Sim forever rather than fail loudly.
   */
  it('falls back rather than producing NaN from a junk param', () => {
    const c = resolveConfig(simCfg({ params: { act_threshold: 'soon', comfort_need: null } }))
    expect(c.actThreshold).toBe(20)
    expect(c.comfortNeed).toBe(55)
  })

  it('prefers the budget COLUMN over params, because that is what the UI writes', () => {
    expect(resolveConfig(simCfg({
      maxLlmCallsPerHour: 5, params: { max_llm_calls_per_hour: 999 },
    })).maxLlmCallsPerHour).toBe(5)
  })

  it('derives a per-provider credential key so one Sim cannot bill another provider', () => {
    expect(credentialKeyFor('openrouter', null)).toBe('OPENROUTER_API_KEY')
    expect(credentialKeyFor('groq', null)).toBe('GROQ_API_KEY')
    expect(credentialKeyFor('lm-studio', null)).toBe('LM_STUDIO_API_KEY')
    expect(credentialKeyFor('groq', 'MY_KEY')).toBe('MY_KEY')
  })
})

/* ─── request validation ───────────────────────────────────────────────────── */

describe('validation', () => {
  it('400s a body with no event_id, and records nothing', async () => {
    const h = harness()
    const r = await decideEvent({ type: 'heartbeat' }, h.deps)
    expect(r.status).toBe(400)
    expect(h.recorder.records).toHaveLength(0)
  })

  /**
   * A malformed scope must NOT be a 400. A 400 is not recorded, so the most common
   * misconfiguration in the system would leave no trace at all — it has to reach the trace and
   * come back out as `no_sim` (D1).
   */
  it('accepts a missing scope so it can be RECORDED as no_sim', async () => {
    const h = harness()
    const r = await decideEvent({ event_id: 'e1', type: 'heartbeat' }, h.deps)
    expect(r.status).toBe(200)
    expect(wire(r.body).decision).toBe('no_sim')
    expect(decisionOf(h)?.outcome).toBe('no_sim')
  })
})

/* ─── D1: the event is recorded before any gate ────────────────────────────── */

describe('D1 — the record is complete', () => {
  it('records a gated event AND its decision, so blocked is not confusable with silent', async () => {
    const h = harness()
    await decideEvent(evt({ on_lot: false }), h.deps)
    expect(kinds(h, 'event')).toHaveLength(1)
    expect(kinds(h, 'observation')).toHaveLength(1)
    expect(decisionOf(h)?.outcome).toBe('off_lot')
  })

  /** D7: without the menu it was offered, a decision cannot be re-posed to another model. */
  it('stores available_actions verbatim on the event, even when gated', async () => {
    const h = harness()
    await decideEvent(evt({ on_lot: false }), h.deps)
    const event = kinds(h, 'event')[0] as unknown as { actions: { body: string } | null }
    expect(event.actions?.body).toContain('a-eat')
  })

  it('records exactly one decision per request (D2)', async () => {
    const h = harness()
    await decideEvent(evt({ type: 'heartbeat' }), h.deps)
    expect(kinds(h, 'decision')).toHaveLength(1)
  })
})

/* ─── the gate matrix ──────────────────────────────────────────────────────── */

describe('gates', () => {
  /** The scope check is pure and runs FIRST, so no control-plane row is ever keyed on `"0"`. */
  it('no_sim never registers the Sim', async () => {
    const h = harness()
    const r = await decideEvent(evt({ scope: { player_id: 'p1', sim_id: '0' } }), h.deps)
    expect(wire(r.body).decision).toBe('no_sim')
    expect(decisionOf(h)?.outcome).toBe('no_sim')
    expect(h.log).not.toContain('registerSim')
  })

  it('403s a Sim owned by another tenant, and never registers or calls a model', async () => {
    const h = harness({
      claimOwnership: async () => ({ ok: false, reason: 'owned_by_another_tenant' }),
    })
    const r = await decideEvent(evt(), h.deps)
    expect(r.status).toBe(403)
    expect(h.log).not.toContain('registerSim')
    expect(h.log).not.toContain('generate')
  })

  /**
   * F2 — default-safe. A Sim auto-registers `unconfigured` and must never spend a token before a
   * human picks a model and presses start.
   *
   * And it must leave NOTHING BEHIND. A Sim that is stopped or unconfigured is one the human is
   * playing by hand, exactly as they would with the mod absent — it is not part of any run, so
   * recording its events would fill the record with rows describing a person nobody is studying.
   * The mod cannot help sending them: it has no idea which Sims are enabled, so the server is the
   * only place that can decide.
   */
  it.each([
    ['unconfigured', 'unconfigured'],
    ['paused', 'disabled'],
  ] as const)('a %s Sim answers %s, reaches no provider, and RECORDS NOTHING', async (status, decision) => {
    const h = harness({ registerSim: async () => simCfg({ status }) })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe(decision)
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('noteLlmCall')
    // The whole point: no decision row, and no run/session identity either.
    expect(decisionOf(h)).toBeUndefined()
  })

  it('still tells the mod apart: never-configured vs deliberately stopped', async () => {
    const a = harness({ registerSim: async () => simCfg({ status: 'unconfigured' }) })
    const b = harness({ registerSim: async () => simCfg({ status: 'paused' }) })
    const ra = await decideEvent(evt(), a.deps)
    const rb = await decideEvent(evt(), b.deps)
    // Distinguished on the WIRE now rather than in the record, since neither is recorded.
    expect(wire(ra.body).decision).not.toBe(wire(rb.body).decision)
  })

  it('off_lot short-circuits before any ledger write', async () => {
    const h = harness()
    await decideEvent(evt({ on_lot: false }), h.deps)
    expect(decisionOf(h)?.outcome).toBe('off_lot')
    expect(h.log).not.toContain('claim')
  })

  /**
   * D3, the headline case. Both are `noop` to the mod; recording them identically credits the
   * MODEL with a decision the ENGINE made.
   */
  it('fast_forward answers noop on the wire but is never noop in the record', async () => {
    const fast = harness()
    const rf = await decideEvent(evt({ game_speed: 3 }), fast.deps)
    expect(wire(rf.body).decision).toBe('noop')
    expect(decisionOf(fast)?.outcome).toBe('fast_forward')
    expect(decisionOf(fast)?.usedLlm).toBe(false)

    // A genuine noop reaches the same wire word from the opposite direction.
    const real = harness({ generate: async () => replyOf({ text: 'just thinking.' }) })
    const rr = await decideEvent(evt(), real.deps)
    expect(wire(rr.body).decision).toBe('noop')
    expect(decisionOf(real)?.outcome).toBe('noop')
    expect(decisionOf(real)?.usedLlm).toBe(true)
  })

  it('speed 1 and paused (0) are not fast-forward', async () => {
    for (const speed of [0, 1]) {
      const h = harness({ generate: async () => replyOf({ text: 'hi' }) })
      await decideEvent(evt({ game_speed: speed }), h.deps)
      expect(decisionOf(h)?.outcome).not.toBe('fast_forward')
    }
  })


  it('deduped records deduped and dispatches nothing', async () => {
    const h = harness({ claim: async () => 'duplicate' })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('deduped')
    expect(wire(r.body).tool_calls).toEqual([])
    expect(decisionOf(h)?.outcome).toBe('deduped')
  })

  /**
   * The claim WRITES, so it is the last gate. Spending it above the cheap gates would burn the
   * key on events that were never going to decide anything, and the real event arriving inside
   * the TTL would then be deduped away.
   */
  it('claims only after every cheaper gate has passed', async () => {
    const h = harness()
    await decideEvent(evt({ type: 'heartbeat' }), h.deps)
    // The claim WRITES, so it must come after every read-only gate.
    expect(h.log.indexOf('claim')).toBeGreaterThan(h.log.indexOf('registerSim'))
  })
})

/* ─── the drive layer ──────────────────────────────────────────────────────── */

describe('drive path (routine events)', () => {
  it('acts without any model call', async () => {
    const h = harness()
    const r = await decideEvent(evt({ type: 'heartbeat' }), h.deps)
    expect(wire(r.body).decision).toBe('act_fast')
    expect(wire(r.body).provider).toBe('drive')
    expect(wire(r.body).tool_calls[0]?.args).toEqual({ action_id: 'a-eat' })
    const d = decisionOf(h)
    expect(d?.outcome).toBe('drive')
    expect(d?.usedLlm).toBe(false)
    expect(d?.actionLabel).toBe('Eat Leftovers')
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('noteLlmCall')
  })

  it('registers the dispatch so the deferred result can be correlated (E3)', async () => {
    const h = harness()
    await decideEvent(evt({ type: 'heartbeat' }), h.deps)
    expect(h.index.size).toBe(1)
    expect(kinds(h, 'tool_call')).toHaveLength(1)
  })

  it('no_actions when the menu is empty', async () => {
    const h = harness()
    const r = await decideEvent(evt({ type: 'heartbeat', available_actions: [] }), h.deps)
    expect(wire(r.body).decision).toBe('noop')
    expect(decisionOf(h)?.outcome).toBe('no_actions')
    expect(h.index.size).toBe(0)
  })

  it('no_actions when nothing clears the act threshold', async () => {
    const h = harness()
    // Every need comfortable -> every action scores the 1.0 baseline, below a threshold of 20.
    await decideEvent(
      evt({ type: 'heartbeat', sim_context: { needs: { Hunger: 95, Energy: 95 } } }),
      h.deps,
    )
    expect(decisionOf(h)?.outcome).toBe('no_actions')
  })

  it('loop_guard refuses the same action once it has repeated too often', async () => {
    const h = harness({ consecutiveSameAction: async () => 8 })
    const r = await decideEvent(evt({ type: 'heartbeat' }), h.deps)
    expect(wire(r.body).decision).toBe('loop_capped')
    const d = decisionOf(h)
    expect(d?.outcome).toBe('loop_guard')
    // The refused action is still named — "which action looped" is the whole diagnostic value.
    expect(d?.actionId).toBe('a-eat')
    expect(wire(r.body).tool_calls).toEqual([])
  })

  it('counts the blocked affordances it withheld', async () => {
    const h = harness()
    await decideEvent(evt({ type: 'heartbeat', available_actions: [EAT, CHEAT] }), h.deps)
    const d = decisionOf(h)
    expect(d?.actionsOffered).toBe(2)
    expect(d?.actionsBlocked).toBe(1)
    expect(d?.actionId).toBe('a-eat')
  })
})

/* ─── the model layer ──────────────────────────────────────────────────────── */

describe('llm path', () => {
  it('acts on a tool call and holds the lease for the deferred result', async () => {
    const h = harness({ generate: async () => actReply('a-eat') })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('act')
    expect(wire(r.body).provider).toBe('openrouter')
    const d = decisionOf(h)
    expect(d?.outcome).toBe('act')
    expect(d?.usedLlm).toBe(true)
    expect(d?.actionLabel).toBe('Eat Leftovers')
    // Released only by /v1/tools/result, so nothing else decides for this Sim mid-action.
    expect(h.log).not.toContain('releaseLease')
    expect(h.index.size).toBe(1)
  })

  /** A4: a call that times out or crashes must still count, or a failing provider is free. */
  it('counts the model call BEFORE making it', async () => {
    const h = harness({ generate: async () => actReply('a-eat') })
    await decideEvent(evt(), h.deps)
    expect(h.log.indexOf('noteLlmCall')).toBeLessThan(h.log.indexOf('generate'))
  })

  /**
   * E4. A body does one thing at a time.
   *
   * This test asserted the opposite until the rule changed: both acts were dispatched, so the Sim
   * was told to eat AND nap in one tick while `research.decision` named only the first. Dropping
   * the surplus from DISPATCH must not drop it from the RECORD — the raw response still carries
   * every call the model asked for, which is the only reason the cap is safe.
   */
  it('E4 — dispatches ONE act from a multi-act reply, and records the rest', async () => {
    const h = harness({
      generate: async () => replyOf({
        toolCalls: [
          { id: 't1', name: 'act', args: { action_id: 'a-eat' } },
          { id: 't2', name: 'act', args: { action_id: 'a-nap' } },
        ],
      }),
    })
    const r = await decideEvent(evt(), h.deps)

    expect(wire(r.body).tool_calls).toHaveLength(1)
    expect(kinds(h, 'tool_call')).toHaveLength(1)
    expect((kinds(h, 'tool_call')[0] as ToolCallRecord).toolCallId).toBe('t1')

    // The nap the Sim never took is still answerable from the record.
    const call = kinds(h, 'llm_call')[0] as unknown as { responseText: { body: string } | null }
    expect(call.responseText?.body).toContain('a-nap')
  })

  /**
   * D6: a tool-call reply has no `.text`, so recording `.text` alone stores null exactly when the
   * model chose to act — the most interesting output there is.
   */
  it('records the whole reply, not just its text', async () => {
    const h = harness({ generate: async () => actReply('a-eat') })
    await decideEvent(evt(), h.deps)
    const call = kinds(h, 'llm_call')[0] as unknown as { responseText: { body: string } | null }
    expect(call.responseText?.body).toContain('a-eat')
  })

  it('a text-only reply is a genuine noop and releases the lease', async () => {
    const h = harness({ generate: async () => replyOf({ text: 'Sul sul! Maybe later.' }) })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('noop')
    expect(wire(r.body).reply).toBe('Sul sul! Maybe later.')
    expect(decisionOf(h)?.outcome).toBe('noop')
    expect(h.log).toContain('releaseLease')
  })

  /* ─── F1 / D3: the hallucinated affordance ───────────────────────────────── */

  /**
   * The load-bearing case. `safeActCalls` drops an id that was never on the menu — recording the
   * result as a plain `noop` would file a real per-model failure mode under "chose to do nothing"
   * and make it permanently invisible.
   */
  it('rejected_action when the model names an id it was never offered', async () => {
    const h = harness({ generate: async () => actReply('a-teleport') })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('noop') // coarse on the wire...
    expect(decisionOf(h)?.outcome).toBe('rejected_action') // ...never in the record
    expect(decisionOf(h)?.usedLlm).toBe(true)
    expect(wire(r.body).tool_calls).toEqual([]) // and nothing is dispatched
    expect(kinds(h, 'tool_call')).toHaveLength(0)
    expect(h.index.size).toBe(0)
  })

  /**
   * F1, layer two. Enumeration surfaces cheat/debug interactions; `isBlocked` keeps them off the
   * menu, and naming one anyway must be refused rather than obeyed.
   */
  it('rejected_action when the model names a BLOCKED affordance, with no dispatch', async () => {
    const h = harness({ generate: async () => actReply('a-cheat') })
    const r = await decideEvent(evt({ available_actions: [EAT, CHEAT] }), h.deps)
    expect(decisionOf(h)?.outcome).toBe('rejected_action')
    expect(wire(r.body).tool_calls).toEqual([])
    expect(decisionOf(h)?.actionsBlocked).toBe(1)
  })

  it('a rejected reply is distinguishable from a silent one', async () => {
    const rejected = harness({ generate: async () => actReply('a-nope') })
    const silent = harness({ generate: async () => replyOf({ text: 'hmm' }) })
    await decideEvent(evt(), rejected.deps)
    await decideEvent(evt(), silent.deps)
    expect(decisionOf(rejected)?.outcome).toBe('rejected_action')
    expect(decisionOf(silent)?.outcome).toBe('noop')
  })

  /* ─── budget and lease ───────────────────────────────────────────────────── */

  it('over the call-rate cap, falls through to the drive survival floor — not a dead noop', async () => {
    // Drive demotion: out of model calls, the Sim still gets a deterministic need-satisfying act
    // instead of freezing until it starves. No lease taken, no model called.
    const h = harness({ llmCallsLastHour: async () => 40 })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('act_fast')
    expect(decisionOf(h)?.outcome).toBe('drive')
    expect(decisionOf(h)?.usedLlm).toBe(false)
    expect(h.log).not.toContain('acquireLease')
    expect(h.log).not.toContain('generate')
  })

  it('the per-Sim call-rate column is what the cap is read from', async () => {
    const h = harness({
      registerSim: async () => simCfg({ maxLlmCallsPerHour: 2 }),
      llmCallsLastHour: async () => 2,
    })
    await decideEvent(evt(), h.deps)
    // Cap hit via the per-Sim column → drive fallback, no model call.
    expect(decisionOf(h)?.outcome).toBe('drive')
    expect(decisionOf(h)?.usedLlm).toBe(false)
  })

  it('no_lease when a decision is already in flight', async () => {
    const h = harness({ acquireLease: async () => false })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('busy')
    expect(decisionOf(h)?.outcome).toBe('no_lease')
    expect(h.log).not.toContain('generate')
  })

  /* ─── D5: whose fault was it ─────────────────────────────────────────────── */

  it('a provider failure falls back to drive, keeps used_llm true, and blames the provider', async () => {
    const h = harness({
      generate: () => Promise.reject(new Error('502 upstream')),
    })
    const r = await decideEvent(evt(), h.deps)
    // The Sim stays alive: a dead provider degrades autonomy, it does not stop it.
    expect(wire(r.body).decision).toBe('act_fast')
    const d = decisionOf(h)
    expect(d?.outcome).toBe('drive')
    // Not false: an llm_call row for this decision exists, and a decision row claiming no model
    // was involved next to it would misattribute the cost.
    expect(d?.usedLlm).toBe(true)
    const call = kinds(h, 'llm_call')[0] as unknown as { outcome: string }
    expect(call.outcome).toBe('provider_error')
    expect(h.log).toContain('releaseLease')
  })

  /**
   * D5, the other half: a missing credential is OUR fault. Recording it as a provider error
   * corrupts the per-model reliability comparison the dataset exists to support — and writing an
   * `llm_call` row at all would inflate the call count the cost comparison is computed from.
   */
  it('a local fault writes NO llm_call row and does not claim the model was used', async () => {
    const h = harness({ providerCredential: async () => null })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('act_fast')
    const d = decisionOf(h)
    expect(d?.outcome).toBe('drive')
    expect(d?.usedLlm).toBe(false)
    expect(kinds(h, 'llm_call')).toHaveLength(0)
    expect(d?.error).toContain('prompt_build')
    expect(h.log).not.toContain('generate')
  })

  it('an unset model is a local fault too, not a provider one', async () => {
    const h = harness({ registerSim: async () => simCfg({ model: null }) })
    await decideEvent(evt(), h.deps)
    expect(kinds(h, 'llm_call')).toHaveLength(0)
    expect(decisionOf(h)?.usedLlm).toBe(false)
  })

  /**
   * The model WAS offered a ranked menu before the provider failed; the drive fallback must not
   * re-record `ranked: 0` over it, or the record loses the fact that the menus were comparable.
   */
  it('the fallback does not erase the ranked menu the model was shown', async () => {
    const h = harness({ generate: () => Promise.reject(new Error('boom')) })
    await decideEvent(evt(), h.deps)
    expect(decisionOf(h)?.actionsRanked).toBe(2)
  })
})

/* ─── parking the turn for the resume ──────────────────────────────────────── */

/**
 * An act is dispatched on one request and reported by the game on a LATER one (E3), so the second
 * half of the turn can only exist if the first half wrote down everything it will need. Until this
 * was wired up `lib/agent.ts` was fully implemented and fully dead: nothing called `parkTurn`, so
 * `takeParkedTurn` always found nothing, every act was a single blind step, and an action that came
 * back `gone` was indistinguishable to the model from one that succeeded.
 *
 * What is asserted here is therefore the CONTENTS of the parked row, not that a call happened. A
 * park that omits or defaults any one of these fields fails at resume time, in the mod, hours
 * later, and — because the resume's failure branches all end the turn quietly — leaves no record
 * saying so.
 */
function parkSpy(): {
  states: NewAgentState[]
  parkTurn: (state: NewAgentState) => Promise<boolean>
} {
  const states: NewAgentState[] = []
  return {
    states,
    parkTurn: async (state) => {
      states.push(state)
      return true
    },
  }
}

describe('parking the turn (the resume half of an act)', () => {
  it('parks everything the resume needs to make a REAL model call', async () => {
    const spy = parkSpy()
    const h = harness({ generate: async () => actReply('a-eat'), parkTurn: spy.parkTurn })
    const r = await decideEvent(evt(), h.deps)

    expect(wire(r.body).decision).toBe('act')
    expect(spy.states).toHaveLength(1)
    const s = spy.states[0]!

    // The join key. The mod echoes `event_id` back as `request_id`, and it is the ONLY thing the
    // deferred result carries — park it under anything else and the row is unreachable.
    expect(s.requestId).toBe('e1')
    expect(s.scope).toEqual({ playerId: 'p1', simId: 's1' })
    // Attribution: the resumed call belongs to the event that caused it, not to a chat turn.
    expect(s.trigger).toBe('social_incoming')

    // Enough to actually reach a provider again. A resume missing any of these ends the turn in
    // the "no credential or no model configured" branch, which writes no llm_call row at all.
    expect(s.provider).toBe('openrouter')
    expect(s.model).toBe('test/model')
    expect(s.maxTokens).toBe(512)
    expect(s.leaseTtlSeconds).toBe(120)

    // Enough to say something meaningful about what happened.
    expect(s.system).toContain('CHARACTER SHEET')
    expect(s.menuText).toContain('[a-eat]')
    expect(s.messages).toEqual([{ role: 'user', content: '(react to the event above)' }])

    // The dispatched calls, keyed by the PROVIDER's tool-call id — that is what the mod keys its
    // `results` map by, so it is what joins a reported outcome back to the action that caused it.
    expect(s.pendingToolCalls?.[0]?.id).toBe('t1')
    expect(s.pendingToolCalls?.[0]?.args).toEqual({ action_id: 'a-eat' })

    // First hop, so the resume's loop bound starts counting from a known floor.
    expect(s.hop).toBe(0)
  })

  /**
   * FOOTGUN 1, and the reason this is its own test. `agentStateSchema.credentialKey` DEFAULTS to
   * `OPENROUTER_API_KEY`. Omit it here and a Groq Sim parks the OpenRouter key name, the resume
   * looks up a credential that does not exist for it, and the "no credential" branch ends the turn
   * silently — writing no `llm_call` row and no error. Every act by a non-OpenRouter Sim would
   * lose its second half, invisibly, and only for the providers nobody develops against.
   */
  it('parks the SIM\'S credential key, not the schema default', async () => {
    const spy = parkSpy()
    const h = harness({
      registerSim: async () => simCfg({ provider: 'groq', model: 'llama-3.3-70b' }),
      generate: async () => actReply('a-eat'),
      parkTurn: spy.parkTurn,
    })
    await decideEvent(evt(), h.deps)

    expect(spy.states[0]?.credentialKey).toBe('GROQ_API_KEY')
    expect(spy.states[0]?.provider).toBe('groq')
    // The key the DECISION resolved is the key the RESUME must use; a divergence between the two
    // halves of one turn is exactly the silent failure above.
    expect(spy.states[0]?.credentialKey).toBe(credentialKeyFor('groq', null))
  })

  it('honours an explicit credential_key override on the parked state too', async () => {
    const spy = parkSpy()
    const h = harness({
      registerSim: async () => simCfg({ provider: 'groq', params: { credential_key: 'MY_KEY' } }),
      generate: async () => actReply('a-eat'),
      parkTurn: spy.parkTurn,
    })
    await decideEvent(evt(), h.deps)
    expect(spy.states[0]?.credentialKey).toBe('MY_KEY')
  })

  /**
   * F1 keeps its authority only if the resume checks against the menu the model was ACTUALLY
   * shown. Parking the raw `available_actions` instead would hand the resumed reply a gate that
   * accepts the cheat interaction `isBlocked` withheld on the way in.
   */
  it('parks the RANKED menu, so the safety gate survives into the resume', async () => {
    const spy = parkSpy()
    const h = harness({ generate: async () => actReply('a-eat'), parkTurn: spy.parkTurn })
    await decideEvent(evt({ available_actions: [EAT, NAP, CHEAT] }), h.deps)

    const ids = spy.states[0]?.menu?.map((a) => a.id)
    expect(ids).toContain('a-eat')
    expect(ids).not.toContain('a-cheat')
  })

  /**
   * FOOTGUN 3. The game can report the result faster than a fire-and-forget write commits, and a
   * resume that finds no row has lost the turn — the failure mode the park exists to prevent,
   * reintroduced by an un-awaited promise.
   */
  it('parks BEFORE it answers, so a fast result cannot beat the row into the table', async () => {
    const order: string[] = []
    const h = harness({
      generate: async () => actReply('a-eat'),
      parkTurn: async () => {
        // A real INSERT settles on a MACROtask, not a microtask. The distinction is the whole
        // test: an un-awaited park still wins a microtask race by luck, because the rest of the
        // decision path awaits enough times to let it finish. Against real I/O it would not.
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push('parked')
        return true
      },
    })
    await decideEvent(evt(), h.deps)
    order.push('responded')
    expect(order).toEqual(['parked', 'responded'])
  })

  /**
   * FOOTGUN 4. By the time parking runs the Sim is already committed to acting — the response IS
   * the dispatch. Letting a storage fault escape would rewrite a successful act into a recorded
   * `error`, and the mod raises inside the game tick on any non-2xx, so a Postgres hiccup would
   * surface as a visible game fault.
   */
  it('still returns the act when parking THROWS, and records the failure', async () => {
    const h = harness({
      generate: async () => actReply('a-eat'),
      parkTurn: () => Promise.reject(new Error('pending table gone')),
    })
    const r = await decideEvent(evt(), h.deps)

    expect(r.status).toBe(200)
    expect(wire(r.body).decision).toBe('act')
    expect(wire(r.body).tool_calls[0]?.args).toEqual({ action_id: 'a-eat' })
    const d = decisionOf(h)
    expect(d?.outcome).toBe('act')
    expect(d?.usedLlm).toBe(true)
    // Degraded to one blind step, so it must be visible — otherwise a turn that lost its second
    // half is indistinguishable from a model that had nothing more to say.
    expect(d?.error).toContain('park_turn')
    expect(d?.error).toContain('pending table gone')
    // FOOTGUN 5: /v1/tools/result owns the lease from here, park or no park.
    expect(h.log).not.toContain('releaseLease')
  })

  it('records a refused park too, not just a thrown one', async () => {
    const h = harness({ generate: async () => actReply('a-eat'), parkTurn: async () => false })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('act')
    expect(decisionOf(h)?.error).toContain('park_turn')
  })

  /**
   * The drive layer has no conversation to resume: no system prompt, no transcript, and no model
   * behind it. Parking one would spend a row and a resume — a real model call, billed — on a turn
   * that was chosen precisely because it costs nothing.
   */
  it('the drive path acts WITHOUT parking, because it has nothing to resume', async () => {
    const spy = parkSpy()
    const h = harness({ parkTurn: spy.parkTurn })
    const r = await decideEvent(evt({ type: 'heartbeat' }), h.deps)

    expect(wire(r.body).decision).toBe('act_fast')
    expect(wire(r.body).tool_calls).toHaveLength(1)
    expect(spy.states).toHaveLength(0)
    expect(h.log).not.toContain('parkTurn')
  })

  /** Nothing was dispatched, so there is no outcome to come back and react to. */
  it.each([
    ['a text-only reply', 'noop', { generate: async () => replyOf({ text: 'just thinking.' }) }],
    ['a rejected action', 'noop', { generate: async () => actReply('a-teleport') }],
  ])('does not park %s', async (_label, decision, over) => {
    const h = harness(over as Partial<DecidePorts>)
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe(decision)
    expect(h.log).not.toContain('parkTurn')
  })

  /** The LLM→drive fallback ends up on the free path, which parks nothing. */
  it('does not park the drive fallback taken after a provider failure', async () => {
    const h = harness({ generate: () => Promise.reject(new Error('502 upstream')) })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('act_fast')
    expect(h.log).not.toContain('parkTurn')
  })

  /** B1: a recorder that explodes must not change what gets parked, or whether. */
  it('parks identically under a hostile recorder', async () => {
    const spy = parkSpy()
    const h = harness(
      { generate: async () => actReply('a-eat'), parkTurn: spy.parkTurn },
      { recorder: new HostileRecorder() },
    )
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('act')
    expect(spy.states).toHaveLength(1)
    expect(spy.states[0]?.requestId).toBe('e1')
  })
})

/* ─── D4: a crash is an outcome ────────────────────────────────────────────── */

describe('D4 — errors', () => {
  it('records error and still answers when a gate throws', async () => {
    const h = harness({ claim: () => Promise.reject(new Error('database gone')) })
    const r = await decideEvent(evt(), h.deps)
    // 200, not 500: the mod turns any non-2xx into a raised exception inside the game's tick, so
    // a server fault would become a visible game fault. The failure is in the record instead.
    expect(r.status).toBe(200)
    expect(wire(r.body).decision).toBe('error')
    const d = decisionOf(h)
    expect(d?.outcome).toBe('error')
    expect(d?.error).toContain('database gone')
  })

  it('still records exactly one decision when a late write throws', async () => {
    const h = harness({
      generate: async () => replyOf({ text: 'hi' }),
      noteDecision: () => Promise.reject(new Error('late failure')),
    })
    await decideEvent(evt(), h.deps)
    expect(kinds(h, 'decision')).toHaveLength(1)
    expect(decisionOf(h)?.outcome).toBe('error')
  })
})

/* ─── B1: recording may never change a decision ────────────────────────────── */

describe('B1 — recording is inert on failure', () => {
  /**
   * The worst defect found in the original: a provider returned a float cost, record construction
   * threw inside the decision's try, it was caught as a PROVIDER failure, the Sim was rerouted to
   * the drive layer, and the record then claimed `used_llm: false`. Recording was rewriting the
   * experiment it exists to observe.
   */
  it('a recorder that throws on every call cannot change the decision', async () => {
    const good = harness({ generate: async () => actReply('a-eat') })
    const hostile = harness(
      { generate: async () => actReply('a-eat') },
      { recorder: new HostileRecorder() },
    )
    const a = await decideEvent(evt(), good.deps)
    const b = await decideEvent(evt(), hostile.deps)

    expect(wire(b.body).decision).toBe('act')
    expect(wire(b.body)).toEqual(wire(a.body))
    // Specifically NOT rerouted to the drive layer by the recording failure.
    expect(wire(b.body).provider).toBe('openrouter')
    expect(hostile.log).not.toContain('releaseLease')
  })

  it('survives a reply that cannot be serialised', async () => {
    // Circular, and carrying a non-finite number: valid JS, invalid JSON, rejected by jsonb (B4).
    const circular: Record<string, unknown> = { action_id: 'a-eat', score: Number.NaN }
    circular['self'] = circular
    const h = harness({
      generate: async () => replyOf({ toolCalls: [{ id: 't1', name: 'act', args: circular }] }),
    })
    const r = await decideEvent(evt(), h.deps)
    expect(wire(r.body).decision).toBe('act')
    expect(decisionOf(h)?.outcome).toBe('act')
  })

  it('a hostile recorder still produces a decision for a gated event', async () => {
    const h = harness({}, { recorder: new HostileRecorder() })
    const r = await decideEvent(evt({ game_speed: 4 }), h.deps)
    expect(wire(r.body).decision).toBe('noop')
  })
})

/* ─── the prompt ───────────────────────────────────────────────────────────── */


/* ─── against a real Postgres ──────────────────────────────────────────────── */

/**
 * The gates whose correctness IS the SQL. `defaultPorts` is deliberately not used: it reaches
 * `lib/auth.ts` through the `@/` alias, which only the Next build resolves, and tenancy has its
 * own tests. Everything else below is the real statement against a real database.
 */
const url = testDbUrl()
const describeDb = url ? describe : describe.skip

describeDb('decision path (postgres)', () => {
  // This suite had NO cleanup, so `soul-test` and `soul-test-2` accumulated in `sim.config` and
  // then showed up in the control plane as Sims nobody created. They are fixed ids rather than
  // per-run ones because the assertions read them back by name, so deleting them afterwards is
  // the whole defence.
  afterAll(async () => {
    const { db } = await import('../../../../packages/db/index')
    const { sql } = await import('drizzle-orm')
    await db.execute(sql`DELETE FROM sim.config WHERE player_id LIKE 'soul-test%'`)
  })

  it('configureSim CANNOT write the soul — it is the agent\'s, and this route no longer accepts it', async () => {
    const control = await import('../control')
    const { db } = await import('../../../../packages/db/index')
    const scope = { playerId: 'soul-test', simId: 's1' }

    await control.registerSim(db, scope)
    // The type no longer permits profile/goals; the route rejects them (z.strictObject). This pins
    // that the human configuration path leaves the soul alone even when a model is set.
    await control.configureSim(db, scope, { model: 'anthropic/claude', provider: 'openrouter' })

    const saved = (await control.listSims(db)).find((c) => c.playerId === 'soul-test')
    expect(saved?.soul).toBeNull()
  })
})


/* ─── tempo ────────────────────────────────────────────────────────────────── */

describe('minResponseIntervalS — the Sim\'s tempo', () => {
  const paced = (secs: number | null, since: number | null): Harness =>
    harness(
      {
        registerSim: async () => simCfg({ minResponseIntervalS: secs }),
        secondsSinceLastDecision: async () => since
      },
    )

  it('drops an event inside the interval WITHOUT recording it', async () => {
    const h = paced(30, 5)
    const r = await decideEvent(evt(), h.deps)

    expect(wire(r.body).decision).toBe('noop')
    // The whole point: a throttled event the Sim never saw leaves NO row — not in the record and
    // not in the Sim's memory. Nothing spent, nothing dispatched, nothing written.
    expect(decisionOf(h)).toBeUndefined()
    expect(h.log).not.toContain('generate')
    expect(wire(r.body).tool_calls).toEqual([])
  })

  it('lets an event through once the interval has passed', async () => {
    const h = paced(30, 31)
    await decideEvent(evt(), h.deps)

    expect(h.log).toContain('generate') // interval passed → the event is processed
  })

  it('never throttles a Sim that has not acted yet', async () => {
    // `null` means no decision has ever been recorded. Treating that as "0 seconds ago" would
    // wedge a brand-new Sim for its first interval, and the very first event is the one that
    // registers it.
    const h = paced(30, null)
    await decideEvent(evt(), h.deps)

    expect(h.log).toContain('generate')
  })

  it('is off when unset', async () => {
    const h = paced(null, 0)
    await decideEvent(evt(), h.deps)

    expect(h.log).toContain('generate')
    expect(h.log).not.toContain('secondsSinceLastDecision')
  })

  /**
   * Ordering. The throttle must sit ABOVE the dedupe claim, which WRITES.
   *
   * A throttled event is one the Sim was too busy to notice. Burning its dedupe key would mean
   * the next real occurrence of the same thing — arriving after the interval, when the Sim could
   * finally have reacted — is swallowed as a duplicate of an event that never produced anything.
   */
  it('does not record OR claim a throttled event — it is dropped above the recorder', async () => {
    const h = paced(30, 5)
    await decideEvent(evt(), h.deps)

    expect(h.log).toContain('secondsSinceLastDecision')
    expect(h.log).not.toContain('claim') // no dedupe claim burned
    expect(decisionOf(h)).toBeUndefined() // and no row written
  })

  it('throttles the drive layer too, not just paid calls', async () => {
    // Tempo is about how often the Sim RESPONDS. A drive act is a response; pacing only the
    // model path would leave a Sim visibly twitching for free.
    const h = paced(30, 5)
    const r = await decideEvent(evt({ type: 'queue_idle' }), h.deps)

    expect(decisionOf(h)).toBeUndefined() // drive path throttled too, and unrecorded
    expect(wire(r.body).tool_calls).toEqual([])
  })
})

describe('heartbeat backstop (per-Sim idle gate)', () => {
  const hb = (intervalS: number | null, since: number | null) =>
    harness({
      registerSim: async () => simCfg({ heartbeatIntervalS: intervalS }),
      secondsSinceLastDecision: async () => since,
    })

  it('drops a heartbeat that arrives while the Sim was recently active, unrecorded', async () => {
    const h = hb(300, 100) // poked 100s after the last response, but the interval is 300s
    const r = await decideEvent(evt({ type: 'heartbeat' }), h.deps)
    expect(wire(r.body).decision).toBe('noop')
    expect(decisionOf(h)).toBeUndefined() // idle-gated → nothing written
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('begin')
  })

  it('lets a heartbeat through once the Sim has been idle for the interval', async () => {
    const h = hb(300, 400)
    await decideEvent(evt({ type: 'heartbeat' }), h.deps)
    expect(decisionOf(h)).toBeDefined() // idle long enough → processed and recorded
  })

  it('only gates heartbeats — an ordinary event is unaffected by the heartbeat interval', async () => {
    const h = hb(300, 5) // interval 300s, only 5s since last — but this is NOT a heartbeat
    await decideEvent(evt({ type: 'social_incoming' }), h.deps)
    expect(decisionOf(h)).toBeDefined() // ordinary event unaffected by the heartbeat interval
  })

  it('is off when the interval is unset', async () => {
    const h = hb(null, 0)
    await decideEvent(evt({ type: 'heartbeat' }), h.deps)
    expect(decisionOf(h)).toBeDefined()
  })
})

/* ─── the reflection ───────────────────────────────────────────────────────── */

const WEEK = 2_160_000 * 7

/** A heartbeat carrying an absolute tick count, which is what the sim week is derived from. */
const beat = (ticks: number, simContext?: Record<string, unknown>) =>
  evt({
    type: 'heartbeat',
    game_time: { sim_day: 3, sim_hour: 9, abs_ticks: ticks, save_gen: 1 },
    ...(simContext ? { sim_context: simContext } : {}),
  })

describe('reflection', () => {
  it('a Sim seen for the first time is SEEDED, and does not reflect', async () => {
    // A soul written about a life that has not happened is the model inventing a person.
    const seeded: number[] = []
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: null }),
      seedSoulWeek: async (_s: unknown, w: number) => { seeded.push(w) },
    })
    const r = await decideEvent(beat(WEEK * 5 + 10), h.deps)
    expect(seeded).toEqual([5])
    expect(wire(r.body).decision).not.toBe('reflect')
    expect(h.log).not.toContain('generate')
  })

  it('writes the week\'s memory in parallel with the soul, independently', async () => {
    const memories: { kind: string; body: string }[] = []
    let soulWritten = ''
    let calls = 0
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, model: 'anthropic/claude' }),
      writeMemory: async (_s: unknown, m: { kind: string; body: string }) => { memories.push(m) },
      writeSoul: async (_s: unknown, soul: string) => { soulWritten = soul },
      generate: async () => { calls += 1; return { text: calls === 1 ? 'I am who I am.' : 'This week I moved house.', meta: {} } },
    } as never)
    await decideEvent(beat(WEEK * 5, { age: 'Age.ADULT' }), h.deps)
    expect(calls).toBe(2) // two calls: soul + weekly memory
    expect(memories.map((m) => m.kind)).toContain('weekly')
    expect(soulWritten).not.toBe('') // both landed
  })

  it('reflects on the WHOLE WEEK since it last reflected, not the 24-slot window', async () => {
    // The soul is not memory — the events are. The reflection looks back over everything lived
    // since the last reflection and decides if any of it changes who the Sim is, so it must pull
    // the week, not the last 24. Lower bound = start of the last reflected week (soulWeek * ticks).
    let opts: { sinceAbsTicks?: number | null; limit?: number } = {}
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, model: 'anthropic/claude' }),
      recentLife: async (_s: unknown, o: { sinceAbsTicks?: number | null; limit?: number }) => { opts = o; return [] },
      generate: async () => ({ text: 'unchanged.', meta: {} }),
    } as never)
    await decideEvent(beat(WEEK * 5 + 100), h.deps)
    expect(opts.sinceAbsTicks).toBe(WEEK * 4)   // since the last week it reflected on
    expect(opts.limit).toBeGreaterThan(24)      // a week, not the ordinary window
  })

  it('reflects on WHAT IT LIVED — the model sees recent life and the character sheet, not just its old soul', async () => {
    // The bug this guards: reflect() was called with only the prior soul text, so a "weekly
    // reflection" could paraphrase itself and consolidate nothing. It is the one bridge from the
    // 24-slot working memory into the durable soul; blindfolding it is why the Sim had no memory.
    let seenSystem = ''
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, model: 'anthropic/claude' }),
      recentLife: async () => [
        { action: 'Argue With Neighbour', reason: 'wanted to argue, they took the parking spot',
          status: null, causedBy: null, simDay: 3, simHour: 9 } as never,
      ],
      generate: async (_p: unknown, req: { system: string }) => { seenSystem = req.system; return { text: 'I hold grudges.', meta: {} } },
    } as never)
    await decideEvent(beat(WEEK * 5), h.deps)
    expect(h.log).toContain('recentLife')
    // The narrated render shows the Sim's own line, not the mechanical affordance label.
    expect(seenSystem).toContain('wanted to argue, they took the parking spot')
    expect(seenSystem).toContain('CHARACTER SHEET')       // and who it is
  })

  it('reflects once the sim week advances, writing the soul', async () => {
    const written: string[] = []
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4 }),
      writeSoul: async (_s: unknown, soul: string) => { written.push(soul) },
      generate: async () => ({ text: 'I keep starting things.\nI mean to finish one.', meta: {} }),
    } as never)
    await decideEvent(beat(WEEK * 5), h.deps)
    expect(written).toHaveLength(1)
    expect(written[0]).toContain('starting things')
  })

  it('does NOT reflect twice in the same week', async () => {
    const h = harness({ registerSim: async () => simCfg({ soulWeek: 5 }) })
    const r = await decideEvent(beat(WEEK * 5 + 999), h.deps)
    expect(wire(r.body).decision).not.toBe('reflect')
    expect(h.log).not.toContain('generate')
  })

  it('loses the race rather than paying twice when the claim is already taken', async () => {
    // Two heartbeats for the same Sim in the same week is routine — the mod fans out on a timer.
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4 }),
      claimSoulWeek: async () => false,
    })
    await decideEvent(beat(WEEK * 5), h.deps)
    expect(h.log).not.toContain('generate')
  })

  it('never reflects on a non-heartbeat event, however overdue', async () => {
    const h = harness({ registerSim: async () => simCfg({ soulWeek: 0 }) })
    await decideEvent(evt({ game_time: { sim_day: 3, sim_hour: 9, abs_ticks: WEEK * 99, save_gen: 1 } }), h.deps)
    expect(h.log).not.toContain('claimSoulWeek')
  })

  it('an empty answer erases nothing — weeks of accumulation are not thrown away', async () => {
    const written: unknown[] = []
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, soul: 'Something hard-won.' }),
      writeSoul: async (_s: unknown, soul: string) => { written.push(soul) },
      generate: async () => ({ text: '   ', meta: {} }),
    } as never)
    await decideEvent(beat(WEEK * 5), h.deps)
    expect(written).toEqual([])
  })
})



describe('reflection — setting an aspiration (a game write, no table)', () => {
  const ctxWithOptions = (activeName?: string, age = 'Age.TEEN') => ({
    sim_name: 'Bella', age,
    ...(activeName ? { aspiration: { name: activeName } } : {}),
    aspiration_options: [
      { aspiration: 'AspirationTrack_Author', label: 'Bestselling Author', category: 'Creativity' },
      { aspiration: 'AspirationTrack_Fortune', label: 'Fabulously Wealthy', category: 'Fortune' },
    ],
  })

  it('forwards the chosen set_aspiration tool call to the mod, and writes no goal table', async () => {
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, model: 'anthropic/claude' }),
      generate: async () => ({
        text: 'I want more than this street.',
        toolCalls: [{ id: 'x', name: 'set_aspiration', args: { aspiration: 'AspirationTrack_Author' } }],
        meta: {},
      }),
    } as never)
    const r = await decideEvent(beat(WEEK * 5, ctxWithOptions()), h.deps)
    const calls = wire(r.body).tool_calls
    // The mod receives the write to perform — the server never touches the game itself.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.name).toBe('set_aspiration')
    expect(calls[0]?.args).toEqual({ aspiration: 'AspirationTrack_Author' })
    // No goal store exists any more; nothing is written but the soul.
    expect(h.log).not.toContain('addGoal')
  })

  it('does not offer the tool at all once the Sim has an active aspiration', async () => {
    let tools: unknown
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, model: 'anthropic/claude', aspirationSet: false }),
      generate: async (_p: unknown, req: { tools?: unknown }) => { tools = req.tools; return { text: 'x', toolCalls: [], meta: {} } },
    } as never)
    // An active aspiration means it was already chosen — set-once, never re-offered.
    await decideEvent(beat(WEEK * 5, ctxWithOptions('Bestselling Author', 'Age.TEEN')), h.deps)
    expect(tools).toBeUndefined()
  })

  it('does NOT offer the tool before teen — aspiration is set once, at child→teen', async () => {
    let tools: unknown
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, model: 'anthropic/claude', aspirationSet: false }),
      generate: async (_p: unknown, req: { tools?: unknown }) => { tools = req.tools; return { text: 'x', toolCalls: [], meta: {} } },
    } as never)
    await decideEvent(beat(WEEK * 5, ctxWithOptions(undefined, 'Age.CHILD')), h.deps)
    expect(tools).toBeUndefined() // a child is not offered an aspiration
  })

  it('does NOT offer the tool once the aspiration is already set', async () => {
    let tools: unknown
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, model: 'anthropic/claude', aspirationSet: true }),
      generate: async (_p: unknown, req: { tools?: unknown }) => { tools = req.tools; return { text: 'x', toolCalls: [], meta: {} } },
    } as never)
    await decideEvent(beat(WEEK * 5, ctxWithOptions(undefined, 'Age.TEEN')), h.deps)
    expect(tools).toBeUndefined() // set once, never again
  })

  it('marks the aspiration set once the teen chooses one', async () => {
    let marked = false
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, model: 'anthropic/claude', aspirationSet: false }),
      markAspirationSet: async () => { marked = true },
      generate: async () => ({ text: 'I want to write.', toolCalls: [{ id: 'x', name: 'set_aspiration', args: { aspiration: 'AspirationTrack_Author' } }], meta: {} }),
    } as never)
    await decideEvent(beat(WEEK * 5, ctxWithOptions(undefined, 'Age.TEEN')), h.deps)
    expect(marked).toBe(true)
  })

  it('ignores a set_aspiration for an option that was not offered', async () => {
    const h = harness({
      registerSim: async () => simCfg({ soulWeek: 4, model: 'anthropic/claude' }),
      generate: async () => ({
        text: 'x',
        toolCalls: [{ id: 'x', name: 'set_aspiration', args: { aspiration: 'AspirationTrack_MadeUp' } }],
        meta: {},
      }),
    } as never)
    const r = await decideEvent(beat(WEEK * 5, ctxWithOptions()), h.deps)
    expect(wire(r.body).tool_calls).toHaveLength(0) // invalid pick dropped
  })
})

describe('stage memory — the duration gate (measured from our own abs_ticks)', () => {
  const DAY = 2_160_000
  const aged = (fromOrd: number, toAge: string, startTicks: number | null, nowTicks: number) => {
    const writes: { kind: string; stage: string }[] = []
    let claimed = -1
    const h = harness({
      registerSim: async () => simCfg({ model: 'anthropic/claude', memoryStage: fromOrd, stageStartTicks: startTicks }),
      claimMemoryStage: async (_s: unknown, o: number) => { claimed = o; return true },
      writeMemory: async (_s: unknown, m: { kind: string; stage: string }) => { writes.push(m) },
      generate: async () => ({ text: 'it happened.', meta: {} }),
    } as never)
    return { h, writes, claimedOrd: () => claimed, run: () =>
      decideEvent(beat(nowTicks, { age: toAge }), h.deps) }
  }

  it('a stage of ONE day or less produces NO memory', async () => {
    // Newborn (1 day) → toddler-ish. Span half a day → below the floor.
    const t = aged(0, 'Age.TODDLER', 1_000_000, 1_000_000 + DAY / 2)
    await t.run()
    expect(t.writes).toEqual([]) // gated: nothing written
    expect(t.claimedOrd()).toBe(1) // but the pointer advanced
  })

  it('a reload rewind (negative span) produces NO memory', async () => {
    // stageStartTicks in the future relative to now → garbage span → skip.
    const t = aged(2, 'Age.TEEN', 100 * DAY, 100 * DAY - 5 * DAY)
    await t.run()
    expect(t.writes).toEqual([])
  })

  it('a skipped, non-contiguous age-up produces NO memory — we cannot summarise an unwitnessed life', async () => {
    // memoryStage=0 (infant), jumps straight to teen (ord 3). Not oldOrd+1 → skip.
    const t = aged(0, 'Age.TEEN', 1_000_000, 1_000_000 + 40 * DAY)
    await t.run()
    expect(t.writes).toEqual([])
    expect(t.claimedOrd()).toBe(3) // pointer still advances to where the game says
  })

  it('an unknown start tick produces NO memory rather than treating it as zero', async () => {
    const t = aged(2, 'Age.TEEN', null, 100 * DAY)
    await t.run()
    expect(t.writes).toEqual([])
  })

  it('a short but real stage (1 < days < 7) writes ONE stage summary and no weekly', async () => {
    const t = aged(1, 'Age.CHILD', 10 * DAY, 13 * DAY) // 3 days
    await t.run()
    expect(t.writes.map((w) => w.kind)).toEqual(['stage'])
    expect(t.writes[0]?.stage).toBe('toddler') // the stage it LEFT
  })

  it('a full stage (>= 7 days) writes the final weekly THEN the stage summary', async () => {
    const t = aged(2, 'Age.TEEN', 10 * DAY, 24 * DAY) // 14 days
    await t.run()
    expect(t.writes.map((w) => w.kind)).toEqual(['weekly', 'stage'])
    expect(t.writes[1]?.stage).toBe('child')
  })
})

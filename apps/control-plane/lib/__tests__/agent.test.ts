/**
 * Tests for the agent loop — the resume half of an LLM-driven action.
 *
 * What is under test is mostly NOT "does it produce a nice reply". It is the accounting and the
 * safety gate, because those are what the port is at risk of losing (docs/PORTING.md §A4, §F1):
 *
 *   - the resume is a REAL model call, so it must be counted once and recorded against the SAME
 *     decision that dispatched the action. The Python counted zero, which under-reported spend by
 *     roughly half on the act path and let the per-hour cap be exceeded silently;
 *   - `safeActCalls` must gate the RESUMED reply exactly as it gates the first one — a resumed
 *     model hallucinates action ids just as readily;
 *   - the lease must be renewed while the loop runs and released when it stops, or a Sim is wedged
 *     at `no_lease` for a full TTL after every chained action.
 *
 * Everything is driven through `ResumePorts` with fakes, because a chained tool call, a
 * hallucinated affordance and a provider timeout are precisely the states you cannot provoke on
 * demand against a running game.
 */
import { describe, expect, it } from 'vitest'

import {
  agentStateSchema,
  parseAgentState,
  resumeTurn,
  type AgentState,
  type ResumeDeps,
  type ResumePorts,
} from '../agent'
import type { CallMeta, GenerateResult } from '../llm'
import type { LlmCallRecord, ResearchRecord, ToolCallRecord } from '../recording/models'
import { DecisionTrace, TraceIndex } from '../recording/trace'
import type { Recorder } from '../recording/writer'

/* ─── fakes ────────────────────────────────────────────────────────────────── */

class FakeRecorder implements Recorder {
  stats() {
    return { queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
             running: false, startError: null }
  }
  readonly enabled = true
  readonly records: ResearchRecord[] = []
  emit(record: ResearchRecord): void {
    this.records.push(record)
  }
  async start(): Promise<void> {}
  async close(): Promise<void> {}
}

/** B1: a recorder that throws on every call must be indistinguishable from a working one. */
class HostileRecorder implements Recorder {
  stats() {
    return { queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
             running: false, startError: null }
  }
  readonly enabled = true
  emit(): never {
    throw new Error('sink exploded')
  }
  async start(): Promise<void> {}
  async close(): Promise<void> {}
}

const META: CallMeta = {
  provider: 'openrouter',
  model: 'test/model',
  generationId: 'gen-resume',
  finishReason: 'stop',
  latencyMs: 9,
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

const textReply = (text: string): GenerateResult => replyOf({ text })

const actReply = (actionId: string, callId = 't2'): GenerateResult =>
  replyOf({ toolCalls: [{ id: callId, name: 'act', args: { action_id: actionId } }] })

const EAT = {
  id: 'a-eat', label: 'Eat Leftovers', target: 'Fridge',
  category: 'object', commodities: ['hunger'], social: false,
}
const NAP = {
  id: 'a-nap', label: 'Nap', target: 'Bed',
  category: 'object', commodities: ['energy'], social: false,
}

/** A turn parked by the decision path after dispatching `act(a-eat)` as tool call `t1`. */
const parked = (over: Partial<AgentState> = {}): AgentState =>
  agentStateSchema.parse({
    requestId: 'e1',
    scope: { playerId: 'p1', simId: 's1' },
    trigger: 'social_incoming',
    provider: 'openrouter',
    model: 'test/model',
    credentialKey: 'OPENROUTER_API_KEY',
    maxTokens: 512,
    leaseTtlSeconds: 120,
    menu: [EAT, NAP],
    menuText: '=== WHAT YOU CAN DO RIGHT NOW ===\n[a-eat] Eat Leftovers',
    system: 'you are a Sim',
    messages: [{ role: 'user', content: '(react to the event above)' }],
    pendingToolCalls: [{ id: 't1', name: 'act', args: { action_id: 'a-eat' } }],
    hop: 0,
    ...over,
  })

interface Harness {
  deps: ResumeDeps
  recorder: FakeRecorder
  index: TraceIndex
  /** Every port call, in order — so ordering invariants (A4) are directly assertable. */
  log: string[]
  /** What `park()` was last handed; `null` if the turn never re-parked. */
  reparked: AgentState | null
  /** The system prompt and messages the model was actually called with. */
  calls: { system: string; messages: { role: string; content: string }[] }[]
  /** The decision the dispatch was recorded under, for A4's attribution assertion. */
  decisionUid: string
}

function harness(
  over: Partial<ResumePorts> = {},
  extra: Partial<ResumeDeps> & { recorder?: Recorder } = {},
): Harness {
  const log: string[] = []
  const calls: Harness['calls'] = []
  const state: { reparked: AgentState | null } = { reparked: null }

  const base: Record<string, unknown> = {
    takeParked: async () => parked(),
    park: async (s: AgentState) => {
      state.reparked = s
      return true
    },
    providerCredential: async () => 'sk-test',
    noteLlmCall: async () => {},
    renewLease: async () => {},
    releaseLease: async () => {},
    generate: async (_cfg: unknown, opts: { system: string; messages: never[] }) => {
      calls.push({ system: opts.system, messages: opts.messages })
      return textReply('Sul sul! That sandwich was worth it.')
    },
  }

  // Ports are wrapped structurally rather than one by one, so adding a port to the interface
  // cannot silently drop it out of the call log the ordering assertions read.
  const merged: Record<string, unknown> = { ...base, ...(over as Record<string, unknown>) }
  const ports: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(merged)) {
    const fn = v as (...a: never[]) => unknown
    ports[k] = (...a: unknown[]): unknown => {
      log.push(k)
      return fn(...(a as never[]))
    }
  }

  const recorder = (extra.recorder ?? new FakeRecorder()) as FakeRecorder
  const index = new TraceIndex()

  // Seed the correlation index the way lib/decide.ts does on dispatch (E3): a real DecisionTrace,
  // so the resume's records must resolve back to a decision that genuinely exists.
  const trace = new DecisionTrace(recorder, {
    event_id: 'e1',
    type: 'social_incoming',
    scope: { player_id: 'p1', sim_id: 's1' },
    game_time: { sim_day: 3, sim_hour: 9 },
  })
  index.put('e1', trace, [{ id: 't1', name: 'act', args: { action_id: 'a-eat' } }])

  const restExtra: Partial<ResumeDeps> = {}
  if (extra.recordPrompts !== undefined) restExtra.recordPrompts = extra.recordPrompts
  if (extra.maxHops !== undefined) restExtra.maxHops = extra.maxHops

  return {
    recorder,
    index,
    log,
    calls,
    decisionUid: trace.decisionUid,
    get reparked(): AgentState | null {
      return state.reparked
    },
    deps: {
      ports: ports as unknown as ResumePorts,
      recorder,
      traceIndex: index,
      ...restExtra,
    },
  }
}

const kinds = (h: Harness, kind: string): ResearchRecord[] =>
  h.recorder.records.filter((r) => r.kind === kind)

const llmCalls = (h: Harness): LlmCallRecord[] => kinds(h, 'llm_call') as LlmCallRecord[]
const toolCalls = (h: Harness): ToolCallRecord[] => kinds(h, 'tool_call') as ToolCallRecord[]

/** The mod's real result vocabulary — there is no `ok` key anywhere in it (E1). */
const ACTED = { t1: { status: 'acted' } }

/* ─── parked-state plumbing ────────────────────────────────────────────────── */

describe('parked state', () => {
  it('round-trips through JSON', () => {
    const state = parked()
    const back = parseAgentState(JSON.stringify(state))
    expect(back).toEqual(state)
  })

  it('survives a row this build did not write, so a deploy mid-turn is not a crash', () => {
    // Only request_id and scope are load-bearing; everything else defaults.
    const legacy = parseAgentState('{"requestId":"e9","scope":{"playerId":"p","simId":"s"}}')
    expect(legacy?.requestId).toBe('e9')
    expect(legacy?.menu).toEqual([])
    expect(legacy?.hop).toBe(0)
  })

  it('treats unparseable or absent state as "nothing parked", never as an error', () => {
    expect(parseAgentState('not json')).toBeNull()
    expect(parseAgentState('{"scope":{}}')).toBeNull()
    expect(parseAgentState(null)).toBeNull()
    expect(parseAgentState('')).toBeNull()
  })
})

/* ─── the two shapes a resumed turn can take ───────────────────────────────── */

describe('resuming a turn', () => {
  it('turns a tool result into a narration reply and ends the turn', async () => {
    const h = harness()
    const out = await resumeTurn('e1', ACTED, h.deps)

    expect(out.resumed).toBe(true)
    expect(out.reply).toBe('Sul sul! That sandwich was worth it.')
    expect(out.provider).toBe('openrouter')
    // Empty tool_calls is what tells the mod's loop to stop.
    expect(out.toolCalls).toEqual([])
    expect(out.decision).toBe('noop')
  })

  it('shows the model what it did and what the game reported back', async () => {
    const h = harness()
    await resumeTurn('e1', ACTED, h.deps)

    const sent = h.calls[0]
    expect(sent?.system).toBe('you are a Sim')
    // The parked transcript, then the model's own act, then the outcome.
    expect(sent?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(sent?.messages[1]?.content).toContain('a-eat')
    expect(sent?.messages[2]?.content).toContain('[tool results]')
    // The label, so the model knows what it actually did — not just an opaque id.
    expect(sent?.messages[2]?.content).toContain('Eat Leftovers')
  })

  it('reports the mod’s own status vocabulary, and never invents success (E1)', async () => {
    // `gone` = the world changed under the Sim between menu build and execution. Telling the model
    // that worked — which is what checking for a non-existent `ok` key does — is a fabrication.
    const h = harness()
    await resumeTurn('e1', { t1: { status: 'gone' } }, h.deps)
    expect(h.calls[0]?.messages[2]?.content).toContain('gone')
    expect(h.calls[0]?.messages[2]?.content).not.toContain('acted')
  })

  it('surfaces a raised tool error to the model', async () => {
    const h = harness()
    await resumeTurn('e1', { t1: { error: 'no such interaction' } }, h.deps)
    expect(h.calls[0]?.messages[2]?.content).toContain('no such interaction')
  })

  it('parks again and hands back the tool calls when the model chains another action', async () => {
    const h = harness({ generate: async () => actReply('a-nap') })
    const out = await resumeTurn('e1', ACTED, h.deps)

    expect(out.resumed).toBe(true)
    expect(out.decision).toBe('act')
    expect(out.toolCalls).toEqual([{ id: 't2', name: 'act', args: { action_id: 'a-nap' } }])

    // Parked with the NEW call, the grown transcript, and an incremented hop.
    expect(h.reparked?.pendingToolCalls).toEqual([
      { id: 't2', name: 'act', args: { action_id: 'a-nap' } },
    ])
    expect(h.reparked?.hop).toBe(1)
    expect(h.reparked?.messages).toHaveLength(3)
    // The menu is carried forward verbatim: it is what F1 checks the NEXT reply against.
    expect(h.reparked?.menu).toEqual([EAT, NAP])
  })

  it('carries the whole trajectory forward, so hop 3 can see what happened on hop 1', async () => {
    // The Python rebuilt the message list from scratch on every resume, so a chained model kept
    // re-choosing the thing that had just failed.
    const h = harness({
      takeParked: async () => parked({ hop: 1 }),
      generate: async () => actReply('a-nap'),
    })
    await resumeTurn('e1', ACTED, h.deps)
    expect(h.reparked?.hop).toBe(2)
    expect(h.reparked?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
  })
})

/* ─── A4: the resume is a real model call ──────────────────────────────────── */

describe('A4 — the resume is counted and recorded', () => {
  it('counts the resume exactly once', async () => {
    const h = harness()
    await resumeTurn('e1', ACTED, h.deps)
    expect(h.log.filter((c) => c === 'noteLlmCall')).toHaveLength(1)
  })

  it('counts it exactly once when the model chains, too', async () => {
    const h = harness({ generate: async () => actReply('a-nap') })
    await resumeTurn('e1', ACTED, h.deps)
    expect(h.log.filter((c) => c === 'noteLlmCall')).toHaveLength(1)
  })

  it('counts BEFORE calling the provider, so a call that fails still costs budget', async () => {
    const h = harness({
      generate: async () => {
        throw new Error('gateway timeout')
      },
    })
    await resumeTurn('e1', ACTED, h.deps)
    expect(h.log.filter((c) => c === 'noteLlmCall')).toHaveLength(1)
    expect(h.log.indexOf('noteLlmCall')).toBeLessThan(h.log.indexOf('generate'))
  })

  it('records the call against the SAME decision that dispatched the action', async () => {
    const h = harness()
    await resumeTurn('e1', ACTED, h.deps)

    const rows = llmCalls(h)
    expect(rows).toHaveLength(1)
    // Not a new decision — the one lib/decide.ts recorded when it dispatched the act. Orphaning it
    // is what made an LLM-driven action look half as expensive as it is.
    expect(rows[0]?.decisionUid).toBe(h.decisionUid)
    expect(rows[0]?.outcome).toBe('ok')
    expect(rows[0]?.model).toBe('test/model')
    // A1: the exact decimal string, never a float.
    expect(rows[0]?.costUsd).toBe('0.00031415')
    // A2: reasoning ⊂ completion — 1200 + 80, not + 50 again.
    expect(rows[0]?.totalTokens).toBe(1280)
  })

  it('records a provider failure as one, and does not count it twice', async () => {
    const h = harness({
      generate: async () => {
        throw new Error('gateway timeout')
      },
    })
    const out = await resumeTurn('e1', ACTED, h.deps)

    const rows = llmCalls(h)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.outcome).toBe('provider_error')
    expect(rows[0]?.error).toContain('gateway timeout')
    // The turn ends cleanly rather than failing: the mod raises inside the game tick on non-2xx.
    expect(out.toolCalls).toEqual([])
    expect(h.log).toContain('releaseLease')
  })

  it('does not blame the provider for OUR failure (D5)', async () => {
    // A missing credential means the model was never invoked. A `provider_error` row here would
    // invent a failure that never happened and inflate the per-model call count.
    const h = harness({ providerCredential: async () => null })
    const out = await resumeTurn('e1', ACTED, h.deps)

    expect(llmCalls(h)).toHaveLength(0)
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('noteLlmCall')
    expect(out.resumed).toBe(true)
    expect(out.toolCalls).toEqual([])
  })

  it('records the whole reply, not just .text (D6)', async () => {
    // A tool-call reply has no `.text`, so recording `.text` alone stores null exactly when the
    // model chose to act again.
    const h = harness({ generate: async () => actReply('a-nap') })
    await resumeTurn('e1', ACTED, h.deps)
    expect(llmCalls(h)[0]?.responseText?.body).toContain('a-nap')
  })
})

/* ─── F1: the safety gate applies to the resumed reply too ─────────────────── */

describe('F1 — safeActCalls gates the resumed model', () => {
  it('drops an action id the resumed model was never offered', async () => {
    const h = harness({ generate: async () => actReply('a-cheat-money') })
    const out = await resumeTurn('e1', ACTED, h.deps)

    // Nothing dispatched, and the turn ends rather than parking a hallucinated action.
    expect(out.toolCalls).toEqual([])
    expect(out.decision).toBe('noop')
    expect(h.reparked).toBeNull()
    expect(h.log).toContain('releaseLease')
    // Enumeration surfaces every affordance the game has, so a dropped id must not reach the mod.
    expect(toolCalls(h)).toHaveLength(0)
  })

  it('drops a tool that is not `act` at all', async () => {
    const h = harness({
      generate: async () =>
        replyOf({ toolCalls: [{ id: 't2', name: 'exec', args: { cmd: 'rm -rf' } }] }),
    })
    const out = await resumeTurn('e1', ACTED, h.deps)
    expect(out.toolCalls).toEqual([])
    expect(h.reparked).toBeNull()
  })

  it('keeps only the on-menu calls out of a mixed reply', async () => {
    const h = harness({
      generate: async () =>
        replyOf({
          toolCalls: [
            { id: 't2', name: 'act', args: { action_id: 'a-nap' } },
            { id: 't3', name: 'act', args: { action_id: 'a-ghost' } },
          ],
        }),
    })
    const out = await resumeTurn('e1', ACTED, h.deps)
    expect(out.toolCalls.map((c) => c.args['action_id'])).toEqual(['a-nap'])
  })
})

/* ─── the lease ────────────────────────────────────────────────────────────── */

describe('the lease', () => {
  it('is released when the turn ends', async () => {
    const h = harness()
    await resumeTurn('e1', ACTED, h.deps)
    expect(h.log).toContain('releaseLease')
    expect(h.log).not.toContain('renewLease')
  })

  it('is renewed, not released, while the loop continues', async () => {
    const h = harness({ generate: async () => actReply('a-nap') })
    await resumeTurn('e1', ACTED, h.deps)
    expect(h.log).toContain('renewLease')
    expect(h.log).not.toContain('releaseLease')
  })

  it('is still released when the resume itself blows up', async () => {
    // Otherwise a bug in here wedges the Sim at `no_lease` for a full TTL on every decision.
    const h = harness({
      providerCredential: async () => {
        throw new Error('credential store down')
      },
    })
    const out = await resumeTurn('e1', ACTED, h.deps)
    expect(h.log).toContain('releaseLease')
    expect(out.toolCalls).toEqual([])
  })

  it('never lets a failed release break the turn', async () => {
    const h = harness({
      releaseLease: async () => {
        throw new Error('db down')
      },
    })
    const out = await resumeTurn('e1', ACTED, h.deps)
    expect(out.resumed).toBe(true)
    expect(out.reply).toContain('Sul sul')
  })
})

/* ─── nothing parked ───────────────────────────────────────────────────────── */

describe('when nothing is parked', () => {
  it('reports `resumed: false` and calls no model', async () => {
    // A deterministic drive-layer act parks no resumable turn, and it is the majority of traffic.
    const h = harness({ takeParked: async () => null })
    const out = await resumeTurn('e1', ACTED, h.deps)

    expect(out.resumed).toBe(false)
    expect(out.toolCalls).toEqual([])
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('noteLlmCall')
    // The caller owns the lease on this path — releasing here could free another Sim's.
    expect(h.log).not.toContain('releaseLease')
  })

  it('reports `resumed: false` when the parked state cannot even be read', async () => {
    const h = harness({
      takeParked: async () => {
        throw new Error('db down')
      },
    })
    const out = await resumeTurn('e1', ACTED, h.deps)
    expect(out.resumed).toBe(false)
    expect(h.log).not.toContain('generate')
  })

  it('ignores an empty request id', async () => {
    const h = harness()
    const out = await resumeTurn('', ACTED, h.deps)
    expect(out.resumed).toBe(false)
    expect(h.log).toEqual([])
  })
})

/* ─── the loop is bounded ──────────────────────────────────────────────────── */

describe('the tool loop is bounded', () => {
  it('stops chaining at the hop cap without calling the model again', async () => {
    // The Python had no bound at all, and the per-hour budget gate lives on the EVENT path — so a
    // model that chains acts never re-passes it. This is the stop.
    const h = harness({
      takeParked: async () => parked({ hop: 4 }),
      generate: async () => actReply('a-nap'),
    })
    const out = await resumeTurn('e1', ACTED, h.deps)

    expect(out.toolCalls).toEqual([])
    expect(h.log).not.toContain('generate')
    expect(h.log).not.toContain('noteLlmCall')
    expect(h.log).toContain('releaseLease')
  })

  it('honours a caller-supplied cap', async () => {
    const h = harness(
      { takeParked: async () => parked({ hop: 1 }), generate: async () => actReply('a-nap') },
      { maxHops: 1 },
    )
    const out = await resumeTurn('e1', ACTED, h.deps)
    expect(out.toolCalls).toEqual([])
    expect(h.log).not.toContain('generate')
  })
})

/* ─── E3/E4: the chained dispatch stays attributable ───────────────────────── */

describe('E3/E4 — a chained dispatch is recorded and re-correlated', () => {
  it('chains ONE act, still under the original decision', async () => {
    const h = harness({
      generate: async () =>
        replyOf({
          toolCalls: [
            { id: 't2', name: 'act', args: { action_id: 'a-nap' } },
            { id: 't3', name: 'act', args: { action_id: 'a-eat' } },
          ],
        }),
    })
    await resumeTurn('e1', ACTED, h.deps)

    const rows = toolCalls(h)
    // E4: the resumed model is capped exactly like the first one. A resume that could dispatch
    // several acts would be the same bug one hop later, where it is harder to see.
    expect(rows).toHaveLength(1)
    expect(rows[0]?.toolCallId).toBe('t2')
    // E3: the chained act still hangs off the decision that started the turn, not a new one —
    // otherwise a multi-step action fragments into unattributable pieces.
    expect(rows.every((r) => r.decisionUid === h.decisionUid)).toBe(true)
    expect(rows.every((r) => r.status === 'dispatched' && r.ok === null)).toBe(true)
    expect(rows[0]?.simId).toBe('s1')
  })

  it('re-registers the index so the NEXT result resolves its own args (E3)', async () => {
    const h = harness({ generate: async () => actReply('a-nap') })
    await resumeTurn('e1', ACTED, h.deps)

    // Same decision, so the second hop's result still lands on the right decision — but keyed on
    // the NEW call id, or a chained loop reports hop 2's outcome with hop 1's arguments.
    const entry = h.index.get('e1')
    expect(entry?.decisionUid).toBe(h.decisionUid)
    expect(entry?.argsById.get('t2')).toEqual({ action_id: 'a-nap' })
  })
})

/* ─── B1: recording can never change the turn ──────────────────────────────── */

describe('B1 — recording cannot change what the Sim does', () => {
  it('still resumes when every emit throws', async () => {
    const h = harness({ generate: async () => actReply('a-nap') }, {
      recorder: new HostileRecorder() as unknown as FakeRecorder,
    })
    const out = await resumeTurn('e1', ACTED, h.deps)

    expect(out.resumed).toBe(true)
    expect(out.toolCalls).toEqual([{ id: 't2', name: 'act', args: { action_id: 'a-nap' } }])
    expect(h.reparked?.hop).toBe(1)
  })

  it('still resumes when the correlation index has forgotten the request', async () => {
    // The index is bounded and LRU-evicting, so a long-delayed result can miss. Losing the record
    // is the documented degradation; losing the turn is not.
    const h = harness()
    h.deps.traceIndex = new TraceIndex()
    const out = await resumeTurn('e1', ACTED, h.deps)
    expect(out.reply).toContain('Sul sul')
  })
})

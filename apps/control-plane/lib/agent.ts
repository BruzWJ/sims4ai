/**
 * The agent loop — the second half of an LLM-driven action.
 *
 * Ported from the Python agent graph (deleted; see docs/PORTING.md). That version used LangGraph
 * (`recall → plan → tools → consolidate`), but the graph had four nodes, one conditional edge and
 * no cycles that a plain `await` cannot express, so the topology is inlined here. What is ported is
 * the BEHAVIOUR, not the framework.
 *
 * ─── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * The mod cannot be pushed to (PORTING.md §G). An `act` rides back on the response to the mod's
 * own request, the game runs it, and the outcome arrives on a LATER request carrying only a
 * `request_id`. So a turn that acts is necessarily split in two, and everything the agent was in
 * the middle of has to survive the gap — including across a server restart, which is why the parked
 * state is a row in `sim.pending` and not a map in memory.
 *
 * Without the resume the turn simply stops after one step: the model never sees whether the thing
 * it chose actually happened, so it can neither narrate it nor react to it, and a Sim whose action
 * came back `gone` (the world changed under it) behaves exactly like one whose action succeeded.
 *
 * ─── THE INVARIANT THAT IS EASIEST TO LOSE HERE (A4) ─────────────────────────
 * The resume is a REAL model call. An LLM-driven action therefore costs **two** — the decision and
 * the resume. The Python counted only the first, which under-reported spend by roughly half on the
 * act path and let the per-hour cap be exceeded silently, because the cap counted one call per
 * decision while the decision actually made two. Here the resume is:
 *   - counted with `noteLlmCall` BEFORE the provider is invoked, so a call that times out still
 *     costs budget (matching lib/decide.ts), and counted exactly once per resume; and
 *   - recorded with `recordLlmCallFor` against the SAME `decisionUid` that dispatched the action,
 *     resolved through the shared `TraceIndex` — the originating `DecisionTrace` is long gone by
 *     now, only the request id survived.
 *
 * ─── AND THE ONE THAT IS EASIEST TO ASSUME AWAY (F1) ─────────────────────────
 * `safeActCalls` gates the resumed reply exactly as it gates the first one. A resumed model
 * hallucinates action ids just as readily as a fresh one, and enumeration surfaces everything the
 * game affords — debug, cheat and death interactions included. The menu the model was GIVEN is
 * parked alongside the turn precisely so this gate has something authoritative to check against.
 */
import { sql } from 'drizzle-orm'
import { z } from 'zod'

// Type-only, so this module stays importable without a database connection — db/client.ts throws
// at import time when DATABASE_URL is unset, and the whole loop is unit-tested with fakes.
import type { Db } from '../../../packages/db/index'

import { nowSeconds, releaseLease, renewLease, type Scope } from '../../../packages/db/index'
import { availableActionSchema, buildActTool, safeActCalls } from './actions'
import type { Tenant } from './auth'
import type { WireToolCall } from './decide'
import { generate, type ProviderConfig } from './llm'
import { toolCallRecord } from './recording/models'
import {
  recordLlmCallFor,
  resultStatus,
  type DecisionTrace,
  type TraceIndex,
} from './recording/trace'
import type { Recorder } from './recording/writer'

/* ─── the parked turn ──────────────────────────────────────────────────────── */

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string(),
})

const parkedToolCallSchema = z.object({
  /** The PROVIDER's tool-call id. The mod keys its `results` map by it, so it is the join key. */
  id: z.string().default(''),
  name: z.string().default('act'),
  args: z.record(z.string(), z.unknown()).default({}),
})

/**
 * Everything the resume needs to call the model again, and nothing else.
 *
 * Two things are deliberately NOT in here:
 *   - the API key. It is re-resolved from `sim.user_setting` on every hop, so a rotated or revoked
 *     credential takes effect immediately and no secret is ever written to `sim.pending` (F3).
 *   - the raw `available_actions`. What is parked is the RANKED MENU — the exact list the model
 *     was shown. The Python re-ranked the raw list on every resume, which meant the safety gate
 *     checked against a menu subtly different from the one the model was given; ranking is a pure
 *     function of a `sim_context` that is already stale by the time the result comes back, so
 *     re-deriving it buys nothing and costs F1 its authority.
 */
export const agentStateSchema = z.object({
  /** The originating `event_id`. The mod echoes it back as `request_id` (E3). */
  requestId: z.string(),
  scope: z.object({ playerId: z.string(), simId: z.string() }),
  /**
   * The game-event type that started the turn. Carried so the resumed turn stays attributable to
   * the trigger that caused it rather than looking like a chat turn.
   */
  trigger: z.string().default(''),
  provider: z.string().default('openrouter'),
  model: z.string().default(''),
  /** Which `sim.user_setting` key holds this provider's credential — see `credentialKeyFor`. */
  credentialKey: z.string().default('OPENROUTER_API_KEY'),
  baseUrl: z.string().nullable().default(null),
  maxTokens: z.number().default(512),
  leaseTtlSeconds: z.number().default(120),
  /** THE menu the model was given. `safeActCalls` checks the resumed reply against this (F1). */
  menu: z.array(availableActionSchema).default([]),
  menuText: z.string().default(''),
  system: z.string().default(''),
  messages: z.array(messageSchema).default([]),
  pendingToolCalls: z.array(parkedToolCallSchema).default([]),
  /** How many times this turn has already been resumed. Bounds the loop — see `MAX_TOOL_HOPS`. */
  hop: z.number().int().nonnegative().default(0),
})

export type AgentState = z.infer<typeof agentStateSchema>
/** What a caller supplies: everything with a default may be omitted. */
export type NewAgentState = z.input<typeof agentStateSchema>
export type AgentMessage = z.infer<typeof messageSchema>
export type ParkedToolCall = z.infer<typeof parkedToolCallSchema>

/**
 * How many model calls one tool loop may make after the first.
 *
 * The Python had NO bound: `plan → tools → park → resume → plan …` could cycle forever, and the
 * per-hour budget gate lives in `lib/decide.ts` on the EVENT path, so a model that chains acts
 * never re-passes it. That is an unmetered loop on a paid API — every hop still calls
 * `noteLlmCall`, so the spend is at least visible to the next event, but nothing stops it inside
 * the turn. This is the stop.
 */
export const MAX_TOOL_HOPS = 4

/** Parked state older than this is abandoned rubbish; a turn is resumed or lost within minutes. */
const PENDING_TTL_SECONDS = 3600

/* ─── persistence (PORTING.md C1a — hand-written, single statements) ───────── */

/**
 * Park a turn so `/v1/tools/result` can resume it. Never throws.
 *
 * Best-effort ON PURPOSE. This is called from the act-dispatch path, and an exception there would
 * escape into the decision's error handler and turn a successful `act` into a recorded `error`
 * (B1, the same shape as the worst defect the porting doc describes). If parking fails the action
 * is still dispatched and still recorded — the turn just ends after one step, which is exactly the
 * behaviour that existed before this module. Returns whether the state was actually parked.
 */
export async function parkTurn(db: Db, state: NewAgentState): Promise<boolean> {
  try {
    const parsed = agentStateSchema.parse(state)
    await db.execute(sql`
      INSERT INTO sim.pending (request_id, state_json, parked_at)
      VALUES (${parsed.requestId}, ${JSON.stringify(parsed)}, ${nowSeconds()})
      ON CONFLICT (request_id) DO UPDATE
        SET state_json = EXCLUDED.state_json, parked_at = EXCLUDED.parked_at`)
    // Opportunistic GC. Nothing else deletes from this table, and a turn whose result never
    // arrives (the player quit the game mid-action) parks a row forever. Runs only on the act
    // path, which is infrequent, and a failure here is irrelevant to the turn.
    try {
      await db.execute(sql`
        DELETE FROM sim.pending WHERE parked_at < ${nowSeconds() - PENDING_TTL_SECONDS}`)
    } catch {
      /* the table grows; the turn is fine */
    }
    return true
  } catch (e) {
    console.error('[agent] failed to park turn; it will end after one step', e)
    return false
  }
}

/**
 * Take the parked turn and remove it, atomically.
 *
 * `DELETE … RETURNING`, never read-then-delete (C1a). The mod retries, and two results for the
 * same request arriving together would otherwise both resume the same parked turn — and both act.
 * One statement makes the database decide which one wins.
 */
export async function takeParkedTurn(
  db: Db,
  requestId: string,
  owner?: { playerId: string; simId: string } | undefined,
): Promise<AgentState | null> {
  // Scoped to the owner when the caller knows it. Keying on request_id ALONE meant anyone who
  // learned another tenant's request id could consume their parked turn — the resume would then
  // bill the victim's scope while using the caller's own credential. The rest of this route
  // resolves scope from the trace index precisely to avoid that hole; this was the one door
  // left open.
  const rows = (await db.execute(
    owner === undefined
      ? sql`DELETE FROM sim.pending WHERE request_id = ${requestId} RETURNING state_json`
      : sql`DELETE FROM sim.pending
            WHERE request_id = ${requestId}
              AND state_json::jsonb #>> '{scope,playerId}' = ${owner.playerId}
              AND state_json::jsonb #>> '{scope,simId}' = ${owner.simId}
            RETURNING state_json`,
  )) as { state_json: string }[]
  return parseAgentState(rows[0]?.state_json)
}

/**
 * Rehydrate a parked turn, tolerating a row this build did not write.
 *
 * A deploy can land while a turn is in flight, so the JSON in the table may be an older shape.
 * Every field but `requestId` and `scope` has a default, and a row too broken to parse yields
 * `null` — which degrades to "acknowledge and end the turn", not to a failed request. The mod
 * raises inside the game tick on any non-2xx.
 */
export function parseAgentState(json: string | null | undefined): AgentState | null {
  if (json === null || json === undefined || json === '') return null
  try {
    const parsed = agentStateSchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/* ─── infrastructure seam ──────────────────────────────────────────────────── */

/**
 * Everything the loop touches outside itself, injected — so the whole of it is reachable from a
 * test with no Postgres and no provider account. That is not only convenience: "the resume was
 * counted exactly once" and "an off-menu id from the RESUMED model was dropped" are impossible to
 * provoke on demand against a live game.
 */
export interface ResumePorts {
  takeParked(
    requestId: string,
    owner?: { playerId: string; simId: string } | undefined,
  ): Promise<AgentState | null>
  park(state: AgentState): Promise<boolean>
  providerCredential(key: string): Promise<string | null>
  noteLlmCall(scope: Scope, opts: { requestId: string; trigger: string }): Promise<void>
  renewLease(scope: Scope, requestId: string, ttlSeconds: number): Promise<void>
  releaseLease(scope: Scope, requestId: string): Promise<void>
  recordDecisionOutcome(scope: Scope, eventId: string, status: string): Promise<void>
  generate: typeof generate
}

export function defaultResumePorts(db: Db, tenant: Tenant): ResumePorts {
  return {
    takeParked: (requestId, owner) => takeParkedTurn(db, requestId, owner),
    park: (state) => parkTurn(db, state),
    async providerCredential(key) {
      // Lazy, like lib/decide.ts: `lib/auth.ts` reaches the Drizzle schema through the `@/` alias,
      // which only the bundler resolves, and a static import would make this module — and every
      // unit test of the loop — require one.
      const { providerCredential } = await import('./auth')
      return providerCredential(db, tenant, key)
    },
    async noteLlmCall(scope, opts) {
      const { noteLlmCall } = await import('../../../packages/db/index')
      await noteLlmCall(db, scope, opts)
    },
    renewLease: (scope, requestId, ttl) => renewLease(db, scope, requestId, ttl),
    releaseLease: (scope, requestId) => releaseLease(db, scope, requestId),
    async recordDecisionOutcome(scope, eventId, status) {
      const { recordDecisionOutcome } = await import('../../../packages/db/index')
      await recordDecisionOutcome(db, scope, eventId, status)
    },
    generate,
  }
}

export interface ResumeDeps {
  ports: ResumePorts
  recorder: Recorder
  /** The SHARED index from lib/runtime.ts. A private one orphans every resumed call (A4/E3). */
  traceIndex: TraceIndex
  maxHops?: number | undefined
}

/**
 * What the tool-result endpoint should answer with.
 *
 * `resumed: false` means nothing was parked — a deterministic drive-layer `act`, a turn whose park
 * failed, or a duplicate result whose turn another request already took. The caller acknowledges
 * exactly as it did before this module existed; it must NOT be an error, because the mod's tool
 * loop raises inside the game tick on any non-2xx.
 */
export interface ResumeOutcome {
  resumed: boolean
  reply: string
  provider: string
  toolCalls: WireToolCall[]
  /** The wire word. `act` keeps the mod's loop going; anything else ends the turn. */
  decision: string
}

const ended = (reply = '', provider = 'drive'): ResumeOutcome => ({
  resumed: true, reply, provider, toolCalls: [], decision: 'noop',
})

/* ─── the loop ─────────────────────────────────────────────────────────────── */

/**
 * Resume a parked turn with what the game reported, and let the model react to it.
 *
 * One pass of the Python graph's `plan → (tools | consolidate)`: apply the tool results, call the
 * model, and either hand back more tool calls (the mod loops, the turn parks again and the lease is
 * RENEWED) or a final reply (the turn ends and the lease is RELEASED).
 *
 * Never throws. Every failure below degrades to "end the turn cleanly" for the same reason the
 * decision path answers 200 on a crash: a server-side fault must not become a visible game fault.
 */
export async function resumeTurn(
  requestId: string,
  results: Record<string, unknown>,
  deps: ResumeDeps,
): Promise<ResumeOutcome> {
  const notResumed: ResumeOutcome = {
    resumed: false, reply: '', provider: 'drive', toolCalls: [], decision: 'act',
  }
  if (requestId === '') return notResumed

  let state: AgentState | null
  try {
    state = await deps.ports.takeParked(requestId)
  } catch (e) {
    console.error('[agent] could not read parked turn', e)
    return notResumed
  }
  if (state === null) return notResumed

  const scope: Scope = [state.scope.playerId, state.scope.simId]
  try {
    return await runResume(state, scope, results, deps)
  } catch (e) {
    // The turn is already gone from `sim.pending` (DELETE … RETURNING), so there is nothing to
    // resume a second time. Hand the lease back rather than wedging this Sim at `no_lease` for a
    // full TTL, and end the turn.
    console.error('[agent] resume failed; ending the turn', e)
    await release(deps, scope, requestId)
    return ended()
  }
}

async function runResume(
  state: AgentState,
  scope: Scope,
  results: Record<string, unknown>,
  deps: ResumeDeps,
): Promise<ResumeOutcome> {
  const { ports, recorder, traceIndex } = deps
  const requestId = state.requestId
  const hop = state.hop + 1
  const maxHops = deps.maxHops ?? MAX_TOOL_HOPS

  // Write the game's outcome back onto the durable decision row this turn came from (keyed by the
  // originating event_id = requestId), so RECENT LIFE can mark a `[failed]`/`[gone]` action. Done
  // before anything below can bail — the outcome belongs to the record whether or not the turn goes
  // on to resume. The ledger is forward-only, so a duplicate/out-of-order report cannot un-mark it.
  const [outcomeStatus] = resultStatus(results)
  await ports.recordDecisionOutcome(scope, requestId, outcomeStatus)

  // The bound the Python lacked. Ending the turn is the right refusal: the acts already dispatched
  // ran in the game and are already recorded, and the alternative is an unmetered loop on a paid
  // API. No `llm_call` row is written — no call was made (D5).
  if (hop > maxHops) {
    console.warn(`[agent] tool loop hit ${maxHops} hops for ${requestId}; ending the turn`)
    await release(deps, scope, requestId)
    return ended()
  }

  // Rebuilt from the parked transcript, so a chained loop shows the model its WHOLE trajectory.
  // The Python rebuilt the message list from scratch on every resume, which meant hop 3 could not
  // see what happened on hop 1 — the model kept re-choosing the thing that had just failed.
  const messages: AgentMessage[] = [
    ...state.messages,
    { role: 'assistant', content: describeCalls(state.pendingToolCalls) },
    { role: 'user', content: `[tool results]\n${renderResults(state, results)}` },
  ]

  // D5: whether the model was ACTUALLY invoked. A missing credential is OUR failure, and recording
  // it as a `provider_error` would invent a provider failure that never happened and corrupt the
  // per-model reliability comparison. No `llm_call` row is written for it at all.
  const apiKey = await ports.providerCredential(state.credentialKey)
  if (apiKey === null || apiKey === '' || state.model === '') {
    console.error(`[agent] cannot resume ${requestId}: no credential or no model configured`)
    await release(deps, scope, requestId)
    return ended()
  }

  const provider: ProviderConfig = {
    provider: state.provider,
    model: state.model,
    apiKey,
    ...(state.baseUrl === null || state.baseUrl === '' ? {} : { baseUrl: state.baseUrl }),
  }

  // A4 — the whole point of this module. Counted BEFORE the call and exactly once, matching
  // lib/decide.ts: counting after would make a failing provider free and let a retry storm run the
  // budget to zero without ever incrementing it. `trigger: 'resume'` keeps the second call of an
  // act round-trip distinguishable from the first in `sim.llm_call`.
  try {
    await ports.noteLlmCall(scope, { requestId, trigger: 'resume' })
  } catch (e) {
    // Accounting must not break the turn — but it must be loud, because a silent failure here is
    // exactly how spend goes unmetered again.
    console.error('[agent] failed to count the resume model call', e)
  }

  let reply
  try {
    reply = await ports.generate(provider, {
      system: state.system,
      messages,
      maxTokens: state.maxTokens,
      ...(state.menu.length > 0 ? { tools: [buildActTool(state.menu)] } : {}),
    })
  } catch (e) {
    // A genuine provider failure: the model WAS invoked. Per-model error and timeout rates are
    // first-class data, and this row is what makes them visible on the act path.
    recordLlmCallFor(recorder, traceIndex, requestId, null, {
      outcome: 'provider_error',
      error: brief(e),
    })
    await release(deps, scope, requestId)
    return ended()
  }

  // A4/E3 — attributed to the decision that DISPATCHED the action, not to a new one. The
  // originating `DecisionTrace` is long gone; the index is what still knows which decision this is.
  //
  // Outside the try above, on purpose (B1): nothing that only feeds the record may sit where a
  // provider-failure handler can catch it and rewrite the turn.
  recordLlmCallFor(recorder, traceIndex, requestId, { ...reply.meta }, {
    // D6: a tool-call reply has no `.text`, so recording `.text` alone stores null exactly when
    // the model chose to act again — the most interesting output there is.
    responseText: safeJson({ text: reply.text, tool_calls: reply.toolCalls }),
  })

  // F1, layer two, on the resumed reply. A resumed model names ids it was never offered just as
  // readily as a fresh one, and this is checked against the menu the model was actually given.
  const actCalls = safeActCalls(reply.toolCalls, state.menu)
  const text = reply.text ?? ''

  if (actCalls.length === 0) {
    // The turn is over: either the model narrated what happened, or it named actions that do not
    // exist and the gate dropped them. Either way nothing more is dispatched, so the lease goes
    // back — this is the release that closes the round-trip the decision path deliberately left
    // open.
    await release(deps, scope, requestId)
    return { resumed: true, reply: text, provider: reply.meta.provider, toolCalls: [], decision: 'noop' }
  }

  const calls: WireToolCall[] = actCalls.map((tc) => ({
    id: tc.id ?? '',
    name: 'act',
    args: { ...(tc.args ?? {}) },
  }))

  // E4/E3: every chained act is dispatched to the game, so every one gets a row — and the index
  // is re-registered so the NEXT result resolves its args and reports per-hop latency instead of
  // a total that grows with every iteration.
  recordChainedDispatch(deps, requestId, calls)

  await ports.park({ ...state, messages, pendingToolCalls: calls, hop })
  // The turn continues, so the lease must outlive this request. Renewing rather than holding is
  // what keeps a Sim whose game crashed mid-loop from being wedged forever: the TTL still expires.
  try {
    await ports.renewLease(scope, requestId, state.leaseTtlSeconds)
  } catch (e) {
    console.error('[agent] failed to renew the lease mid-loop', e)
  }

  return { resumed: true, reply: text, provider: reply.meta.provider, toolCalls: calls, decision: 'act' }
}

/* ─── recording the chained dispatch ───────────────────────────────────────── */

/**
 * Record a chained dispatch against the ORIGINAL decision, and re-arm the correlation index.
 *
 * `TraceIndex.put` wants a `DecisionTrace`, but by now that object is gone — only the request id
 * survived — and minting a fresh one would mint a fresh `decisionUid`, orphaning the chained acts
 * from the decision that actually caused them. The index reads nothing but the public identity
 * fields, so the stored context is replayed straight back into it. The cast is the price of not
 * widening a signature in `lib/recording/trace.ts`, which this port does not own.
 *
 * Fully guarded (B1): recording may not change what the Sim does, and *building* a record throws
 * as easily as storing one.
 */
function recordChainedDispatch(
  deps: ResumeDeps,
  requestId: string,
  calls: readonly WireToolCall[],
): void {
  const { recorder, traceIndex } = deps
  try {
    if (!recorder.enabled) return
    const ctx = traceIndex.get(requestId)
    if (ctx === null) return

    for (const call of calls) {
      recorder.emit(
        toolCallRecord({
          decisionUid: ctx.decisionUid,
          requestId,
          toolCallId: call.id,
          name: call.name,
          args: call.args,
          status: 'dispatched',
          ok: null,
          playerId: ctx.playerId,
          simId: ctx.simId,
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          clock: ctx.clock,
        }),
      )
    }

    const traceLike = {
      enabled: true,
      decisionUid: ctx.decisionUid,
      playerId: ctx.playerId,
      simId: ctx.simId,
      runId: ctx.runId,
      sessionId: ctx.sessionId,
      clock: ctx.clock,
    } as unknown as DecisionTrace
    traceIndex.put(requestId, traceLike, calls)
  } catch (e) {
    console.warn('[recording] failed to record chained dispatch (turn unaffected)', e)
  }
}

/* ─── talking to the model about what happened ─────────────────────────────── */

/**
 * What the model asked for, replayed back at it as its own turn.
 *
 * The provider message format here is plain `{role, content}` text — `lib/llm.ts` deliberately
 * declares tools without `execute`, because the SDK would otherwise run them locally and bill a
 * second call to narrate a result that does not exist yet. So the tool call is rendered rather
 * than replayed as a native tool message. Without it the model reads a bare "[tool results]" block
 * with no memory of having asked for anything.
 */
function describeCalls(calls: readonly ParkedToolCall[]): string {
  if (calls.length === 0) return 'act(…)'
  return calls.map((c) => `act(action_id=${String(c.args['action_id'] ?? '?')})`).join(', ')
}

/**
 * Render what the game reported, in the mod's OWN vocabulary.
 *
 * `resultStatus` is reused rather than re-deriving success here, and that is deliberate: the mod
 * emits `acted | failed | gone | unavailable | no_career` and **never an `ok` key** (E1). The
 * Python checked for `ok`, so 100% of actions read as successful — telling the model its action
 * worked when the object had been sold out from under it is the same fabrication, one layer up.
 * `gone` is a different thing to say to a Sim than `failed`, so the raw status is what it is told.
 */
function renderResults(state: AgentState, results: Record<string, unknown>): string {
  const byId = new Map(state.menu.map((a) => [a.id, a]))
  const lines: string[] = []
  const reported = new Set<string>()

  for (const call of state.pendingToolCalls) {
    reported.add(call.id)
    const actionId = String(call.args['action_id'] ?? '')
    const label = byId.get(actionId)?.label ?? ''
    const payload = results[call.id]
    const [status] = resultStatus(payload === undefined ? {} : { [call.id]: payload })
    const error = errorOf(payload)
    const what = label !== '' ? `${label} (${actionId})` : actionId !== '' ? actionId : call.name
    lines.push(`${what}: ${status}${error === null ? '' : ` — ${error}`}`)
  }

  // Anything the mod reported that we did not dispatch. Ids can drift across a retry, and dropping
  // a result silently would leave the model narrating an outcome it was never told about.
  for (const [id, value] of Object.entries(results)) {
    if (reported.has(id)) continue
    lines.push(`${id}: ${safeJson(value) ?? '?'}`)
  }

  return lines.length > 0 ? lines.join('\n') : '(the game reported nothing)'
}

function errorOf(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const err = (payload as Record<string, unknown>)['error']
  return typeof err === 'string' && err !== '' ? err.slice(0, 200) : null
}

/* ─── helpers ──────────────────────────────────────────────────────────────── */

async function release(deps: ResumeDeps, scope: Scope, requestId: string): Promise<void> {
  try {
    await deps.ports.releaseLease(scope, requestId)
  } catch (e) {
    // Costs this Sim one lease TTL of latency, not correctness — the lease expires on its own.
    console.error('[agent] failed to release the lease', e)
  }
}

/** Bounded, so a provider's multi-kilobyte stack trace does not become the recorded error. */
const brief = (e: unknown): string =>
  (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 300)

/**
 * Serialise without ever throwing (B1/B4).
 *
 * This feeds the record, and the record may not break the turn. A circular reference — providers
 * do return objects holding their own response — or a non-finite number, which is valid JS and
 * invalid JSON and rejected by Postgres `jsonb`, would otherwise raise from the recording call.
 */
function safeJson(value: unknown): string | null {
  try {
    return (
      JSON.stringify(value, (_k, v: unknown) =>
        typeof v === 'number' && !Number.isFinite(v) ? null : v,
      ) ?? null
    )
  } catch {
    return null
  }
}

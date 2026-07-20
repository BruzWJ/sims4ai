/**
 * The autonomy decision path: one game event in, one decision out.
 *
 * Ported from `_run_event` / `_gated_decide` / `_drive_decide` / `_llm_decide` in the Python
 * server, which has since been deleted. Read docs/PORTING.md §D and §F before changing anything —
 * every ordering and every outcome name below was a real defect once.
 *
 * Two speeds, and which one an event gets is decided by its type alone:
 *   - ROUTINE events (the queue-idle pump, heartbeat, work window, spawn/start) are answered by
 *     the deterministic drive layer with **no model on the request path**. They are the majority
 *     of traffic, and paying a model call for "the Sim ran out of things to do" is how an
 *     unattended run burns a budget overnight.
 *   - Everything else runs the budgeted model path.
 *
 * ─── THE ORDER IS THE DESIGN ─────────────────────────────────────────────────
 * Gates run cheapest-first, and the event is recorded BEFORE all of them (D1). An event that was
 * deduped, gated off-lot, or refused for budget is still part of the record: without it, a run
 * where the Sim was blocked for six hours is indistinguishable from one where the model simply had
 * nothing to say.
 *
 * Every gate records a DISTINCT outcome even where the wire vocabulary collapses them (D3). The
 * two that matter most:
 *   - `fast_forward` is `noop` on the wire but never in the record. Recording the *engine's*
 *     refusal as a noop credits the model with a decision it never made.
 *   - `rejected_action` is `noop` on the wire but never in the record. A model naming an
 *     affordance the game never offered is a real per-model failure mode, and burying it in the
 *     do-nothing bucket is how it stays invisible.
 *
 * Recording can never change a decision (B1): recording calls are individually guarded inside
 * `DecisionTrace`, and the success-path `trace.llmCall` here is deliberately OUTSIDE the try that
 * catches provider failures — see the comment at its call site.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

// Type-only, so this module stays importable without a database connection — db/client.ts throws
// at import time when DATABASE_URL is unset.
import type { Db } from '../../../packages/db/index'

import {
  acquireLease,
  claim,
  consecutiveSameAction,
  exceedsBudget,
  llmCallsLastHour,
  secondsSinceLastDecision,
  spendSince,
  noteDecision,
  noteLlmCall,
  recentActionIds,
  releaseLease,
  type Scope,
} from '../../../packages/db/index'
import {
  bestAction,
  buildActTool,
  countBlocked,
  formatActionMenu,
  parseActions,
  rankActions,
  safeActCalls,
} from './actions'
// Aliased because this module exposes a `parkTurn` PORT of the same name. `lib/agent.ts` imports
// only a type from here, so the cycle is erased at compile time.
import { parkTurn as parkAgentTurn, type NewAgentState } from './agent'
import type { OwnershipResult, Tenant } from './auth'
import { registerSim, type SimConfig } from './control'
import { buildAutonomousPrompt } from './prompts'
import { formatRecentLife, loadRecentLife, type LifeEntry } from './recent-life'
import { generate, type GenerateResult, type ProviderConfig } from './llm'
// Reached through the leaf modules rather than `./recording`: the index re-exports the Postgres
// sink, which imports the Drizzle schema through the `@/` alias. Pulling that in would make this
// module unloadable outside the Next build — and would drag a database sink into a pure decision
// path for two type names. `trace.ts` depends on nothing but `models.ts`.
import { DecisionTrace, TraceIndex } from './recording/trace'
import { asInt, type DecisionOutcome } from './recording/models'
import type { Recorder } from './recording/writer'

/* ─── the wire protocol ────────────────────────────────────────────────────── */

const recordOf = z.record(z.string(), z.unknown())

/**
 * The mod's event body. Unchanged from the Python sidecar — the mod runs inside the game's
 * Python 3.7 sandbox and cannot be redeployed on our schedule, so this shape is fixed.
 *
 * Almost everything has a default. A malformed `scope` in particular must NOT become a 400,
 * because a 400 is not recorded: it has to reach the trace and come back out as `no_sim`, or the
 * most common misconfiguration in the system leaves no trace at all (D1). Only `event_id` and
 * `type` are genuinely required — without them there is nothing to key dedupe, leases or the
 * deferred tool-result correlation on.
 */
export const gameEventSchema = z.object({
  event_id: z.string().min(1),
  type: z.string().min(1),
  dedupe_key: z.string().nullish(),
  scope: z
    .object({ player_id: z.string().default(''), sim_id: z.string().default('') })
    .default({ player_id: '', sim_id: '' }),
  ts: z.number().nullish(),
  game_time: recordOf.default({}),
  on_lot: z.boolean().default(true),
  game_speed: z.number().default(1),
  payload: recordOf.default({}),
  sim_context: recordOf.default({}),
  available_actions: z.array(z.unknown()).default([]),
})
export type GameEvent = z.infer<typeof gameEventSchema>

export interface WireToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

export interface EventResponseBody {
  request_id: string
  reply: string
  provider: string
  tool_calls: WireToolCall[]
  decision: string
}

export interface ErrorResponseBody {
  error: { code: string; message: string; hint?: string | undefined }
}

export interface DecideResult {
  status: number
  body: EventResponseBody | ErrorResponseBody
  /** Echoed into `X-Sims4AI-Provider` by the route; `null` on an error envelope. */
  provider: string | null
}

/* ─── event taxonomy ───────────────────────────────────────────────────────── */

/** Answered by the drive layer, with no model call. Everything not in here costs a token. */
export const ROUTINE_EVENTS: ReadonlySet<string> = new Set([
  'queue_idle',
  'session_start',
  'sim_respawn',
  'heartbeat',
  'work_window',
])

export const isRoutine = (type: string): boolean => ROUTINE_EVENTS.has(type)

/**
 * Build a dedupe key when the mod did not send one.
 *
 * ONE derivation for every event type, because there is no longer any such thing as a known event
 * type: types come off the affordance that occurred (`available_actions.describe`), so a table of
 * cases here could only ever describe a subset of the game.
 *
 * This replaced a five-case switch, every case of which was dead or degenerate:
 *   - `need_critical`, `social_incoming` and `work_window` named types nothing emits any more;
 *   - `heartbeat` built the same key as the default with a shorter prefix;
 *   - `queue_idle` read a `payload.idle_epoch` the mod has never sent, so it always fell through
 *     to the hour AND dropped the day — collapsing 2pm on every day of the week onto one key.
 * Deleting it made `queue_idle` strictly more correct, which is the usual shape of these.
 *
 * The type already carries the specificity that the switch was reaching for: it is derived from
 * the affordance and its target, so `${type}:${sim}:${day}:${hour}` means "this exact interaction,
 * on this exact target, for this Sim, in this sim-hour".
 *
 * `sim_day` is a WEEKDAY that wraps 0..6, so a key repeats weekly — harmless only because the
 * dedupe claim carries a TTL far shorter than a sim-week. Do not lengthen that TTL past a week
 * without revisiting this.
 *
 * Never keyed on `event_id`: the mod REUSES it on retry, so it is an identifier, not a key (E2).
 */
export function deriveDedupeKey(event: GameEvent): string {
  const simId = event.scope.sim_id || '?'
  const day = String(event.game_time['sim_day'] ?? '?')
  const hour = String(event.game_time['sim_hour'] ?? '?')
  return `${event.type}:${simId}:${day}:${hour}`
}

/**
 * A usable per-Sim identity needs a real player_id AND a real sim_id.
 *
 * `"0"` is the mod's "no active Sim" sentinel. Accepting it would merge every id-less Sim in
 * every household into one shared life, one shared memory and one shared budget — and, because
 * this check gates registration below, would leave a permanent junk row in the control plane that
 * a human then has to look at and decide about.
 */
export function isValidScope(scope: { player_id: string; sim_id: string }): boolean {
  return scope.player_id !== '' && scope.sim_id !== '' && scope.sim_id !== '0'
}

/* ─── knobs ────────────────────────────────────────────────────────────────── */

export interface DecideConfig {
  /** Drive score below this is not worth acting on — the Sim idles instead. */
  actThreshold: number
  /** Need at or above this contributes nothing: needs GATE the choice, they do not dominate it. */
  comfortNeed: number
  criticalNeed: number
  /** Refuse the same action after this many in a row (act → same-act loop). */
  maxConsecutive: number
  /** One model decision in flight per Sim. Must exceed a cold first-call latency. */
  leaseTtlSeconds: number
  dedupeTtlSeconds: number
  /** Fallback when the Sim's own `max_llm_calls_per_hour` is unset. */
  maxLlmCallsPerHour: number
  /** Token-bounded menu size handed to the model. */
  menuLimit: number
  maxTokens: number
  /** Player-supplied extra denylist patterns, on top of the built-in one in lib/actions.ts. */
  blockedTools: readonly string[]
  baseUrl: string | null
  /** Which `sim.user_setting` key holds this provider's credential. */
  credentialKey: string | null
}

export const DEFAULT_CONFIG: DecideConfig = {
  actThreshold: 20,
  comfortNeed: 55,
  criticalNeed: 20,
  maxConsecutive: 8,
  leaseTtlSeconds: 120,
  dedupeTtlSeconds: 90,
  maxLlmCallsPerHour: 40,
  menuLimit: 12,
  maxTokens: 512,
  blockedTools: [],
  baseUrl: null,
  credentialKey: null,
}

/**
 * Overlay the Sim's own `params` on the deployment defaults.
 *
 * Per-Sim knobs live in a jsonb column written by the UI, so every value here is untrusted: a
 * non-numeric `act_threshold` must fall back rather than turn every comparison into `NaN`
 * (which is falsy in the wrong direction — `score >= NaN` is always false, silently idling the
 * Sim forever).
 */
export function resolveConfig(sim: SimConfig, base: Partial<DecideConfig> = {}): DecideConfig {
  const cfg = { ...DEFAULT_CONFIG, ...base }
  const p = sim.params
  const num = (key: string, current: number): number => {
    const v = p[key]
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) && v !== null && v !== undefined && v !== '' ? n : current
  }
  return {
    actThreshold: num('act_threshold', cfg.actThreshold),
    comfortNeed: num('comfort_need', cfg.comfortNeed),
    criticalNeed: num('critical_need', cfg.criticalNeed),
    maxConsecutive: num('max_consecutive', cfg.maxConsecutive),
    leaseTtlSeconds: num('lease_ttl_s', cfg.leaseTtlSeconds),
    dedupeTtlSeconds: num('dedupe_ttl_s', cfg.dedupeTtlSeconds),
    // The COLUMN wins over params: it is what the UI's budget control writes.
    maxLlmCallsPerHour: sim.maxLlmCallsPerHour ?? num('max_llm_calls_per_hour', cfg.maxLlmCallsPerHour),
    menuLimit: num('menu_limit', cfg.menuLimit),
    maxTokens: num('max_tokens', cfg.maxTokens),
    blockedTools: Array.isArray(p['blocked_tools'])
      ? (p['blocked_tools'] as unknown[]).filter((x): x is string => typeof x === 'string')
      : cfg.blockedTools,
    baseUrl: typeof p['base_url'] === 'string' ? p['base_url'] : cfg.baseUrl,
    credentialKey: typeof p['credential_key'] === 'string' ? p['credential_key'] : cfg.credentialKey,
  }
}

/**
 * Which `sim.user_setting` key holds the credential for this provider.
 *
 * Per-provider, not one global secret: players bring their own keys and a Sim on Groq must not be
 * handed the OpenRouter one just because that is what the constant said.
 */
export function credentialKeyFor(provider: string | null, override: string | null): string {
  if (override !== null && override !== '') return override
  if (provider === null || provider === '') return 'OPENROUTER_API_KEY'
  return `${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`
}

/* ─── infrastructure seam ──────────────────────────────────────────────────── */

/**
 * Everything that touches the world. Injected so the decision logic can be tested exhaustively —
 * every gate, every fallback — without a Postgres and without a provider account.
 *
 * That is not a testing convenience so much as a correctness one: the outcomes this module exists
 * to distinguish (`fast_forward` vs `noop`, `rejected_action` vs `noop`) are precisely the ones
 * that are impossible to provoke against real infrastructure on demand.
 */
export interface DecidePorts {
  claimOwnership(tenant: Tenant, playerId: string, simId: string): Promise<OwnershipResult>
  registerSim(
    scope: { playerId: string; simId: string },
    opts: { simName: string | null; userId: string | null },
  ): Promise<SimConfig>
  providerCredential(tenant: Tenant, key: string): Promise<string | null>

  claim(dedupeKey: string, scope: Scope, eventId: string, ttlSeconds: number): Promise<'ok' | 'duplicate'>
  acquireLease(scope: Scope, requestId: string, ttlSeconds: number): Promise<boolean>
  releaseLease(scope: Scope, requestId: string): Promise<void>

  /**
   * Persist the half-finished turn so `/v1/tools/result` can resume it (see lib/agent.ts).
   *
   * A port rather than a direct call because the act path must be able to observe a parking
   * FAILURE without a database: "the Sim still acts when parking blows up" is the one behaviour
   * here that cannot be provoked against real infrastructure on demand, and it is the one that
   * decides whether a storage fault stays a lost turn or becomes a visible game fault.
   */
  parkTurn(state: NewAgentState): Promise<boolean>

  recentActionIds(scope: Scope): Promise<string[]>
  consecutiveSameAction(scope: Scope, actionId: string): Promise<number>
  noteDecision(scope: Scope, opts: { trigger: string; actionHash: string | null }): Promise<void>
  noteLlmCall(scope: Scope, opts: { requestId: string; trigger: string }): Promise<void>
  secondsSinceLastDecision(scope: Scope): Promise<number | null>
  llmCallsLastHour(scope: Scope): Promise<number>
  recentLife(
    scope: { playerId: string; simId: string },
    opts: { upToAbsTicks: number | null },
  ): Promise<LifeEntry[]>
  spendSince(scope: Scope, since: number): Promise<string>

  generate: typeof generate
}

/**
 * Bind the ports to a real database.
 *
 * `lib/auth.ts` is reached through a lazy `import()` rather than a top-level one on purpose: it
 * imports the Drizzle schema through the `@/` alias, which only the Next build resolves. A static
 * import would make this module — and therefore every unit test of the decision logic — require a
 * bundler. The module cache makes the cost a one-off.
 */
export function defaultPorts(db: Db): DecidePorts {
  return {
    async claimOwnership(tenant, playerId, simId) {
      const { claimOwnership } = await import('./auth')
      return claimOwnership(db, tenant, playerId, simId)
    },
    registerSim: (scope, opts) => registerSim(db, scope, opts),
    async providerCredential(tenant, key) {
      const { providerCredential } = await import('./auth')
      return providerCredential(db, tenant, key)
    },

    claim: (dedupeKey, scope, eventId, ttl) => claim(db, dedupeKey, scope, eventId, ttl),
    acquireLease: (scope, requestId, ttl) => acquireLease(db, scope, requestId, ttl),
    releaseLease: (scope, requestId) => releaseLease(db, scope, requestId),
    parkTurn: (state) => parkAgentTurn(db, state),

    recentActionIds: (scope) => recentActionIds(db, scope),
    consecutiveSameAction: (scope, actionId) => consecutiveSameAction(db, scope, actionId),
    noteDecision: (scope, opts) => noteDecision(db, scope, opts),
    noteLlmCall: (scope, opts) => noteLlmCall(db, scope, opts),
    secondsSinceLastDecision: (scope) => secondsSinceLastDecision(db, scope),
    llmCallsLastHour: (scope) => llmCallsLastHour(db, scope),
    recentLife: (scope, opts) => loadRecentLife(db, scope, opts),
    spendSince: (scope, since) => spendSince(db, scope, since),

    generate,
  }
}

export interface DecideDeps {
  ports: DecidePorts
  recorder: Recorder
  /** Correlates the deferred tool result back to this decision (E3). */
  traceIndex: TraceIndex
  tenant: Tenant
  config?: Partial<DecideConfig> | undefined
  /** Off makes the record much smaller and strips the replay inputs (D7). */
  recordPrompts?: boolean | undefined
}

/* ─── the response builder, which is also the recorder ─────────────────────── */

/**
 * Build the response AND record the decision, together.
 *
 * `trace` is required and recording happens in here, so no exit path can quietly forget one (D2).
 * The dataset's whole value rests on gated and refused events being exactly as visible as acted
 * ones.
 *
 * `decision` (the wire word) and `outcome` (the recorded word) are BOTH required, with no
 * defaulting between them, because the vocabularies genuinely differ (D3) and a default is how
 * they silently converge again. Three wire values are coarser than their outcome: `noop` covers
 * `fast_forward`, `no_actions`, `rejected_action` and a genuine noop.
 */
function respond(
  trace: DecisionTrace,
  eventId: string,
  decision: string,
  outcome: DecisionOutcome,
  opts: {
    reply?: string | undefined
    provider?: string | undefined
    toolCalls?: WireToolCall[] | undefined
    usedLlm?: boolean | undefined
    actionId?: string | null | undefined
    actionLabel?: string | null | undefined
    reason?: string | null | undefined
    error?: string | null | undefined
  } = {},
): DecideResult {
  const provider = opts.provider ?? 'drive'
  trace.decision(outcome, {
    usedLlm: opts.usedLlm ?? false,
    actionId: opts.actionId ?? null,
    actionLabel: opts.actionLabel ?? null,
    reason: opts.reason ?? null,
    error: opts.error ?? null,
  })
  return {
    status: 200,
    provider,
    body: {
      request_id: eventId,
      reply: opts.reply ?? '',
      provider,
      tool_calls: opts.toolCalls ?? [],
      decision,
    },
  }
}

const errorEnvelope = (
  status: number, code: string, message: string, hint?: string,
): DecideResult => ({
  status,
  provider: null,
  body: { error: hint === undefined ? { code, message } : { code, message, hint } },
})

/** Bounded so a provider's multi-kilobyte stack trace does not become the decision row. */
const brief = (e: unknown): string =>
  (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 300)

/**
 * Serialise without ever throwing.
 *
 * B1/B4: this feeds the record, and the record may not break the decision. A circular reference
 * (providers do return objects holding their own response) or a non-finite number — valid JS,
 * invalid JSON, rejected by Postgres `jsonb` — would otherwise raise from inside the try that
 * catches provider failures, and be recorded as a provider error that never happened.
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

/* ─── entry point ──────────────────────────────────────────────────────────── */

/**
 * Decide what the Sim does about one event.
 *
 * Takes the RAW body, not a parsed one, so the trace records `available_actions` verbatim (D7):
 * without the menu it was offered, a recorded decision cannot be re-posed to another model,
 * because the set of things the Sim could even do is gone.
 */
export async function decideEvent(raw: unknown, deps: DecideDeps): Promise<DecideResult> {
  const parsed = gameEventSchema.safeParse(raw)
  if (!parsed.success) {
    return errorEnvelope(
      400,
      'INVALID_EVENT',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300),
      'the mod and the server disagree about the event schema; update the mod',
    )
  }
  const event = parsed.data
  const dedupeKey = event.dedupe_key ?? deriveDedupeKey(event)

  const trace = new DecisionTrace(deps.recorder, raw, {
    recordPrompts: deps.recordPrompts ?? true,
  })
  // NOTE the ordering, which resolves a real tension between two invariants.
  //
  // D1 wants the event recorded before any gate, so a refused event is still in the record and
  // "blocked" cannot be confused with "had nothing to say". F3 wants nothing written on behalf
  // of a tenant who has not been shown to own this Sim.
  //
  // Both hold if you notice that an ownership refusal is NOT a decision outcome — it is an
  // authentication failure. Recording it would let anyone holding *any* valid key inject rows
  // into another tenant's research record just by naming their player_id. So `begin()` moves
  // inside gatedDecide, immediately after ownership is confirmed and still ahead of every
  // POLICY gate (off_lot, fast_forward, throttled, deduped, budget…), which is what D1 is about.

  try {
    return await gatedDecide(event, dedupeKey, trace, deps)
  } catch (e) {
    // D4: a crash is an outcome. Without this the event is stored with no decision at all, which
    // reads downstream as "still in flight" — so an unstable model looks like a quiet one.
    //
    // Answered 200, not 500, deliberately: the mod turns any non-2xx into a raised exception
    // inside the game's tick, so a server-side fault would become a visible game fault. The
    // failure is not swallowed — it is in the record as `error`, with the message.
    return respond(trace, event.event_id, 'error', 'error', { error: brief(e) })
  }
}

/**
 * The pre-decision gates, then routing.
 *
 * Split from {@link decideEvent} so that every exit — including an unexpected exception — is
 * recorded exactly once.
 */
async function gatedDecide(
  event: GameEvent,
  dedupeKey: string,
  trace: DecisionTrace,
  deps: DecideDeps,
): Promise<DecideResult> {
  const { ports, tenant } = deps
  const eventId = event.event_id

  // Cheapest gate of all: pure, no I/O, and it runs BEFORE registration on purpose. Registering
  // an invalid scope would write a control-plane row keyed on the mod's "no active Sim"
  // sentinel — state keyed on `"0"`, which is exactly what this check exists to prevent.
  if (!isValidScope(event.scope)) {
    // Keyed on the mod's "no active Sim" sentinel, so it belongs to no tenant and cannot
    // pollute anyone's record. Safe to record before the ownership check.
    trace.begin({ dedupeKey, routine: isRoutine(event.type) })
    return respond(trace, eventId, 'no_sim', 'no_sim')
  }

  const playerId = event.scope.player_id
  const simId = event.scope.sim_id
  const scope: Scope = [playerId, simId]

  // Tenancy comes from the verified key (resolved by the route), never from the body. The body
  // says WHICH Sim; the key says WHOSE. A valid key naming another tenant's player_id is refused.
  const owned = await ports.claimOwnership(tenant, playerId, simId)
  if (!owned.ok) {
    // Nothing recorded on purpose (F3): writing here would let any valid key inject rows into
    // the rightful owner's research record simply by naming their player_id.
    return errorEnvelope(403, 'NOT_YOUR_SIM', 'this Sim belongs to another account')
  }

  const simName = typeof event.sim_context['sim_name'] === 'string'
    ? (event.sim_context['sim_name'] as string)
    : null
  // A lookup/upsert, not a gate — so it can precede `begin()` without weakening D1, and doing so
  // is what lets EVERY record (the event included) carry the right run identity.
  const sim = await ports.registerSim({ playerId, simId }, { simName, userId: tenant.userId })

  // C6 — the run is (sim, model, config digest). The model is a PER-SIM setting, so it has to
  // come from this Sim's config; a process-wide default would collapse every Sim onto one run
  // and average two models being compared into a single bucket.
  trace.setRunIdentity({
    provider: sim.provider,
    model: sim.model,
    params: {
      autonomy: sim.autonomy,
      maxLlmCallsPerHour: sim.maxLlmCallsPerHour,
      // Every per-Sim field that changes BEHAVIOUR belongs here. A run is keyed by
      // (sim, model, config_digest); anything omitted means two arms share a run_id and every
      // comparison across them silently averages two different experiments together.
      minResponseIntervalS: sim.minResponseIntervalS,
    },
  })

  // D1 — ownership is settled and the identity is known, so from here every gate outcome is
  // recorded against this event.
  trace.begin({ dedupeKey, routine: isRoutine(event.type) })

  // F2 — default-safe. A Sim auto-registers `unconfigured` and must not act until a human picks a
  // model and presses start. A new Sim appearing in a household must never silently spend a token,
  // so this gate sits above every path that could.
  //
  // `unconfigured`/`ready` and `stopped` are different facts and get different outcomes: one is a
  // Sim nobody has set up, the other is a Sim a human deliberately switched off. Collapsing them
  // would make "the feature was never configured" and "the operator killed it" the same row.
  if (sim.status !== 'running') {
    return sim.status === 'stopped'
      ? respond(trace, eventId, 'disabled', 'disabled')
      : respond(trace, eventId, 'unconfigured', 'unconfigured')
  }

  const config = resolveConfig(sim, deps.config ?? {})

  // Rabbithole / off-lot: the Sim is inside a building the game does not simulate, so there are
  // no affordances to choose from and nothing an act could push.
  if (!event.on_lot) return respond(trace, eventId, 'off_lot', 'off_lot')

  // D3: `noop` on the wire, `fast_forward` in the record. The ENGINE is refusing here, not the
  // model — the player fast-forwarded and autonomous decisions at speed are both useless and
  // expensive. Recording it as a plain noop would credit the model with choosing to idle.
  if (event.game_speed > 1) return respond(trace, eventId, 'noop', 'fast_forward')


  /**
   * The Sim's tempo. Above the claim because it must NOT write: a throttled event is one the Sim
   * was too busy to notice, and burning its dedupe key would silently swallow the next real
   * occurrence of the same thing once the interval had passed.
   *
   * It paces RESPONSES, not paid calls — so it sits above the drive/model split and throttles
   * both. `max_llm_calls_per_hour` already caps spend; this is the different question of whether
   * a person would plausibly react to six things in the same second, which is exactly what the
   * world hook produces on a busy lot.
   */
  if (sim.minResponseIntervalS !== null && sim.minResponseIntervalS > 0) {
    const since = await ports.secondsSinceLastDecision(scope)
    if (since !== null && since < sim.minResponseIntervalS) {
      return respond(trace, eventId, 'noop', 'throttled')
    }
  }

  // Last, because it WRITES: a claim is only spent on an event that would otherwise have been
  // acted on. Claiming above the cheaper gates would burn the key on events that were never
  // going to produce a decision, so the real one arriving inside the TTL would be deduped away.
  if (await ports.claim(dedupeKey, scope, eventId, config.dedupeTtlSeconds) === 'duplicate') {
    return respond(trace, eventId, 'deduped', 'deduped')
  }

  const ctx: DecideCtx = { event, scope, sim, config, trace, deps }
  return isRoutine(event.type) ? driveDecide(ctx) : llmDecide(ctx)
}

interface DecideCtx {
  event: GameEvent
  scope: Scope
  sim: SimConfig
  config: DecideConfig
  trace: DecisionTrace
  deps: DecideDeps
}

/* ─── the drive layer: instant, deterministic, free ────────────────────────── */

/**
 * Pick the highest-utility action from the live menu, or idle.
 *
 * No hard-coded action vocabulary: this scores whatever the game currently affords by
 * need-utility, so it keeps working across pack updates that add affordances nobody here has
 * heard of.
 *
 * `usedLlm` is true when we arrive as a FALLBACK after a real model call. Defaulting it to false
 * would make the decision row claim no model was involved while an `llm_call` row for that same
 * decision sits next to it, and the per-model cost attribution would be quietly wrong.
 */
async function driveDecide(ctx: DecideCtx, usedLlm = false): Promise<DecideResult> {
  const { event, scope, config, trace, deps } = ctx
  const { ports } = deps
  const eventId = event.event_id

  const actions = parseActions(event.available_actions)
  // Menu shape is cheap, and it is the only way to tell "the Sim had nothing to do" apart from
  // "the Sim declined a rich menu" when two runs are compared later. `ranked` is deliberately not
  // passed: on the LLM→drive fallback the model WAS offered a ranked menu, and re-recording 0
  // here would erase it.
  trace.menu({
    offered: actions.length,
    blocked: countBlocked(actions, config.blockedTools),
  })

  const top = bestAction(actions, event.sim_context, {
    threshold: config.actThreshold,
    comfort: config.comfortNeed,
    critical: config.criticalNeed,
    // Deprioritise what the Sim just did, so it does not orbit one object all afternoon.
    recentIds: await ports.recentActionIds(scope),
    extraBlocked: config.blockedTools,
  })
  if (top === null) {
    return respond(trace, eventId, 'noop', 'no_actions', { usedLlm })
  }

  // Loop guard. The novelty damping in `scoreAction` only discourages a repeat; when a need is
  // critical the +100 swamps the 0.25 multiplier and the same action wins forever. This is the
  // hard stop.
  if (await ports.consecutiveSameAction(scope, top.id) >= config.maxConsecutive) {
    return respond(trace, eventId, 'loop_capped', 'loop_guard', {
      usedLlm, actionId: top.id, actionLabel: top.label,
    })
  }

  await ports.noteDecision(scope, { trigger: event.type, actionHash: top.id })
  const call: WireToolCall = { id: shortId(), name: 'act', args: { action_id: top.id } }
  trace.toolCall('act', call.args, { callId: call.id })
  // E3: the game reports this act on a LATER request carrying only the request_id. Without the
  // index the outcome is unattributable — we would know what the Sim tried and never whether it
  // worked.
  deps.traceIndex.put(eventId, trace, [call])

  return respond(trace, eventId, 'act_fast', 'drive', {
    usedLlm, actionId: top.id, actionLabel: top.label, toolCalls: [call],
  })
}

/* ─── the model layer: budgeted, leased, and safe by construction ──────────── */

async function llmDecide(ctx: DecideCtx): Promise<DecideResult> {
  const { event, scope, sim, config, trace, deps } = ctx
  const { ports } = deps
  const eventId = event.event_id

  // Budget gates, both independent of what a call would actually cost — a provider that reports
  // no usage must not become an unmetered one.
  // The money cap. Collected in the UI and stored per Sim — and until now never consulted, so a
  // Sim configured with a $5 limit would spend without bound. Checked before the call-rate cap
  // because exceeding it is the more consequential of the two.
  if (sim.budgetUsd !== null) {
    const spent = await ports.spendSince(scope, 0)
    if (exceedsBudget(spent, sim.budgetUsd)) {
      return respond(trace, eventId, 'capped', 'budget', {
        error: `budget reached: $${spent} of $${sim.budgetUsd}`,
      })
    }
  }

  if (await ports.llmCallsLastHour(scope) >= config.maxLlmCallsPerHour) {
    return respond(trace, eventId, 'capped', 'budget')
  }
  // One decision in flight per Sim. Not a mutex for its own sake: two concurrent decisions would
  // both enumerate the same menu, both act, and the Sim would visibly do two things at once.
  if (!(await ports.acquireLease(scope, eventId, config.leaseTtlSeconds))) {
    return respond(trace, eventId, 'busy', 'no_lease')
  }

  const actions = parseActions(event.available_actions)
  const ranked = rankActions(actions, event.sim_context, {
    limit: config.menuLimit,
    comfort: config.comfortNeed,
    critical: config.criticalNeed,
    recentIds: await ports.recentActionIds(scope),
    extraBlocked: config.blockedTools,
  })
  const menuText = formatActionMenu(ranked)
  trace.menu({
    offered: actions.length,
    blocked: countBlocked(actions, config.blockedTools),
    ranked: ranked.length,
    text: menuText,
  })

  // D5: whether the model was ACTUALLY invoked. Without this flag every failure inside the try —
  // building the prompt, reading the credential — was recorded as a `provider_error`, inventing
  // provider failures that never happened and making a model look unreliable when the fault was
  // entirely ours.
  let calledModel = false
  let reply: GenerateResult
  let system = ''
  let messages: { role: 'user' | 'assistant'; content: string }[] = []

  // Resolved OUTSIDE the try, because the act path below has to park it and a value scoped to the
  // try would not be there to park. Pure string derivation — nothing here can fail in a way the
  // catch below is meant to classify.
  const credentialKey = credentialKeyFor(sim.provider, config.credentialKey)

  try {
    const apiKey = await ports.providerCredential(deps.tenant, credentialKey)
    // A missing credential is OUR failure, not the provider's — hence before `calledModel`.
    if (apiKey === null || apiKey === '') throw new Error(`no credential ${credentialKey}`)
    if (sim.model === null || sim.model === '') throw new Error('no model configured')

    // The full layered prompt (lib/prompts.ts), not the stripped inline one this used to build.
    // The missing layers were the point of the design: CHARACTER SHEET so the model does not
    // re-derive who it is every turn, GOALS/ROUTINE for direction, and RECENT LIFE so it knows
    // what it just did — without which a Sim repeats itself and reads as amnesiac.
    const recent = await ports.recentLife(
      { playerId: scope[0], simId: scope[1] },
      {
        // Bounded by the CURRENT sim clock: a save reload rewinds it, and showing the Sim
        // actions from a future the reload undid makes it "remember" things that never happened.
        // abs_ticks, NOT sim_day: `sim_day` is a weekday index that wraps 0..6, so bounding on it
        // emptied the window every Sunday and never caught a same-weekday reload.
        //
        // The COERCING `asInt` from recording/models, not a local `typeof v === 'number'` one.
        // The mod ships numbers as strings in places (`sim_context.py` sends `str(now.day())`), and
        // a strict reader silently yields null — which does not fail, it just disables the reload
        // guard while the recording path, which coerces, stores a perfectly correct value. The
        // database would say the clock was fine while the Sim quietly remembered an undone future.
        // One clock reader, shared.
        upToAbsTicks: asInt(event.game_time['abs_ticks']),
      },
    )
    system = buildAutonomousPrompt({
      simContext: event.sim_context,
      event,
      actionMenu: menuText,
      profile: sim.profile ?? '',
      goalsRoutine: [sim.goals ?? '', sim.routine ?? ''].filter(Boolean).join('\n\n'),
      recentJournal: formatRecentLife(recent),
    })
    messages = [{ role: 'user', content: '(react to the event above)' }]
    const provider: ProviderConfig = {
      provider: sim.provider ?? 'openrouter',
      model: sim.model,
      apiKey,
      ...(config.baseUrl === null ? {} : { baseUrl: config.baseUrl }),
    }

    // A4: counted BEFORE the call, so a call that times out or crashes still counts against the
    // per-hour cap. Counting after would make a failing provider free and let a retry storm run
    // the budget to zero without ever incrementing it.
    await ports.noteLlmCall(scope, { requestId: eventId, trigger: event.type })
    calledModel = true

    reply = await ports.generate(provider, {
      system,
      messages,
      maxTokens: config.maxTokens,
      ...(ranked.length > 0 ? { tools: [buildActTool(ranked)] } : {}),
    })
  } catch (e) {
    if (calledModel) {
      // A genuine provider failure. Per-model error and timeout rates are first-class data.
      trace.llmCall(null, { outcome: 'provider_error', error: brief(e) })
    } else {
      // Local fault: a missing credential, no model configured, a prompt that would not build.
      // NO `llm_call` row is written here — not even one marked failed. The call never happened,
      // and a row for it would both invent a provider failure and inflate the per-model call
      // count that the cost comparison is computed from (D5). The fault is attached to the
      // decision instead, where it belongs.
      trace.noteError(`prompt_build: ${brief(e)}`)
    }
    // Hand the lease back before falling through, or this Sim is `no_lease` until the TTL expires.
    await ports.releaseLease(scope, eventId)
    // Keep the Sim alive: a dead provider should degrade autonomy, not stop it.
    return driveDecide(ctx, calledModel)
  }

  // OUTSIDE the try, on purpose (B1). This is the exact shape of the worst defect found in the
  // original: recording ran inside the decision's try, a provider returned a float cost, record
  // construction threw, it was caught as a PROVIDER FAILURE, the Sim was rerouted to the drive
  // layer, and the record then claimed `used_llm: false`. Recording was rewriting the experiment
  // it exists to observe. Nothing that only feeds the record may sit inside that catch.
  // Spread, not passed directly: `CallMetaLike` is intentionally open-ended so it accepts any
  // adapter's metadata, and an `interface` has no implicit index signature to match it.
  trace.llmCall({ ...reply.meta }, {
    promptLayers: [
      { kind: 'system', text: system },
      { kind: 'action_menu', text: menuText },
    ],
    messages: safeJson(messages),
    // D6: a tool-call reply has no `.text`, so recording `.text` alone stores null exactly when
    // the model chose to act — the most interesting output there is. Serialise the whole reply.
    responseText: safeJson({ text: reply.text, tool_calls: reply.toolCalls }),
  })

  // F1, layer two, and it is not optional. `isBlocked` shaped the menu; this drops any action_id
  // the model named that was not ON that menu. Models name ids they were never offered, and
  // enumeration surfaces everything the game affords — including debug, cheat and death
  // interactions — so this is the load-bearing gate, not a belt-and-braces one.
  const actCalls = safeActCalls(reply.toolCalls, ranked)

  if (actCalls.length > 0) {
    const byId = new Map(ranked.map((a) => [a.id, a]))
    // Exactly one act reaches the game — `safeActCalls` caps arity, so this names the decision AND
    // is the whole of it. A body does one thing at a time; anything the model also asked for is
    // still in the recorded raw response, just never dispatched.
    const actionId = String(actCalls[0]?.args?.['action_id'] ?? '')
    const chosen = byId.get(actionId)

    await ports.noteDecision(scope, { trigger: event.type, actionHash: actionId })
    const calls: WireToolCall[] = actCalls.map((tc) => ({
      id: tc.id ?? '',
      name: 'act',
      args: { ...(tc.args ?? {}) },
    }))
    // E4: every act is dispatched to the game, so every act gets a row. Recording only the first
    // under-counts what the Sim actually did on exactly the replies worth measuring.
    for (const call of calls) trace.toolCall('act', call.args, { callId: call.id })
    deps.traceIndex.put(eventId, trace, calls)

    // Park the half-finished turn so /v1/tools/result can resume it (lib/agent.ts).
    //
    // The mod cannot be pushed to: this act rides back on the response below, the game runs it,
    // and the outcome arrives on a LATER request carrying only a request_id. So a turn that acts
    // is necessarily split in two, and without this the second half has nothing to resume — the
    // Sim's action runs, but the model never learns whether it worked, cannot narrate it, cannot
    // react to an action that came back `gone`, and cannot chain a second step. Every turn is one
    // blind action.
    //
    // BEFORE the response is returned, never after: the game can report the result faster than a
    // fire-and-forget write commits, and a resume that finds no row has lost the turn entirely.
    try {
      const parked = await ports.parkTurn({
        requestId: eventId,
        scope: { playerId: scope[0], simId: scope[1] },
        // Keeps the resumed call attributable to the trigger that caused it, rather than making
        // the second half of a `social_incoming` turn look like a chat turn.
        trigger: event.type,
        provider: sim.provider ?? 'openrouter',
        model: sim.model ?? '',
        // EXPLICIT, never the schema default. `agentStateSchema.credentialKey` defaults to
        // `OPENROUTER_API_KEY`, so taking the default would resume a Groq or Together Sim with a
        // credential it does not have — and the resume's missing-credential branch ends the turn
        // silently, writing no llm_call row at all. Every act by a non-OpenRouter Sim would lose
        // its second half, invisibly.
        credentialKey,
        baseUrl: config.baseUrl,
        maxTokens: config.maxTokens,
        leaseTtlSeconds: config.leaseTtlSeconds,
        // THE menu the model was given — the ranked one, not the raw list. `safeActCalls` checks
        // the resumed reply against it (F1), so re-deriving it on resume would gate against a
        // menu the model was never shown.
        menu: ranked,
        menuText,
        system,
        messages,
        pendingToolCalls: calls,
        hop: 0,
      })
      // A `false` return means the write was refused, not that it threw. The action still runs;
      // the turn just ends after one step, and that has to be visible or the resume simply looks
      // like a model that had nothing more to say.
      if (!parked) trace.noteError('park_turn: not parked, so the turn ends after one step')
    } catch (e) {
      // The Sim has ALREADY been committed to acting — the response below is what dispatches it.
      // Letting this escape would rewrite a successful act into a recorded `error` (B1, the same
      // shape as the worst defect in the port). Degrade to the pre-agent behaviour instead: the
      // action runs, the turn ends after one step, and the fault is attached to the decision.
      trace.noteError(`park_turn: ${brief(e)}`)
    }

    // The lease is deliberately still held: it is released by /v1/tools/result when the game
    // reports back, so nothing else decides for this Sim mid-action.
    return respond(trace, eventId, 'act', 'act', {
      usedLlm: true,
      provider: reply.meta.provider,
      actionId,
      actionLabel: chosen?.label ?? null,
      toolCalls: calls,
      // Models routinely say something AND act — "ugh, fine, I'll eat" plus the eat call.
      // Dropping the text whenever an action was chosen meant `ai.chat` answered with the
      // mod's "*confused Simlish noises*" fallback precisely when the Sim had most to say.
      // Also carried into the journal as the Sim's stated reason, in its own voice.
      reply: reply.text ?? '',
      reason: reply.text ?? null,
    })
  }

  // No act survived. Either the model wrote a reflection, or it named actions that do not exist.
  const text = reply.text ?? ''
  await ports.noteDecision(scope, { trigger: event.type, actionHash: null })
  await ports.releaseLease(scope, eventId)

  // D3/F1: a model that named an action the game never offered is NOT a model that chose to idle.
  // `safeActCalls` dropped those ids for safety; recording the result as a plain `noop` would hide
  // a real per-model failure mode — hallucinated affordances — inside the do-nothing bucket.
  const rejected = reply.toolCalls.length > 0
  return respond(trace, eventId, 'noop', rejected ? 'rejected_action' : 'noop', {
    usedLlm: true,
    provider: reply.meta.provider,
    reply: text,
    reason: text === '' ? null : text.slice(0, 200),
  })
}

/** Short, human-scannable id for a locally-minted tool call. Never joined on — see C5. */
const shortId = (): string => randomUUID().replace(/-/g, '').slice(0, 8)

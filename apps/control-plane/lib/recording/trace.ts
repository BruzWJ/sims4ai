/**
 * Per-request recording, in one object.
 *
 * A single request produces up to five linked records (event, observation, decision, model call,
 * tool call). Threading five ids and two clocks through every branch of the decision path by hand
 * invites exactly the quiet omission that leaves a gate unrecorded — which is how you end up with
 * a dataset where "the model chose to do nothing" and "the model was never asked" look identical.
 *
 * `DecisionTrace` owns that bookkeeping. Created once per request, it records the event
 * immediately (D1 — before any gate) and emits exactly one decision record however the request
 * ends (D2 — idempotent).
 *
 * **Every public method here is individually guarded (B1).** Guarding only the `emit` call is not
 * enough: *building* a record can throw as easily as storing one. That was the worst defect found
 * in the original — a provider returned a float cost, record construction threw inside the
 * decision's `try` block, it was caught as a **provider failure**, the Sim was rerouted to the
 * deterministic drive layer, and the record then claimed `used_llm: false`. Recording was
 * silently rewriting the experiment it exists to observe.
 */
import {
  asBool,
  asFloat,
  asInt,
  asRecord,
  asString,
  blobOf,
  jsonBlobOf,
  pick,
  simClockOf,
  uuidv7,
  type CallMetaLike,
  type DecisionOutcome,
  type SimClock,
  type TextBlob,
} from './models'
import {
  decisionRecord,
  eventRecord,
  llmCallRecordFromMeta,
  observationRecord,
  toolCallRecord,
} from './models'
import type { RunIdentity } from './models'
import type { Recorder } from './writer'

/**
 * The mod's event body, read structurally.
 *
 * Deliberately `unknown`-tolerant rather than typed against a Zod schema this module does not
 * own: the payload originates in a Python 3.7 sandbox inside the game that cannot be redeployed
 * quickly, and every field is read through {@link pick} so both `snake_case` (the wire form) and
 * `camelCase` (a parsed form) resolve. Reading one spelling yields a uniformly NULL column that
 * nobody notices until they query the data months later.
 */
export type TraceBody = Record<string, unknown>

export interface DecisionTraceOptions {
  runId?: string | null | undefined
  sessionId?: string | null | undefined
  /**
   * Whether to store prompts, menus and full contexts. Off makes the record much smaller and
   * strips the replay inputs (D7) — the shape of the decision survives, the ability to re-pose it
   * to another model does not.
   */
  recordPrompts?: boolean | undefined
  onError?: ((message: string, error: unknown) => void) | undefined
}

export class DecisionTrace {
  readonly enabled: boolean
  readonly eventUid: string
  readonly decisionUid: string
  readonly playerId: string
  readonly simId: string
  readonly clock: SimClock
  runId: string | null
  sessionId: string | null

  private readonly recorder: Recorder
  private readonly body: TraceBody
  private readonly recordPrompts: boolean
  private readonly onError: (message: string, error: unknown) => void
  private readonly t0 = performance.now()

  /** Menu shape, filled in by {@link menu} if the request gets that far. */
  private offered = 0
  private blocked = 0
  private ranked = 0
  private menuBlob: TextBlob | null = null
  private pendingError: string | null = null
  private decided = false

  private runIdentity: RunIdentity | undefined

  constructor(recorder: Recorder, body: unknown, options: DecisionTraceOptions = {}) {
    this.recorder = recorder
    this.enabled = recorder.enabled === true
    this.body = asRecord(body) ?? {}
    this.recordPrompts = options.recordPrompts ?? true
    this.runId = options.runId ?? null
    this.sessionId = options.sessionId ?? null
    this.onError =
      options.onError ??
      ((message, error) => {
        console.warn(`[recording] ${message} (decision unaffected)`, error)
      })
    // Minted up front so the decision, the model call and the tool call can all reference each
    // other before the async writer has flushed any of them (C5).
    this.eventUid = uuidv7()
    this.decisionUid = uuidv7()
    const scope = asRecord(pick(this.body, 'scope'))
    this.playerId = asString(pick(scope, 'player_id', 'playerId')) ?? ''
    this.simId = asString(pick(scope, 'sim_id', 'simId')) ?? ''
    this.clock = simClockOf(pick(this.body, 'game_time', 'gameTime'))
  }

  /** True once {@link decision} has recorded an outcome. Exposed so a wrapper can assert D2. */
  get hasDecided(): boolean {
    return this.decided
  }

  /* ─── the event, recorded before any gate ────────────────────────────────── */

  /**
   * Record the event and a snapshot of the Sim (D1).
   *
   * Call this before the gates run, so an event that is deduped, gated off-lot, throttled or
   * refused for budget is still in the record. Otherwise a run where the Sim was blocked for six
   * hours is indistinguishable from one where the model had nothing to say.
   */
  begin(options: { dedupeKey?: string | null | undefined; routine?: boolean | undefined } = {}): void {
    this.safely('begin', () => {
      if (!this.enabled) return
      const eventId = asString(pick(this.body, 'event_id', 'eventId')) ?? ''
      this.emit(
        eventRecord({
          ...this.common(),
          eventUid: this.eventUid,
          // The mod REUSES event_id on retry, so it is an identifier, not a key (E2).
          eventId,
          requestId: eventId,
          type: asString(pick(this.body, 'type')) ?? '',
          dedupeKey: options.dedupeKey ?? asString(pick(this.body, 'dedupe_key', 'dedupeKey')),
          routine: options.routine ?? false,
          onLot: asBool(pick(this.body, 'on_lot', 'onLot'), true),
          gameSpeed: asInt(pick(this.body, 'game_speed', 'gameSpeed')) ?? 0,
          payload: asRecord(pick(this.body, 'payload')) ?? {},
          // D7: the action space verbatim. Without it a recorded decision cannot be re-posed to
          // another model, because the set of things the Sim could even do is gone.
          actions: this.recordPrompts
            ? jsonBlobOf(pick(this.body, 'available_actions', 'availableActions') ?? [], 'available_actions')
            : null,
        }),
      )
      this.emitObservation()
    })
  }

  private emitObservation(): void {
    const ctx = asRecord(pick(this.body, 'sim_context', 'simContext'))
    if (ctx === null) return
    // The slow-moving half (who the Sim is) is content-addressed so it collapses to one stored
    // row until it actually changes; the volatile half lands in columns.
    const sheet = {
      traits: pick(ctx, 'traits') ?? null,
      skills: pick(ctx, 'skills') ?? null,
      relationships: pick(ctx, 'relationships') ?? null,
      career: pick(ctx, 'career') ?? null,
      age: pick(ctx, 'age') ?? null,
    }
    const mood = pick(ctx, 'mood')
    const moodRecord = asRecord(mood)
    const world = asRecord(pick(ctx, 'world')) ?? {}
    this.emit(
      observationRecord({
        ...this.common(),
        eventUid: this.eventUid,
        simName: asString(pick(ctx, 'sim_name', 'simName')),
        age: asString(pick(ctx, 'age')),
        mood: moodRecord === null ? asString(mood) : asString(pick(moodRecord, 'name')),
        moodIntensity: moodRecord === null ? null : asInt(pick(moodRecord, 'intensity')),
        needs: lowercasedNeeds(pick(ctx, 'needs')),
        career: asRecord(pick(ctx, 'career')),
        // The mod's `_get_world_state()` emits `household_funds`, not `money`, and sends no
        // location at all — reading only the obvious keys made both columns uniformly NULL.
        location: asString(pick(world, 'location', 'lot')),
        money: asFloat(pick(world, 'household_funds', 'householdFunds', 'money')),
        sheet: jsonBlobOf(sheet, 'sheet'),
        context: this.recordPrompts ? jsonBlobOf(ctx, 'sim_context') : null,
      }),
    )
  }

  /* ─── the action menu ────────────────────────────────────────────────────── */

  /**
   * Record the shape of the action space this decision was offered.
   *
   * Cheap, and the only way to prove the action space was comparable across models: a model is
   * not "more decisive" when it merely had a longer menu.
   *
   * `ranked` omitted means "leave unchanged". That matters on the LLM→drive fallback: the model
   * was offered a real ranked menu before the provider failed, and the drive layer re-recording
   * `0` would erase it.
   */
  menu(options: {
    offered: number
    blocked: number
    ranked?: number | undefined
    text?: string | null | undefined
  }): void {
    this.safely('menu', () => {
      if (!this.enabled) return
      this.offered = options.offered
      this.blocked = options.blocked
      if (options.ranked !== undefined) this.ranked = options.ranked
      if (options.text != null && options.text !== '' && this.recordPrompts) {
        this.menuBlob = blobOf(options.text, 'action_menu')
      }
    })
  }

  /**
   * Attach a fault to whatever decision is eventually recorded.
   *
   * For failures that are OURS, not the provider's (D5). `decision()` is idempotent and the
   * fallback path records the real outcome, so an error noted here would otherwise vanish
   * entirely — and a memory-recall or prompt-build failure recorded as `provider_error` corrupts
   * the per-model reliability comparison this dataset exists to support.
   */
  noteError(error: string): void {
    this.safely('noteError', () => {
      if (!this.enabled) return
      this.pendingError = error
    })
  }

  /* ─── the outcome ────────────────────────────────────────────────────────── */

  /**
   * Record how the request ended. Idempotent — only the FIRST call counts (D2), so a path that
   * both records a gate and falls through cannot double-count.
   *
   * Note the outcome vocabulary is finer than the wire's (D3): `fast_forward` and a genuine
   * `noop` are both `noop` to the mod, but recording them identically credits the model with a
   * decision the *engine* made. Likewise `rejected_action` — a model naming an action the game
   * never offered is not a model choosing to idle, and burying it in `noop` hides a real
   * per-model failure mode.
   */
  decision(
    outcome: DecisionOutcome,
    options: {
      usedLlm?: boolean | undefined
      actionId?: string | null | undefined
      actionLabel?: string | null | undefined
      reason?: string | null | undefined
      error?: string | null | undefined
    } = {},
  ): void {
    this.safely('decision', () => {
      if (!this.enabled || this.decided) return
      // Set BEFORE the emit: if building the record somehow threw, a retry would double-record.
      this.decided = true
      this.emit(
        decisionRecord({
          ...this.common(),
          decisionUid: this.decisionUid,
          eventUid: this.eventUid, // soft link — no FK between fact tables (C3)
          requestId: asString(pick(this.body, 'event_id', 'eventId')) ?? '',
          trigger: asString(pick(this.body, 'type')) ?? '',
          outcome,
          usedLlm: options.usedLlm ?? false,
          actionId: options.actionId ?? null,
          actionLabel: options.actionLabel ?? null,
          reason: options.reason ?? null,
          // Whole request, not just the model call.
          latencyMs: performance.now() - this.t0,
          actionsOffered: this.offered,
          actionsBlocked: this.blocked,
          actionsRanked: this.ranked,
          actionMenu: this.menuBlob,
          error: options.error ?? this.pendingError,
        }),
      )
    })
  }

  /* ─── the model call ─────────────────────────────────────────────────────── */

  /**
   * Record one model call: usage, cost and raw response together, since they are only meaningful
   * as a pair.
   *
   * Must be called for EVERY model call, including the resume inside the tool loop — an
   * LLM-driven action costs two calls and the original counted one (A4).
   *
   * `responseText` should be the WHOLE serialised reply, not `.text` (D6): a tool-call reply has
   * no `.text`, so reading it alone records `null` exactly when the model chose to act, which is
   * the most interesting output there is.
   */
  llmCall(
    meta: CallMetaLike | null | undefined,
    options: {
      outcome?: string | undefined
      error?: string | null | undefined
      promptLayers?: readonly { kind: string; text: string | null | undefined }[] | undefined
      memories?: unknown
      messages?: string | null | undefined
      responseText?: string | null | undefined
    } = {},
  ): void {
    this.safely('llmCall', () => {
      if (!this.enabled) return
      const layers: TextBlob[] = []
      if (this.recordPrompts) {
        for (const layer of options.promptLayers ?? []) {
          const blob = blobOf(layer.text, layer.kind)
          if (blob !== null) layers.push(blob)
        }
        // Recalled memories are part of the model's input, so replaying this decision against a
        // different model without them would not be the same decision (D7). Kept as their own
        // layer rather than folded into the prompt so they stay queryable.
        if (options.memories !== undefined && options.memories !== null) {
          const blob = jsonBlobOf(memoryTexts(options.memories), 'memories')
          if (blob !== null) layers.push(blob)
        }
      }
      this.emit(
        llmCallRecordFromMeta(meta, {
          ...this.common(),
          decisionUid: this.decisionUid,
          outcome: options.outcome ?? 'ok',
          error: options.error ?? null,
          promptLayers: layers,
          messages: this.recordPrompts ? blobOf(options.messages, 'messages') : null,
          responseText: this.recordPrompts ? blobOf(options.responseText, 'response') : null,
        }),
      )
    })
  }

  /* ─── the dispatched action ──────────────────────────────────────────────── */

  /**
   * Record one dispatched (or completed) tool call.
   *
   * E4: call this for EVERY act in the reply. Recording only the first under-counts what the Sim
   * actually did, and a multi-act reply is exactly the case where the model's behaviour is most
   * worth measuring.
   */
  toolCall(
    name: string,
    args: Record<string, unknown>,
    options: {
      callId?: string | undefined
      status?: string | undefined
      ok?: boolean | null | undefined
      result?: Record<string, unknown> | null | undefined
      error?: string | null | undefined
    } = {},
  ): void {
    this.safely('toolCall', () => {
      if (!this.enabled) return
      this.emit(
        toolCallRecord({
          ...this.common(),
          decisionUid: this.decisionUid,
          requestId: asString(pick(this.body, 'event_id', 'eventId')) ?? '',
          toolCallId: options.callId ?? '',
          name,
          args,
          status: options.status ?? 'dispatched',
          ok: options.ok ?? null,
          result: options.result ?? null,
          error: options.error ?? null,
        }),
      )
    })
  }

  /* ─── internals ──────────────────────────────────────────────────────────── */

  /**
   * The Sim's run identity (C6) — its model, provider and behaviour-affecting settings.
   *
   * Set once the control-plane config is known, which is after registration and before any
   * gate that could produce a recorded outcome. Without it every record falls back to the
   * process-wide default and all Sims collapse onto one run.
   */
  setRunIdentity(identity: RunIdentity): void {
    this.runIdentity = identity
  }

  private common(): {
    playerId: string
    simId: string
    runId: string | null
    sessionId: string | null
    clock: SimClock
    runMeta: RunIdentity | undefined
  } {
    return {
      playerId: this.playerId,
      simId: this.simId,
      runId: this.runId,
      sessionId: this.sessionId,
      clock: this.clock,
      runMeta: this.runIdentity,
    }
  }

  private emit(record: Parameters<Recorder['emit']>[0]): void {
    try {
      this.recorder.emit(record)
    } catch (error) {
      // `emit` is already contractually non-raising; this is belt and braces for a custom
      // Recorder that breaks the contract.
      this.onError('emit failed', error)
    }
  }

  /**
   * Make a recording method incapable of raising into the decision path (B1).
   *
   * The guard wraps the WHOLE method body — record construction included — because that is where
   * the original threw.
   */
  private safely(what: string, fn: () => void): void {
    try {
      fn()
    } catch (error) {
      try {
        this.onError(`recording failed in ${what}`, error)
      } catch {
        /* even the error handler is not allowed to break a decision */
      }
    }
  }
}

/* ─── correlating the deferred tool result ─────────────────────────────────── */

interface TraceIndexEntry {
  decisionUid: string
  playerId: string
  simId: string
  runId: string | null
  sessionId: string | null
  clock: SimClock
  t0: number
  argsById: Map<string, Record<string, unknown>>
}

export interface DispatchedCall {
  id?: string | undefined
  name?: string | undefined
  args?: Record<string, unknown> | undefined
}

/**
 * Correlates a deferred tool result back to the decision that dispatched it (E3).
 *
 * An `act` is dispatched on one request and reported by the game on a *later* one, carrying only
 * a `request_id`. Without this map every action outcome is unattributable — you know what the Sim
 * tried and never whether it worked.
 *
 * Bounded and LRU-evicting: a result that never arrives must not leak memory, and a stale entry is
 * worth less than a live one.
 */
export class TraceIndex {
  private readonly max: number
  private readonly items = new Map<string, TraceIndexEntry>()

  constructor(maxEntries = 512) {
    this.max = maxEntries
  }

  /**
   * Register a dispatch. `calls` are the tool calls sent to the game, keyed by their id so the
   * later result can be matched back to the args that produced it.
   *
   * Re-registering the SAME `requestId` is expected — the mod's tool loop reuses one request id
   * across round trips. `t0` is refreshed on every put so a chained loop reports **per-hop**
   * latency instead of a total that grows with every iteration (E3).
   */
  put(requestId: string, trace: DecisionTrace, calls: readonly DispatchedCall[] = []): void {
    if (!trace.enabled || requestId === '') return
    const argsById = new Map<string, Record<string, unknown>>()
    for (const call of calls) argsById.set(String(call.id ?? ''), { ...(call.args ?? {}) })
    this.items.delete(requestId)
    this.items.set(requestId, {
      decisionUid: trace.decisionUid,
      playerId: trace.playerId,
      simId: trace.simId,
      runId: trace.runId,
      sessionId: trace.sessionId,
      clock: trace.clock,
      t0: performance.now(),
      argsById,
    })
    while (this.items.size > this.max) {
      const oldest = this.items.keys().next()
      if (oldest.done === true) break
      this.items.delete(oldest.value)
    }
  }

  /** Look up WITHOUT removing — a chained tool loop reports more than once. */
  get(requestId: string): TraceIndexEntry | null {
    const entry = this.items.get(requestId)
    if (entry === undefined) return null
    this.items.delete(requestId)
    this.items.set(requestId, entry) // refresh LRU position
    return entry
  }

  get size(): number {
    return this.items.size
  }
}

export interface DeferredOptions {
  recordPrompts?: boolean | undefined
  onError?: ((message: string, error: unknown) => void) | undefined
}

function warn(options: DeferredOptions, message: string, error: unknown): void {
  try {
    ;(options.onError ?? ((m, e) => { console.warn(`[recording] ${m}`, e) }))(message, error)
  } catch {
    /* never break the tool loop */
  }
}

/**
 * Record a model call that happens on a LATER request than the decision it belongs to.
 *
 * The agent resumes on the tool-result endpoint, by which point the originating `DecisionTrace` is
 * long gone — only the `requestId` survives. Resolving through the index keeps the call bound to
 * the decision that caused it instead of orphaning it or dropping it (A4: this IS the second of
 * the two calls an LLM-driven action costs).
 *
 * Deliberately rebuilt from the stored context rather than by retaining the trace object: the
 * index would otherwise pin a whole event body — sim context plus the entire action menu — per
 * entry for the life of the process.
 */
export function recordLlmCallFor(
  recorder: Recorder,
  index: TraceIndex,
  requestId: string,
  meta: CallMetaLike | null | undefined,
  options: DeferredOptions & {
    system?: string | null | undefined
    responseText?: string | null | undefined
    outcome?: string | undefined
    error?: string | null | undefined
  } = {},
): void {
  if (!recorder.enabled) return
  try {
    const ctx = index.get(requestId)
    if (ctx === null) return
    const recordPrompts = options.recordPrompts ?? true
    const layers: TextBlob[] = []
    if (recordPrompts) {
      const systemBlob = blobOf(options.system, 'system')
      if (systemBlob !== null) layers.push(systemBlob)
    }
    recorder.emit(
      llmCallRecordFromMeta(meta, {
        decisionUid: ctx.decisionUid,
        outcome: options.outcome ?? 'ok',
        error: options.error ?? null,
        promptLayers: layers,
        responseText: recordPrompts ? blobOf(options.responseText, 'response') : null,
        playerId: ctx.playerId,
        simId: ctx.simId,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        clock: ctx.clock,
      }),
    )
  } catch (error) {
    warn(options, 'failed to record deferred llm call', error)
  }
}

/**
 * Record what the game reported back for dispatched actions. Never throws.
 *
 * One row per reported tool call (E4), carrying the args it was dispatched with — the mod keys
 * `results` by tool-call id, so a multi-act reply stays attributable per action instead of
 * collapsing into a single row with no args.
 */
export function recordToolResult(
  recorder: Recorder,
  index: TraceIndex,
  requestId: string,
  results: unknown,
  options: DeferredOptions & {
    name?: string | undefined
    /** Force a status. Omit to derive it from the mod's own vocabulary. */
    status?: string | undefined
    error?: string | null | undefined
  } = {},
): void {
  if (!recorder.enabled) return
  try {
    const ctx = index.get(requestId)
    if (ctx === null) return
    const map = asRecord(results)
    const [batchStatus, batchOk] = resultStatus(results)
    const elapsed = performance.now() - ctx.t0

    const entries: [string, Record<string, unknown>][] = []
    if (map !== null) {
      for (const [callId, value] of Object.entries(map)) {
        const payload = asRecord(value)
        if (payload !== null) entries.push([callId, payload])
      }
    }
    if (entries.length === 0) entries.push(['', {}])

    for (const [callId, payload] of entries) {
      const [status, ok] = callId === '' ? [batchStatus, batchOk] : resultStatus({ [callId]: payload })
      recorder.emit(
        toolCallRecord({
          decisionUid: ctx.decisionUid,
          requestId,
          name: options.name ?? 'act',
          args: ctx.argsById.get(callId) ?? {},
          toolCallId: callId,
          status: options.status ?? status,
          ok,
          result: Object.keys(payload).length > 0 ? payload : map,
          error: options.error ?? asString(pick(payload, 'error')),
          // Per-hop, because TraceIndex.put refreshed t0 on this dispatch (E3).
          latencyMs: elapsed,
          playerId: ctx.playerId,
          simId: ctx.simId,
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          clock: ctx.clock,
        }),
      )
    }
  } catch (error) {
    warn(options, 'failed to record tool result', error)
  }
}

/* ─── the mod's result vocabulary ──────────────────────────────────────────── */

/**
 * The vocabulary the mod actually speaks.
 *
 * `available_actions.execute()` returns `{status: "acted"|"failed"|"gone"|"unavailable"|
 * "no_career"}` and `tool_executor.execute()` returns a bare `{error: "..."}` when a tool raises
 * or is unknown. **Nothing anywhere emits an `ok` key.** The original checked for exactly that, so
 * every action recorded as having succeeded and the dataset's entire action-success signal was
 * fabricated (E1).
 */
const ACTED = 'acted'
const FAILED_STATUSES: ReadonlySet<string> = new Set([
  'failed',
  'gone',
  'unavailable',
  'no_career', 'not_available', 'unsupported',
])

/**
 * Reduce the mod's per-tool-call results to `[status, ok]`.
 *
 * The RAW status is preserved rather than collapsed to a boolean, because *why* an action failed
 * is the interesting part: `gone` (the world changed under the Sim between menu build and
 * execution) is a different phenomenon from `failed` (the engine refused the push). The boolean is
 * derived alongside it, never instead of it.
 */
export function resultStatus(results: unknown): [status: string, ok: boolean | null] {
  const map = asRecord(results)
  if (map === null || Object.keys(map).length === 0) return ['unknown', null]

  const statuses: string[] = []
  let ok: boolean | null = null
  for (const value of Object.values(map)) {
    const entry = asRecord(value)
    if (entry === null) continue
    const status = (asString(pick(entry, 'status')) ?? '').toLowerCase()
    if (status === '' && pick(entry, 'error') !== undefined) {
      // `tool_executor.execute()` raised: `{error: "..."}` with no status at all.
      statuses.push('error')
      ok = false
      continue
    }
    if (status !== '') {
      statuses.push(status)
      if (FAILED_STATUSES.has(status)) ok = false
      else if (status === ACTED && ok === null) ok = true
      continue
    }
    // No status and no error. `ok` is NOT part of the mod's vocabulary today — tolerated only
    // for forward-compatibility, and never as the primary signal.
    const legacyOk = pick(entry, 'ok')
    if (legacyOk === false) {
      statuses.push('failed')
      ok = false
    } else if (legacyOk === true && ok === null) {
      statuses.push('ok')
      ok = true
    }
  }
  if (statuses.length === 0) return ['unknown', null]

  // Report the WORST outcome in the batch — one failed act makes the dispatch a failure.
  for (const s of statuses) {
    if (FAILED_STATUSES.has(s) || s === 'error') return [s, false]
  }
  return [statuses[0] ?? 'unknown', ok]
}

/* ─── helpers ──────────────────────────────────────────────────────────────── */

/**
 * Lowercased need percentages.
 *
 * Matches `needsPct()` in lib/actions.ts: the mod emits friendly names ("Hunger") while every
 * consumer lowercases, so recording them verbatim left the observation in a different key space
 * from the scoring input and from the action commodities — making the two impossible to join.
 */
function lowercasedNeeds(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  const src = asRecord(raw)
  if (src === null) return out
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === 'boolean') continue
    const n = asFloat(v)
    if (n !== null) out[k.toLowerCase()] = n
  }
  return out
}

/**
 * Memory providers return their own shapes (strings, dicts, or objects with `.text`). Normalise
 * to plain strings so the record does not depend on which provider was configured.
 */
function memoryTexts(memories: unknown): string[] {
  if (!Array.isArray(memories)) return []
  return memories.map((m) => {
    if (typeof m === 'string') return m
    const rec = asRecord(m)
    if (rec !== null) return asString(pick(rec, 'text', 'memory')) ?? JSON.stringify(rec)
    return asString(m) ?? ''
  })
}

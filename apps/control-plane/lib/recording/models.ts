/**
 * The research record: what we persist about a Sim's life so a run can be analysed — or replayed
 * against a different model — long after the game is closed.
 *
 * Read docs/PORTING.md §A and §C before changing anything here. The properties that must survive:
 *
 * - **Two clocks on every fact (C4).** `ts` is wall time — orderable, safe to sort and partition
 *   by. The sim clock (`simDay`/`simHour`/`saveGen`) *goes backwards* when the player reloads a
 *   save, so it must never be used for ordering. Both are recorded because only the sim clock
 *   explains the Sim's behaviour and only wall time can order it.
 * - **Ids are UUIDv7, minted client-side (C5).** Time-ordered, so index locality holds; ours, so
 *   a child record can reference a parent the async writer has not flushed yet.
 * - **Cost is an exact decimal string, never a float (A1).**
 * - **`reasoningTokens` ⊂ `completionTokens` (A2).** Adding them double-charges reasoning models.
 * - **Large repeated text is content-addressed.** The system prompt is ~2.5 KB and byte-identical
 *   on every call forever; inline it and it dominates the dataset.
 *
 * Records are plain data — no classes, no validation layer. That is deliberate: record
 * *construction* sits on the decision path, and a validator that can throw there is exactly the
 * B1 defect this port exists to avoid. The factories below coerce rather than reject.
 */
import { createHash, randomBytes } from 'node:crypto'

// Type-only: erased at runtime, so nothing here pulls in Drizzle or a database connection.
import type { DecisionOutcome } from '../../../../packages/db/index'

export type { DecisionOutcome }

/* ─── ids ──────────────────────────────────────────────────────────────────── */

/**
 * A time-ordered UUIDv7 (C5).
 *
 * Node 24 ships `crypto.randomUUID()` but that is v4 — random, so it destroys index locality on
 * every fact table at once. There is no `uuidv7` in stdlib, so lay the bits out per RFC 9562
 * §5.7: 48-bit big-endian unix-ms, 4-bit version, 12 bits random, 2-bit variant, 62 bits random.
 *
 * Ordering is **millisecond-granular** — this omits the optional monotonic counter, so ids minted
 * within the same millisecond have no defined order. That is all index locality needs, and
 * nothing may join on id order: records link by explicit id and time comes from `ts`.
 *
 * `ms` is injectable purely so tests can assert ordering without sleeping.
 */
export function uuidv7(ms: number = Date.now()): string {
  const bytes = randomBytes(16)
  // A DataView over the exact slice: `randomBytes` returns a Buffer over a pooled ArrayBuffer,
  // so byteOffset is not necessarily 0.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const t = Math.max(0, Math.floor(ms))
  view.setUint16(0, Math.floor(t / 0x1_0000_0000) & 0xffff)
  view.setUint32(2, t % 0x1_0000_0000)
  view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x70) // version 7
  view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80) // variant 0b10
  const h = bytes.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/* ─── JSON that Postgres will accept ───────────────────────────────────────── */

/**
 * Deep-sanitise a value so it can safely become `jsonb` (B4).
 *
 * `NaN` and `Infinity` are valid JavaScript numbers and valid JS *object* members, but they are
 * NOT valid JSON and Postgres rejects them from `jsonb`. One non-finite float in one `simContext`
 * aborts the whole 100-record transaction, fails every retry deterministically, and drops the
 * entire batch. Sanitise rather than lose 100 records to one bad number.
 *
 * `JSON.stringify` alone is not enough: it maps a *nested* `NaN` to `null` but **throws** on a
 * `BigInt`, and the drivers may serialise the object themselves rather than going through our
 * `stringify`. Normalising the value up front makes the result independent of who serialises it.
 */
export function jsonSafe(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || value === undefined) return null
  switch (typeof value) {
    case 'number':
      return Number.isFinite(value) ? value : null
    case 'bigint':
      // Beyond 2^53 a JSON number is lossy, so a string is the honest representation.
      return value.toString()
    case 'string':
    case 'boolean':
      return value
    case 'function':
    case 'symbol':
      return null
    default:
      break
  }
  const obj = value as object
  if (obj instanceof Date) return Number.isFinite(obj.getTime()) ? obj.toISOString() : null
  // A cycle would otherwise recurse until the stack dies — on the writer task, taking the
  // process with it.
  if (seen.has(obj)) return null
  seen.add(obj)
  try {
    if (Array.isArray(obj)) return obj.map((v) => jsonSafe(v, seen))
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = jsonSafe(v, seen)
    }
    return out
  } finally {
    seen.delete(obj)
  }
}

/**
 * Deterministic JSON: object keys sorted at every depth, non-finite numbers nulled.
 *
 * Content addressing depends on it. Serialise the same state with keys in a different order and
 * you get a different digest, so the blob store fills with duplicates that differ only in key
 * order — which defeats the entire point of storing the 2.5 KB prompt once.
 *
 * Returns `null` (never throws) for anything unserialisable; the caller then simply records no
 * blob, which is strictly better than failing a decision. See B1.
 */
export function stableStringify(value: unknown): string | null {
  try {
    return JSON.stringify(sortDeep(jsonSafe(value)))
  } catch {
    return null
  }
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(src).sort()) out[k] = sortDeep(src[k])
    return out
  }
  return value
}

/* ─── content-addressed text ───────────────────────────────────────────────── */

/**
 * A chunk of text stored once and referenced by digest.
 *
 * The digest is computed here, on the request path, so the writer can consult its process-local
 * seen-cache and skip the round trip entirely for text it has already stored — the ~2.5 KB
 * personality block is byte-identical on every single call.
 */
export interface TextBlob {
  readonly digest: string
  readonly body: string
  readonly kind: string
}

export function blobOf(body: string | null | undefined, kind = ''): TextBlob | null {
  if (body === null || body === undefined || body === '') return null
  return { digest: createHash('sha256').update(body, 'utf8').digest('hex'), body, kind }
}

/** Blob of a value's deterministic JSON — the form every structured replay input is stored in. */
export function jsonBlobOf(value: unknown, kind = ''): TextBlob | null {
  return blobOf(stableStringify(value), kind)
}

const encoder = new TextEncoder()

/** Stored alongside the body so a size query does not have to read every blob. */
export function blobByteLength(blob: TextBlob): number {
  return encoder.encode(blob.body).length
}

/* ─── the sim clock ────────────────────────────────────────────────────────── */

/** In-game time. Non-monotonic by nature — a save reload rewinds it, so never order by it (C4). */
export interface SimClock {
  simDay: number | null
  simHour: number | null
  absTicks: number | null
  saveGen: string
}

export const EMPTY_CLOCK: SimClock = { simDay: null, simHour: null, absTicks: null, saveGen: '' }

/**
 * Read the mod's `game_time` payload.
 *
 * Accepts both `sim_day` and `simDay`: the mod speaks snake_case on the wire, but whether the
 * route hands us the raw body or a camel-cased parse is not this module's business, and reading
 * only one spelling leaves every sim-clock column silently NULL.
 */
export function simClockOf(gameTime: unknown): SimClock {
  const gt = asRecord(gameTime)
  return {
    simDay: asInt(pick(gt, 'sim_day', 'simDay')),
    simHour: asInt(pick(gt, 'sim_hour', 'simHour')),
    absTicks: asInt(pick(gt, 'abs_ticks', 'absTicks')),
    saveGen: asString(pick(gt, 'save_gen', 'saveGen')) ?? '',
  }
}

/* ─── money and tokens ─────────────────────────────────────────────────────── */

/**
 * Cost as an exact decimal string (A1).
 *
 * Providers report cost as a decimal. `parseFloat` puts binary rounding into money and the error
 * accumulates over thousands of calls, so the string is kept verbatim and Postgres `numeric(14,8)`
 * holds it.
 *
 * Input is tolerated liberally on purpose: a provider that sends a JSON *number* should still be
 * recorded, because dropping the whole call record is far worse than storing a coerced value.
 * Anything that is not decimal-shaped becomes `null` rather than being passed through — a junk
 * string reaching a `numeric` column aborts the transaction and takes the batch with it (B3/B4).
 */
export function costString(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return Number.isFinite(value) ? plainDecimal(value) : null
  const raw = typeof value === 'string' ? value.trim() : String(value).trim()
  if (raw === '') return null
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(raw)) return null
  return /e/i.test(raw) ? plainDecimal(Number(raw)) : raw
}

/**
 * Positional notation, never exponential.
 *
 * `String(1e-7)` is `"1e-7"`. Postgres accepts that for `numeric`, but the value then no longer
 * round-trips as the same *string*, and every downstream comparison of a recorded cost is a
 * string comparison.
 */
function plainDecimal(n: number): string {
  const s = String(n)
  if (!/e/i.test(s)) return s
  if (!Number.isFinite(n) || Math.abs(n) >= 1e21) return s // out of range for a cost; leave as-is
  return n.toFixed(20).replace(/0+$/, '').replace(/\.$/, '')
}

/**
 * Token usage.
 *
 * `reasoningTokens` is a SUBSET of `completionTokens`, and `cachedPromptTokens` a subset of
 * `promptTokens` (A2). They are recorded for analysis and must never be *added* to the totals.
 */
export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  reasoningTokens: number
  cachedPromptTokens: number
}

export const EMPTY_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  reasoningTokens: 0,
  cachedPromptTokens: 0,
}

/**
 * Normalise whatever shape a provider reports usage in.
 *
 * A2 lives here: when the provider gives no total we derive `prompt + completion` and **stop**.
 * Folding in `reasoningTokens` looks like completeness and double-charges every reasoning model —
 * 1200 prompt + 80 completion (of which 50 reasoning) is 1280 tokens, not 1330.
 *
 * Ollama is why the top level is read as well as `usage`: its counts sit at the top of the
 * response, not in a `usage` object (PORTING.md §G).
 */
export function usageOf(raw: unknown): TokenUsage {
  const top = asRecord(raw)
  const u = asRecord(pick(top, 'usage')) ?? top
  const promptTokens =
    asInt(pick(u, 'prompt_tokens', 'promptTokens', 'input_tokens', 'inputTokens', 'prompt_eval_count')) ?? 0
  const completionTokens =
    asInt(pick(u, 'completion_tokens', 'completionTokens', 'output_tokens', 'outputTokens', 'eval_count')) ?? 0
  const reasoningTokens =
    asInt(pick(u, 'reasoning_tokens', 'reasoningTokens')) ??
    asInt(pick(asRecord(pick(u, 'completion_tokens_details', 'completionTokensDetails')), 'reasoning_tokens', 'reasoningTokens')) ??
    0
  const cachedPromptTokens =
    asInt(pick(u, 'cached_prompt_tokens', 'cachedPromptTokens', 'cached_tokens', 'cachedTokens')) ??
    asInt(pick(asRecord(pick(u, 'prompt_tokens_details', 'promptTokensDetails')), 'cached_tokens', 'cachedTokens')) ??
    0
  return {
    promptTokens,
    completionTokens,
    // A2: prompt + completion only. reasoning ⊂ completion, cached ⊂ prompt.
    totalTokens: asInt(pick(u, 'total_tokens', 'totalTokens')) ?? promptTokens + completionTokens,
    reasoningTokens,
    cachedPromptTokens,
  }
}

/* ─── the facts ────────────────────────────────────────────────────────────── */

/** Fields every recorded fact carries: who, which run, and both clocks (C4). */
export interface Fact {
  /** Wall clock. The ONLY safe ordering key. */
  ts: Date
  playerId: string
  simId: string
  runId: string | null
  sessionId: string | null
  clock: SimClock
  /**
   * The run identity for THIS Sim (C6).
   *
   * Carried per record, not per process, because the model is a per-Sim setting: one server
   * serves many Sims on different models at once. Resolving the run from a process-global value
   * collapsed every Sim onto one run whose `model` was the empty string, so two models being
   * compared were averaged into a single bucket — the precise outcome C6 exists to prevent.
   */
  runMeta?: RunIdentity | undefined
}

/** What makes a run distinct: the model, and everything else that changes behaviour. */
export interface RunIdentity {
  provider?: string | null | undefined
  model?: string | null | undefined
  params?: Record<string, unknown> | undefined
  codeVersion?: string | null | undefined
}

/**
 * One event received from the mod, recorded *before* any gate runs (D1) — so events that are
 * deduped, gated off-lot, or refused for budget are still part of the record. A run where the Sim
 * was blocked for six hours must be distinguishable from one where the model had nothing to say.
 */
export interface EventRecord extends Fact {
  kind: 'event'
  eventUid: string
  /** The mod's own id. A retry REUSES it, so it is NOT unique — never dedupe on it (E2). */
  eventId: string
  requestId: string
  type: string
  /** ROUTINE (drive layer) vs INTERESTING (model) routing. */
  routine: boolean
  dedupeKey: string | null
  onLot: boolean
  gameSpeed: number
  payload: Record<string, unknown>
  /**
   * The action space the game offered, verbatim and content-addressed (D7). The single most
   * important replay input: without it a recorded decision cannot be re-posed to another model,
   * because the set of things the Sim could even do is gone. Recorded on EVERY event, including
   * gated ones — the drive path builds no formatted menu at all.
   */
  actions: TextBlob | null
}

/** The spine: one row per request outcome, linking the event to what happened. */
export interface DecisionRecord extends Fact {
  kind: 'decision'
  decisionUid: string
  /** Soft link only — there is no FK between fact tables (C3). */
  eventUid: string | null
  requestId: string
  trigger: string
  outcome: DecisionOutcome
  usedLlm: boolean
  actionId: string | null
  actionLabel: string | null
  /** The Sim's stated reason, in its own voice. */
  reason: string | null
  /** Whole request, not just the model call. */
  latencyMs: number
  /** Menu shape — the only way to prove the action space was comparable across models. */
  actionsOffered: number
  actionsBlocked: number
  actionsRanked: number
  actionMenu: TextBlob | null
  error: string | null
}

/**
 * One model call. Raw response and token usage live together deliberately: they are only
 * meaningful as a pair.
 */
export interface LlmCallRecord extends Fact {
  kind: 'llm_call'
  callUid: string
  decisionUid: string | null
  provider: string
  /** The model ACTUALLY served, which can differ from the one requested (PORTING.md §G). */
  model: string
  generationId: string | null
  finishReason: string | null
  attempt: number
  latencyMs: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** ⊂ completionTokens. Never add it to the total (A2). */
  reasoningTokens: number
  /** ⊂ promptTokens (A2). */
  cachedPromptTokens: number
  /** Exact decimal string; never a float (A1). */
  costUsd: string | null
  outcome: 'ok' | 'provider_error' | 'chain_exhausted' | string
  error: string | null
  /**
   * The prompt as its layer stack, not one flattened string: the static layers (personality,
   * character sheet) dedupe to a single stored row for the whole experiment, while only the
   * volatile ones (RIGHT NOW, action menu) churn.
   */
  promptLayers: TextBlob[]
  messages: TextBlob | null
  responseText: TextBlob | null
  reasoningText: TextBlob | null
  rawUsage: Record<string, unknown> | null
}

/**
 * An `act` dispatched to the game, and what the game reported back. The two halves arrive on
 * different requests, correlated by `requestId` and keyed by `toolCallId` (E3).
 */
export interface ToolCallRecord extends Fact {
  kind: 'tool_call'
  toolUid: string
  decisionUid: string | null
  requestId: string
  /**
   * The provider-assigned tool-call id. The mod keys its `results` map by this, so it is what
   * matches a dispatch row to its result row when one reply contains several acts (E4).
   */
  toolCallId: string
  name: string
  args: Record<string, unknown>
  /**
   * The mod's OWN vocabulary, preserved rather than collapsed: `acted` | `failed` | `gone` |
   * `unavailable` | `no_career` | `error` | `dispatched`. WHY an action failed is the interesting
   * part — `gone` (the world changed under the Sim between menu build and execution) is a
   * different phenomenon from `failed` (the engine refused the push). See E1.
   */
  status: string
  /** Derived success. `null` when the game has not reported yet. */
  ok: boolean | null
  result: Record<string, unknown> | null
  error: string | null
  latencyMs: number
}

/**
 * A snapshot of who the Sim is and how they are doing.
 *
 * Split deliberately into *volatile* (needs, mood — every event) and *slow* (career,
 * relationships, traits — the character sheet) so the slow half content-addresses down to one
 * stored row until the Sim actually changes.
 */
export interface ObservationRecord extends Fact {
  kind: 'observation'
  obsUid: string
  eventUid: string | null
  simName: string | null
  age: string | null
  mood: string | null
  moodIntensity: number | null
  /** Keys lowercased to match the scoring key space and action commodities. */
  needs: Record<string, number>
  career: Record<string, unknown> | null
  location: string | null
  money: number | null
  sheet: TextBlob | null
  /** The full `sim_context` as sent, for exact replay (D7). */
  context: TextBlob | null
}

export type ResearchRecord =
  | EventRecord
  | DecisionRecord
  | LlmCallRecord
  | ToolCallRecord
  | ObservationRecord

/* ─── factories ────────────────────────────────────────────────────────────── */

/** Every field optional (and explicitly `undefined`-able, for `exactOptionalPropertyTypes`). */
type Init<T> = { [K in keyof T as Exclude<K, 'kind'>]?: T[K] | undefined }

function fact(init: Init<Fact>): Fact {
  return {
    ts: init.ts ?? new Date(),
    playerId: init.playerId ?? '',
    simId: init.simId ?? '',
    runId: init.runId ?? null,
    sessionId: init.sessionId ?? null,
    clock: init.clock ?? EMPTY_CLOCK,
    // C6. This builder lists every field explicitly, so anything omitted here is dropped
    // SILENTLY — the record still typechecks and still writes, it just loses its run identity
    // and every Sim collapses onto one run whose model is the empty string.
    runMeta: init.runMeta,
  }
}

export function eventRecord(init: Init<EventRecord> = {}): EventRecord {
  return {
    kind: 'event',
    ...fact(init),
    eventUid: init.eventUid ?? uuidv7(),
    eventId: init.eventId ?? '',
    requestId: init.requestId ?? '',
    type: init.type ?? '',
    routine: init.routine ?? false,
    dedupeKey: init.dedupeKey ?? null,
    onLot: init.onLot ?? true,
    gameSpeed: init.gameSpeed ?? 0,
    payload: init.payload ?? {},
    actions: init.actions ?? null,
  }
}

export function decisionRecord(init: Init<DecisionRecord> = {}): DecisionRecord {
  return {
    kind: 'decision',
    ...fact(init),
    decisionUid: init.decisionUid ?? uuidv7(),
    eventUid: init.eventUid ?? null,
    requestId: init.requestId ?? '',
    trigger: init.trigger ?? '',
    outcome: init.outcome ?? 'noop',
    usedLlm: init.usedLlm ?? false,
    actionId: init.actionId ?? null,
    actionLabel: init.actionLabel ?? null,
    reason: init.reason ?? null,
    latencyMs: init.latencyMs ?? 0,
    actionsOffered: init.actionsOffered ?? 0,
    actionsBlocked: init.actionsBlocked ?? 0,
    actionsRanked: init.actionsRanked ?? 0,
    actionMenu: init.actionMenu ?? null,
    error: init.error ?? null,
  }
}

/**
 * `costUsd` widens to `unknown` on the way IN, deliberately.
 *
 * A1 says be tolerant on input: a provider that reports a JSON number, or a `Decimal`-ish object,
 * must still be recorded, because dropping the whole call record is far worse than storing a
 * coerced value. {@link costString} does the narrowing. Forcing the caller to narrow instead would
 * push a throwable coercion onto the decision path — which is B1.
 */
export type LlmCallInit = Omit<Init<LlmCallRecord>, 'costUsd'> & { costUsd?: unknown }

export function llmCallRecord(init: LlmCallInit = {}): LlmCallRecord {
  return {
    kind: 'llm_call',
    ...fact(init),
    callUid: init.callUid ?? uuidv7(),
    decisionUid: init.decisionUid ?? null,
    provider: init.provider ?? '',
    model: init.model ?? '',
    generationId: init.generationId ?? null,
    finishReason: init.finishReason ?? null,
    attempt: init.attempt ?? 1,
    latencyMs: init.latencyMs ?? 0,
    promptTokens: init.promptTokens ?? 0,
    completionTokens: init.completionTokens ?? 0,
    totalTokens: init.totalTokens ?? 0,
    reasoningTokens: init.reasoningTokens ?? 0,
    cachedPromptTokens: init.cachedPromptTokens ?? 0,
    // A1 again at the boundary: whatever a caller hands us becomes a decimal string or nothing.
    costUsd: costString(init.costUsd),
    outcome: init.outcome ?? 'ok',
    error: init.error ?? null,
    promptLayers: init.promptLayers ?? [],
    messages: init.messages ?? null,
    responseText: init.responseText ?? null,
    reasoningText: init.reasoningText ?? null,
    rawUsage: init.rawUsage ?? null,
  }
}

/**
 * The provider-response half of an `LlmCallRecord`.
 *
 * Kept tolerant (`unknown` in, coerced out) because it reads a shape produced by whichever
 * provider adapter served the call. A stricter signature would push the coercion into the caller
 * — which is on the decision path, where a throw becomes a misattributed provider failure (B1).
 */
export interface CallMetaLike {
  provider?: unknown
  model?: unknown
  generationId?: unknown
  finishReason?: unknown
  attempt?: unknown
  latencyMs?: unknown
  usage?: unknown
  costUsd?: unknown
  reasoningText?: unknown
  rawUsage?: unknown
  [key: string]: unknown
}

/** Build a call record from a provider adapter's metadata plus the trace's own fields. */
export function llmCallRecordFromMeta(
  meta: CallMetaLike | null | undefined,
  init: LlmCallInit = {},
): LlmCallRecord {
  const m = asRecord(meta) ?? {}
  const usage = usageOf(pick(m, 'usage') ?? m)
  return llmCallRecord({
    ...init,
    provider: init.provider ?? asString(pick(m, 'provider')) ?? '',
    // What came BACK, not what was asked for — providers may serve a different model (§G).
    model: init.model ?? asString(pick(m, 'model')) ?? '',
    generationId: init.generationId ?? asString(pick(m, 'generationId', 'generation_id', 'id')),
    finishReason: init.finishReason ?? asString(pick(m, 'finishReason', 'finish_reason')),
    attempt: init.attempt ?? asInt(pick(m, 'attempt')) ?? 1,
    latencyMs: init.latencyMs ?? asFloat(pick(m, 'latencyMs', 'latency_ms')) ?? 0,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    reasoningTokens: usage.reasoningTokens,
    cachedPromptTokens: usage.cachedPromptTokens,
    costUsd: init.costUsd ?? pick(m, 'costUsd', 'cost_usd', 'cost'),
    reasoningText:
      init.reasoningText ?? blobOf(asString(pick(m, 'reasoningText', 'reasoning_text')), 'reasoning'),
    rawUsage: init.rawUsage ?? asRecord(pick(m, 'rawUsage', 'raw_usage', 'usage')),
  })
}

export function toolCallRecord(init: Init<ToolCallRecord> = {}): ToolCallRecord {
  return {
    kind: 'tool_call',
    ...fact(init),
    toolUid: init.toolUid ?? uuidv7(),
    decisionUid: init.decisionUid ?? null,
    requestId: init.requestId ?? '',
    toolCallId: init.toolCallId ?? '',
    name: init.name ?? 'act',
    args: init.args ?? {},
    status: init.status ?? 'dispatched',
    ok: init.ok ?? null,
    result: init.result ?? null,
    error: init.error ?? null,
    latencyMs: init.latencyMs ?? 0,
  }
}

export function observationRecord(init: Init<ObservationRecord> = {}): ObservationRecord {
  return {
    kind: 'observation',
    ...fact(init),
    obsUid: init.obsUid ?? uuidv7(),
    eventUid: init.eventUid ?? null,
    simName: init.simName ?? null,
    age: init.age ?? null,
    mood: init.mood ?? null,
    moodIntensity: init.moodIntensity ?? null,
    needs: init.needs ?? {},
    career: init.career ?? null,
    location: init.location ?? null,
    money: init.money ?? null,
    sheet: init.sheet ?? null,
    context: init.context ?? null,
  }
}

/* ─── tolerant readers ─────────────────────────────────────────────────────── */

/**
 * Read the first present key.
 *
 * Everything this module parses ultimately comes from the game — a Python 3.7 sandbox we do not
 * control and cannot push a fix to quickly. Reading one spelling and getting a uniformly NULL
 * column is a failure mode that has already happened here twice (`household_funds` vs `money`,
 * `sim_day` vs `simDay`), and it is invisible until someone queries the data months later.
 */
export function pick(obj: Record<string, unknown> | null, ...names: string[]): unknown {
  if (obj === null) return undefined
  for (const name of names) {
    const v = obj[name]
    if (v !== undefined && v !== null) return v
  }
  return undefined
}

export function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
}

export function asString(v: unknown): string | null {
  if (v === null || v === undefined) return null
  return typeof v === 'string' ? v : String(v)
}

export function asInt(v: unknown): number | null {
  const n = asFloat(v)
  return n === null ? null : Math.trunc(n)
}

export function asFloat(v: unknown): number | null {
  if (v === null || v === undefined || typeof v === 'boolean') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

export function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback
}

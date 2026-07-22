/**
 * The research record: what we persist about a Sim's life so a run can be analysed — or replayed
 * against a different model — long after the game is closed.
 *
 * Read docs/ARCHITECTURE.md §7-§8 before changing anything here. The properties that must survive:
 *
 * - **Two clocks on every fact (C4).** `ts` is wall time — orderable, safe to sort and partition
 *   by. The sim clock (`simDay`/`simHour`/`absTicks`) *goes backwards* when the player reloads a
 *   save, so it must never be used for ordering. Both are recorded because only the sim clock
 *   explains the Sim's behaviour and only wall time can order it.
 * - **Ids are UUIDv7, minted client-side (C5).** Time-ordered, so index locality holds; ours, so
 *   a child record can reference a parent the async writer has not flushed yet.
 * - **Cost is an exact decimal string, never a float (A1).**
 * - **`reasoningTokens` ⊂ `completionTokens` (A2).** Adding them double-charges reasoning models.
 * - **Large repeated text is content-addressed.** The system prompt is ~2.5 KB and byte-identical
 *   on every call forever; inline it and it dominates the dataset.
 *
 * Records are plain data — no classes and no parallel compatibility shape. Construction is typed
 * against the one current internal contract; only fact ids and wall time are server-generated.
 * DecisionTrace guards the whole construction boundary so a broken recorder can never affect play.
 */
import { createHash, randomBytes } from 'node:crypto'

// Type-only: erased at runtime, so nothing here pulls in Drizzle or a database connection.
import type { DecisionOutcome } from '../../../../packages/db/index'
import type { CallMeta } from '../llm'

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

/** One entry in the ordered manifest stored by `research.llm_call.prompt_layers`. */
export interface PromptLayerManifestEntry {
  readonly name: string
  readonly digest: string
}

/**
 * Content-address a prompt layer-by-layer while retaining its exact assembly order.
 *
 * The manifest is the only blob referenced by `research.llm_call.prompt_layers`. Each layer body
 * is an independent blob, so stable prefixes deduplicate even when a volatile layer changes. The
 * layer name deliberately lives in the manifest rather than in the body: reconstruction is the
 * ordered lookup `manifest.map(({ digest }) => text_blob[digest])`, with no whitespace rewriting.
 */
export function promptLayerBlobsOf(value: readonly { name: string; text: string }[]): {
  manifest: TextBlob | null
  bodies: TextBlob[]
} {
  if (value.length === 0) return { manifest: null, bodies: [] }

  const manifest: PromptLayerManifestEntry[] = []
  const bodies: TextBlob[] = []
  for (const { name, text } of value) {
    const body = blobOf(text, `prompt_layer:${name}`)
    if (body === null) throw new Error(`prompt layer ${name} has no body`)
    manifest.push({ name, digest: body.digest })
    bodies.push(body)
  }

  const manifestBlob = jsonBlobOf(manifest, 'prompt_layers')
  if (manifestBlob === null) throw new Error('prompt layer manifest could not be serialized')
  return {
    manifest: manifestBlob,
    bodies,
  }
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
}

/* ─── the facts ────────────────────────────────────────────────────────────── */

/** Fields every queued fact carries: who, immutable run identity, and both clocks (C4). */
export interface Fact {
  /** Wall clock. The ONLY safe ordering key. */
  ts: Date
  playerId: string
  simId: string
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
  runIdentity: RunIdentity | undefined
}

/** What makes a run distinct: the model, and everything else that changes behaviour. */
export interface RunIdentity {
  provider: string | null
  model: string
  configDigest: string
  params: Record<string, unknown>
  codeVersion: string | null
}

/**
 * One accepted event, recorded after ownership/status/tempo and before the recorded world gates.
 * Events deduped, gated off-lot, or refused for budget remain part of the record; events the Sim
 * never experienced (paused, throttled, or a busy heartbeat) do not.
 */
export interface EventRecord extends Fact {
  kind: 'event'
  eventUid: string
  /** The mod's own id. A retry REUSES it, so it is NOT unique — never dedupe on it (E2). */
  eventId: string
  type: string
  dedupeKey: string | null
  onLot: boolean
  gameSpeed: number
  urgent: boolean
  payload: Record<string, unknown>
  /**
   * The action space the game offered, verbatim and content-addressed (D7). The single most
   * important replay input: without it a recorded decision cannot be re-posed to another model,
   * because the set of things the Sim could even do is gone. Recorded on EVERY event, including
   * gated ones — the drive path builds no formatted menu at all.
   */
  actions: TextBlob | null
  actionsHealth: Record<string, unknown>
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
  /** The model ACTUALLY served, which can differ from the one requested (ARCHITECTURE.md §8). */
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
  outcome: string
  error: string | null
  /**
   * The prompt as its layer stack, not one flattened string: the static layers (personality,
   * character sheet) dedupe to a single stored row for the whole experiment, while only the
   * volatile ones (RIGHT NOW, action menu) churn.
   */
  promptLayers: TextBlob | null
  /** Layer bodies referenced by `promptLayers`; persisted in `text_blob`, never as call columns. */
  promptLayerBodies: TextBlob[]
  messages: TextBlob | null
  rawResponse: TextBlob | null
  responseText: TextBlob | null
  reasoningText: TextBlob | null
  rawUsage: Record<string, unknown> | null
}

/**
 * An `act` dispatched to the game, and what the game reported back. The two halves arrive on
 * different requests, correlated by `requestId` and keyed by the wire `dispatchId` (E3).
 */
export interface ToolCallRecord extends Fact {
  kind: 'tool_call'
  /** Append-only fact identity for this phase/revision. */
  toolUid: string
  /** Stable server-owned wire identity minted once for this dispatch. */
  dispatchId: string
  phase: 'dispatch' | 'result'
  revision: number
  decisionUid: string | null
  requestId: string
  name: string
  args: Record<string, unknown>
  /**
   * `dispatch` facts use `dispatched`; `result` facts preserve the current mod vocabulary:
   * `acted` | `failed` | `gone` | `unavailable`.
   */
  status: string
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

/** One append-only generation-fenced runtime-health observation from the mod. */
export interface RuntimeHealthRecord extends Fact {
  kind: 'runtime_health'
  healthUid: string
  eventUid: string | null
  eventId: string
  zoneGeneration: number | null
  healthy: boolean
  snapshot: Record<string, unknown>
}

export type ResearchRecord =
  | EventRecord
  | DecisionRecord
  | LlmCallRecord
  | ToolCallRecord
  | ObservationRecord
  | RuntimeHealthRecord

/* ─── factories ────────────────────────────────────────────────────────────── */

type GeneratedRecordInit<T, K extends keyof T> = Omit<T, 'kind' | 'ts' | K> & {
  ts?: Date | undefined
} & { [P in K]?: T[P] | undefined }

export type EventRecordInit = GeneratedRecordInit<EventRecord, 'eventUid'>
export type DecisionRecordInit = GeneratedRecordInit<DecisionRecord, 'decisionUid'>
export type LlmCallRecordInit = GeneratedRecordInit<LlmCallRecord, 'callUid'>
export type ToolCallRecordInit = GeneratedRecordInit<ToolCallRecord, 'toolUid'>
export type ObservationRecordInit = GeneratedRecordInit<ObservationRecord, 'obsUid'>
export type RuntimeHealthRecordInit = GeneratedRecordInit<RuntimeHealthRecord, 'healthUid'>

export function eventRecord(init: EventRecordInit): EventRecord {
  return { ...init, kind: 'event', ts: init.ts ?? new Date(), eventUid: init.eventUid ?? uuidv7() }
}

export function decisionRecord(init: DecisionRecordInit): DecisionRecord {
  return {
    ...init,
    kind: 'decision',
    ts: init.ts ?? new Date(),
    decisionUid: init.decisionUid ?? uuidv7(),
  }
}

export function llmCallRecord(init: LlmCallRecordInit): LlmCallRecord {
  return { ...init, kind: 'llm_call', ts: init.ts ?? new Date(), callUid: init.callUid ?? uuidv7() }
}

type CallMetaFields =
  | 'provider'
  | 'model'
  | 'generationId'
  | 'finishReason'
  | 'attempt'
  | 'latencyMs'
  | 'promptTokens'
  | 'completionTokens'
  | 'totalTokens'
  | 'reasoningTokens'
  | 'cachedPromptTokens'
  | 'costUsd'
  | 'reasoningText'
  | 'rawUsage'

export type LlmCallFromMetaInit = Omit<LlmCallRecordInit, CallMetaFields>

/** Build a response record from the one metadata contract produced by `llm.ts`. */
export function llmCallRecordFromMeta(
  meta: CallMeta,
  init: LlmCallFromMetaInit,
): LlmCallRecord {
  return llmCallRecord({
    ...init,
    provider: meta.provider,
    // What came BACK, not what was asked for — providers may serve a different model (§G).
    model: meta.model,
    generationId: meta.generationId,
    finishReason: meta.finishReason,
    attempt: meta.attempt,
    latencyMs: meta.latencyMs,
    promptTokens: meta.usage.promptTokens,
    completionTokens: meta.usage.completionTokens,
    totalTokens: meta.usage.totalTokens,
    reasoningTokens: meta.usage.reasoningTokens,
    cachedPromptTokens: meta.usage.cachedPromptTokens,
    // Provider normalization has already produced the exact decimal string in llm.ts.
    costUsd: meta.costUsd,
    reasoningText: blobOf(meta.reasoningText, 'reasoning'),
    rawUsage: meta.rawUsage,
  })
}

export function toolCallRecord(init: ToolCallRecordInit): ToolCallRecord {
  return { ...init, kind: 'tool_call', ts: init.ts ?? new Date(), toolUid: init.toolUid ?? uuidv7() }
}

export function observationRecord(init: ObservationRecordInit): ObservationRecord {
  return { ...init, kind: 'observation', ts: init.ts ?? new Date(), obsUid: init.obsUid ?? uuidv7() }
}

export function runtimeHealthRecord(init: RuntimeHealthRecordInit): RuntimeHealthRecord {
  return {
    ...init,
    kind: 'runtime_health',
    ts: init.ts ?? new Date(),
    healthUid: init.healthUid ?? uuidv7(),
  }
}

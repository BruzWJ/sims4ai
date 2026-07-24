/**
 * The model-calling layer.
 *
 * Read docs/ARCHITECTURE.md §7-§8 before
 * changing anything that touches usage, cost, or the recorded model name — every one of those
 * was a real defect.
 *
 * The three that survive contact with the SDK badly, and how they are handled here:
 *
 *   A1  Cost is an exact decimal STRING. The SDK parses the provider's usage blob with a zod
 *       `looseObject`, so OpenRouter's non-standard `cost` field survives — but only on the
 *       PER-STEP usage. `generateText` folds steps together with `addLanguageModelUsage`, which
 *       does not carry `raw` forward, so `result.usage.raw` is always `undefined`. Cost is read
 *       from `finalStep.usage.raw`. Reading the obvious `result.usage.raw` silently records
 *       `null` cost on every single call.
 *   A2  `reasoningTokens` ⊂ `completionTokens`. Totals are computed as prompt + completion and
 *       never touch the reasoning count.
 *   G   The served model is `response.modelId`, which is not always the model requested.
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { APICallError, generateText, jsonSchema } from 'ai'
import type { JSONSchema7, ToolSet } from 'ai'
import { createHash } from 'node:crypto'

import {
  stableStringify,
  type LlmCallRequest,
  type LlmCallResult,
  type LlmCallSettlement,
} from '../../../packages/db/index'

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** ⊂ completionTokens — a subset, never an addend. ARCHITECTURE.md §8. */
  reasoningTokens: number
  /** ⊂ promptTokens — the portion served from the provider's prompt cache. */
  cachedPromptTokens: number
}

export interface CallMeta {
  provider: string
  /** The model the provider ACTUALLY served, which can differ from the one asked for. §G. */
  model: string
  generationId: string | null
  finishReason: string | null
  latencyMs: number
  usage: TokenUsage
  /** Exact decimal string. NEVER parse this into a number. ARCHITECTURE.md §7-§8. */
  costUsd: string | null
  reasoningText: string | null
  /** The verbatim usage blob, kept for re-analysis of fields we do not model yet. */
  rawUsage: Record<string, unknown> | null
}

export interface GenerateResult {
  text: string | null
  toolCalls: { id?: string; name?: string; args?: Record<string, unknown> }[]
  meta: CallMeta
}

export interface ProviderConfig {
  provider: string
  model: string
  apiKey: string
  baseUrl?: string
}

/** What this layer knows about an attempt; the run and the job it belongs to are the caller's. */
export type LlmCallAttempt = Pick<LlmCallRequest, 'provider' | 'requestedModel' | 'promptText'>

export interface GenerateOptions {
  system: string
  messages: { role: 'user' | 'assistant'; content: string }[]
  tools?: unknown
  maxTokens?: number
  timeoutMs: number
  /** Exact physical-attempt gate, invoked immediately before every provider request. */
  beginAttempt: (attempt: LlmCallAttempt) => Promise<string | null>
  /** Persist the physical provider outcome before interpreting the returned generation. */
  finishAttempt: (attemptId: string, settlement: LlmCallSettlement) => Promise<void>
}

export class LlmCapacityExhaustedError extends Error {
  readonly attemptsStarted: number
  readonly lastProviderError: unknown

  constructor(attemptsStarted: number, lastProviderError?: unknown) {
    super('per-hour model-call cap reached')
    this.name = 'LlmCapacityExhaustedError'
    this.attemptsStarted = attemptsStarted
    this.lastProviderError = lastProviderError
  }
}

/** OpenRouter fronts 400+ models behind one key; every other endpoint we serve is the same shape. */
const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'
const DEFAULT_MAX_TOKENS = 512
const MAX_ATTEMPTS = 3

/* ─── A1: money is a decimal string ────────────────────────────────────────── */

const PLAIN_DECIMAL = /^-?\d+(?:\.\d+)?$/
const SCIENTIFIC = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/

/**
 * Rewrite scientific notation as a plain decimal.
 *
 * `String(0.0000001)` is `'1e-7'`. Postgres would accept that, but the recorded string is
 * compared, summed and eyeballed downstream, so a stray exponent turns one provider's cost into
 * a different-looking value than another's for the same money.
 */
function expandExponent(s: string): string | null {
  const m = SCIENTIFIC.exec(s)
  if (m === null) return null
  const [, sign = '', intPart = '0', fracPart = '', expPart = '0'] = m
  const digits = intPart + fracPart
  // The point currently sits after intPart; the exponent slides it.
  const point = intPart.length + Number(expPart)
  let out: string
  if (point <= 0) out = `0.${'0'.repeat(-point)}${digits}`
  else if (point >= digits.length) out = digits + '0'.repeat(point - digits.length)
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`
  return sign + out.replace(/^0+(?=\d)/, '')
}

/**
 * Coerce a provider-reported cost to an exact decimal string.
 *
 * A string passes through VERBATIM — that is the whole point, and `parseFloat` here is the bug
 * A1 exists to prevent. A JSON *number* is still recorded rather than dropped (A1 is explicit
 * that losing the record is worse than a coerced value): `String(n)` is JavaScript's shortest
 * round-tripping form, so it is the most faithful decimal the double can justify.
 */
export function toDecimalString(v: unknown): string | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'bigint') return v.toString()
  if (typeof v === 'string') {
    const t = v.trim()
    if (t === '') return null
    return PLAIN_DECIMAL.test(t) ? t : expandExponent(t)
  }
  if (typeof v === 'number') {
    // NaN/Infinity are valid JS and invalid JSON; Postgres rejects both. ARCHITECTURE.md §7.
    if (!Number.isFinite(v)) return null
    const s = String(v)
    return PLAIN_DECIMAL.test(s) ? s : expandExponent(s)
  }
  return null
}

/* ─── usage ────────────────────────────────────────────────────────────────── */

function intOr0(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

/** A present, non-blank string, or null. Guards fields the SDK defaults to '' rather than omits. */
function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
}

/** The subset of the SDK's usage we read, structurally typed so no SDK type import can drift. */
interface SdkUsage {
  inputTokens?: number | undefined
  outputTokens?: number | undefined
  totalTokens?: number | undefined
  inputTokenDetails?: { cacheReadTokens?: number | undefined } | undefined
  outputTokenDetails?: { reasoningTokens?: number | undefined } | undefined
  raw?: unknown
}

/**
 * Build token counts from the one Vercel AI SDK usage contract.
 */
function readUsage(sdk: SdkUsage | null): TokenUsage {
  const promptTokens = intOr0(sdk?.inputTokens)
  const completionTokens = intOr0(sdk?.outputTokens)

  // A2: reasoning ⊂ completion and cached ⊂ prompt. Adding either into the total double-charges
  // every reasoning model. prompt + completion is the whole of it.
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    reasoningTokens: intOr0(sdk?.outputTokenDetails?.reasoningTokens),
    cachedPromptTokens: intOr0(sdk?.inputTokenDetails?.cacheReadTokens),
  }
}

/* ─── provider cache ───────────────────────────────────────────────────────── */

type CachedModel = ReturnType<ReturnType<typeof createOpenAICompatible>['chatModel']>

/**
 * Bounded, because the key space is per-credential and therefore per-tenant. An unbounded map
 * keyed on secrets is a slow memory leak that also keeps revoked keys alive in process memory.
 */
const MAX_CACHED_MODELS = 64
const modelCache = new Map<string, CachedModel>()

/**
 * The cache key includes a HASH OF THE CREDENTIAL, not just provider+model.
 *
 * Players bring their own keys, so two Sims routinely run the same provider and the same model on
 * DIFFERENT credentials. Keyed on provider+model alone, the second Sim would be handed a client
 * bound to the first Sim's key — billing the wrong account — and a rotated or revoked key would
 * keep resolving to the dead client until the process restarted. It is hashed rather than stored
 * so the key itself is safe to log or expose in a cache-size metric.
 *
 * `baseUrl` is in the key too: the same name/model/key against a different endpoint is a
 * different provider (a local vLLM proxy vs. the real one).
 */
export function providerCacheKey(cfg: ProviderConfig): string {
  const keyHash = createHash('sha256').update(cfg.apiKey).digest('hex').slice(0, 16)
  return `${cfg.provider}|${cfg.model}|${cfg.baseUrl ?? DEFAULT_BASE_URL}|${keyHash}`
}

/** Resolve (and memoise) the language model for one Sim's provider config. */
export function getModel(cfg: ProviderConfig): CachedModel {
  const key = providerCacheKey(cfg)
  const hit = modelCache.get(key)
  if (hit !== undefined) {
    // Refresh insertion order so the cap evicts the least recently used, not the oldest.
    modelCache.delete(key)
    modelCache.set(key, hit)
    return hit
  }

  const provider = createOpenAICompatible({
    name: cfg.provider,
    apiKey: cfg.apiKey,
    baseURL: cfg.baseUrl ?? DEFAULT_BASE_URL,
    // A3: `includeUsage` is deliberately NOT set. It emits `stream_options: {include_usage:true}`,
    // a deprecated no-op on OpenRouter and a 400 on Groq/Together/vLLM/LM Studio — which this
    // same adapter serves. Usage comes back unconditionally.
  })
  const model = provider.chatModel(cfg.model)

  if (modelCache.size >= MAX_CACHED_MODELS) {
    const oldest = modelCache.keys().next()
    if (oldest.done !== true) modelCache.delete(oldest.value)
  }
  modelCache.set(key, model)
  return model
}

/* ─── tools ────────────────────────────────────────────────────────────────── */

/**
 * Convert `buildActTool()`'s JSONSchema shape into an SDK tool set.
 *
 * Tools are declared WITHOUT `execute`. The mod cannot be pushed to (§G): an act rides back on
 * the response to the mod's own request and is reported on a later one. Giving a tool an
 * `execute` would make the SDK run it here and then bill a second model call to narrate a result
 * that does not exist yet.
 */
function toToolSet(tools: unknown): ToolSet | undefined {
  if (tools === null || tools === undefined) return undefined
  if (!Array.isArray(tools)) throw new TypeError('tools must use the current tool-spec array')
  const specs: unknown[] = tools
  const set: ToolSet = {}
  for (const spec of specs) {
    const rec = asRecord(spec)
    if (rec === null) throw new TypeError('tool spec must be an object')
    const name = rec['name']
    if (typeof name !== 'string' || name === '') throw new TypeError('tool spec has no name')
    if (typeof rec['description'] !== 'string') throw new TypeError('tool spec has no description')
    const parameters = asRecord(rec['parameters'])
    if (parameters === null) throw new TypeError('tool spec has no parameter schema')
    set[name] = {
      description: rec['description'],
      inputSchema: jsonSchema(parameters as JSONSchema7),
    }
  }
  return Object.keys(set).length > 0 ? set : undefined
}

/* ─── the call ─────────────────────────────────────────────────────────────── */

/** Only a transient failure is worth another attempt; a 400 is deterministic and retrying it lies. */
function isRetryable(err: unknown): boolean {
  if (APICallError.isInstance(err)) return err.isRetryable === true
  // fetch signals connection-level failure (DNS, reset, refused) as a TypeError.
  return err instanceof TypeError
}

function providerFailureDetail(err: unknown): string {
  const value = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
  return value.slice(0, 300) || 'provider request failed'
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function generate(
  cfg: ProviderConfig,
  opts: GenerateOptions,
): Promise<GenerateResult> {
  const model = getModel(cfg)
  const tools = toToolSet(opts.tools)
  const abortSignal = AbortSignal.timeout(opts.timeoutMs)
  // The exact generation input, verbatim and once. The rendered prompt, the layer manifest and
  // the message array were three views of one thing; this is the one that survives.
  const promptText = stableStringify({ system: opts.system, messages: opts.messages })

  let lastErr: unknown
  let attemptsStarted = 0
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    abortSignal.throwIfAborted()
    const attemptId = await opts.beginAttempt({
      provider: cfg.provider,
      requestedModel: cfg.model,
      promptText,
    })
    if (attemptId === null) {
      throw new LlmCapacityExhaustedError(attemptsStarted, lastErr)
    }
    attemptsStarted += 1
    const started = performance.now()
    let result: GenerateTextLike
    try {
      result = await generateText({
    // ai@7 defaults `responseBody` to false, and the provider's raw usage blob — where the
    // cost string lives — is only present when it is on. Without this, costUsd is null on
    // every call (A1) and everything else still works, so it fails silently.
    include: { responseBody: true },
        model,
        system: opts.system,
        messages: opts.messages,
        maxOutputTokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
        // Retries are ours, not the SDK's, so each one is its own recorded `llm_call` row rather
        // than an invisible retry folded into a single record.
        maxRetries: 0,
        abortSignal,
        ...(tools === undefined ? {} : { tools }),
      })
    } catch (err) {
      lastErr = err
      await opts.finishAttempt(attemptId, {
        outcome: 'error',
        error: providerFailureDetail(err),
      })
      if (abortSignal.aborted || attempt >= MAX_ATTEMPTS || !isRetryable(err)) break
      await abortableSleep(250 * 2 ** (attempt - 1), abortSignal)
      continue
    }
    const built = buildResult(cfg, result, performance.now() - started)
    await opts.finishAttempt(attemptId, { outcome: 'ok', result: llmCallResult(built) })
    return built
  }
  throw lastErr ?? abortSignal.reason
}

/** The shape of `generateText`'s result that we read; kept structural so tests can hand-build it. */
interface GenerateTextLike {
  text?: string | undefined
  reasoningText?: string | undefined
  finishReason?: string | undefined
  rawFinishReason?: string | undefined
  toolCalls?: readonly { toolCallId?: string; toolName?: string; input?: unknown }[] | undefined
  usage?: SdkUsage | undefined
  finalStep?: { usage?: SdkUsage | undefined; reasoningText?: string | undefined } | undefined
  response?: { id?: string; modelId?: string; body?: unknown } | undefined
}

/**
 * Project one reply onto the settlement the ledger stores.
 *
 * `responseText` is the WHOLE serialised reply, not `.text` (D6): a tool-call reply has no
 * `.text`, so storing that alone records `null` exactly when the model chose to act, which is the
 * most interesting output there is.
 */
function llmCallResult(reply: GenerateResult): LlmCallResult {
  const { meta } = reply
  return {
    servedModel: meta.model,
    generationId: meta.generationId,
    finishReason: meta.finishReason,
    latencyMs: meta.latencyMs,
    promptTokens: meta.usage.promptTokens,
    completionTokens: meta.usage.completionTokens,
    reasoningTokens: meta.usage.reasoningTokens,
    cachedPromptTokens: meta.usage.cachedPromptTokens,
    totalTokens: meta.usage.totalTokens,
    costUsd: meta.costUsd,
    rawUsage: meta.rawUsage,
    responseText: stableStringify({ text: reply.text, tool_calls: reply.toolCalls }),
    reasoningText: meta.reasoningText,
  }
}

export function buildResult(
  cfg: ProviderConfig,
  result: GenerateTextLike,
  wallMs: number,
): GenerateResult {
  const body = asRecord(result.response?.body)

  // A1: the raw usage blob lives on the STEP. `generateText` sums step usages with
  // `addLanguageModelUsage`, which does not carry `raw` forward, so `result.usage.raw` is
  // undefined on every call and reading it would record a null cost every time.
  const stepUsage = result.finalStep?.usage ?? null
  const rawUsage = asRecord(stepUsage?.raw)

  const usage = readUsage(stepUsage ?? result.usage ?? null)

  const costUsd = toDecimalString(rawUsage?.['cost'])

  const text = result.text ?? ''
  const reasoningText = result.finalStep?.reasoningText ?? result.reasoningText ?? null

  return {
    // D6: a tool-call reply has no text. Record null rather than '' so "the model said nothing"
    // is distinguishable from "the model chose to act".
    text: text === '' ? null : text,
    toolCalls: (result.toolCalls ?? []).map((tc) => ({
      id: tc.toolCallId ?? '',
      name: tc.toolName ?? '',
      args: asRecord(tc.input) ?? {},
    })),
    meta: {
      provider: cfg.provider,
      // §G: what the provider ACTUALLY served. OpenRouter silently reroutes to a variant or a
      // fallback model, and recording the requested id attributes those replies to the wrong
      // model for the entire run.
      // `??` alone is not enough: a provider that omits the field yields '' after the SDK's own
      // defaulting, and '' is not nullish — the record would name an empty model.
      model: nonEmpty(result.response?.modelId) ?? cfg.model,
      generationId: nonEmpty(body?.['id']) ?? nonEmpty(result.response?.id),
      // The provider's own word where it gave one; the SDK's unified value otherwise.
      finishReason: nonEmpty(result.rawFinishReason) ?? nonEmpty(result.finishReason),
      latencyMs: wallMs,
      usage,
      costUsd,
      reasoningText: reasoningText === '' ? null : reasoningText,
      rawUsage,
    },
  }
}

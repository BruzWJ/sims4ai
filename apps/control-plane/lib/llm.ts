/**
 * The model-calling layer.
 *
 * The Vercel AI SDK replaces the hand-rolled provider/chain classes from the Python sidecar, but
 * NOT the accounting properties they existed to protect. Read docs/PORTING.md §A and §G before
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

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** ⊂ completionTokens — a subset, never an addend. PORTING.md A2. */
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
  /** Which attempt produced this reply; retries count. 1 on a first-try success. */
  attempt: number
  usage: TokenUsage
  /** Exact decimal string. NEVER parse this into a number. PORTING.md A1. */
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

export interface GenerateOptions {
  system: string
  messages: { role: 'user' | 'assistant'; content: string }[]
  tools?: unknown
  maxTokens?: number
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
    // NaN/Infinity are valid JS and invalid JSON; Postgres rejects both. PORTING.md B4.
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
 * Build the token counts from the SDK's usage, falling back to the raw body.
 *
 * A missing usage block degrades to zeros. Providers omit it (LM Studio, some vLLM builds) and
 * an event is not worth failing over an accounting field.
 */
function readUsage(sdk: SdkUsage | null, raw: Record<string, unknown> | null): TokenUsage {
  let promptTokens = intOr0(sdk?.inputTokens)
  let completionTokens = intOr0(sdk?.outputTokens)

  // §G: Ollama's native API has no OpenAI-shaped `usage` object at all — the counts sit at the
  // top level under different names, so the read above yields zeros and the call looks free.
  if (promptTokens === 0 && completionTokens === 0 && raw !== null) {
    promptTokens = intOr0(raw['prompt_eval_count'])
    completionTokens = intOr0(raw['eval_count'])
  }

  // A2: reasoning ⊂ completion and cached ⊂ prompt. Adding either into the total double-charges
  // every reasoning model. prompt + completion is the whole of it.
  let totalTokens = promptTokens + completionTokens
  if (totalTokens === 0 && raw !== null) totalTokens = intOr0(raw['total_tokens'])

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    reasoningTokens: intOr0(sdk?.outputTokenDetails?.reasoningTokens),
    cachedPromptTokens: intOr0(sdk?.inputTokenDetails?.cacheReadTokens),
  }
}

/** Ollama reports every duration in NANOSECONDS. §G. */
const OLLAMA_DURATION_KEYS = [
  'total_duration', 'load_duration', 'prompt_eval_duration', 'eval_duration',
] as const
const OLLAMA_COUNT_KEYS = ['prompt_eval_count', 'eval_count'] as const

/** Salvage an Ollama-shaped body into a usage blob worth recording. */
function ollamaUsageFrom(body: Record<string, unknown> | null): Record<string, unknown> | null {
  if (body === null) return null
  const out: Record<string, unknown> = {}
  for (const k of [...OLLAMA_COUNT_KEYS, ...OLLAMA_DURATION_KEYS]) {
    if (k in body) out[k] = body[k]
  }
  return Object.keys(out).length > 0 ? out : null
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

export function clearProviderCache(): void {
  modelCache.clear()
}

export function providerCacheSize(): number {
  return modelCache.size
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
  const specs: unknown[] = Array.isArray(tools) ? tools : [tools]
  const set: ToolSet = {}
  for (const spec of specs) {
    const rec = asRecord(spec)
    if (rec === null) continue
    const name = rec['name']
    if (typeof name !== 'string') {
      // Already an SDK tool set (`{ act: tool({...}) }`) — pass it through untouched.
      Object.assign(set, rec)
      continue
    }
    set[name] = {
      description: typeof rec['description'] === 'string' ? rec['description'] : '',
      inputSchema: jsonSchema((asRecord(rec['parameters']) ?? {}) as JSONSchema7),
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export async function generate(
  cfg: ProviderConfig,
  opts: GenerateOptions,
): Promise<GenerateResult> {
  const model = getModel(cfg)
  const tools = toToolSet(opts.tools)

  let lastErr: unknown
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const started = performance.now()
    try {
      const result = await generateText({
    // ai@7 defaults `responseBody` to false, and the provider's raw usage blob — where the
    // cost string lives — is only present when it is on. Without this, costUsd is null on
    // every call (A1) and everything else still works, so it fails silently.
    include: { responseBody: true },
        model,
        system: opts.system,
        messages: opts.messages,
        maxOutputTokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
        // Retries are ours, not the SDK's, so `attempt` in the record is a real number rather
        // than an invisible 1 that hid two silent retries behind it.
        maxRetries: 0,
        ...(tools === undefined ? {} : { tools }),
      })
      return buildResult(cfg, result, performance.now() - started, attempt)
    } catch (err) {
      lastErr = err
      if (attempt >= MAX_ATTEMPTS || !isRetryable(err)) break
      await sleep(250 * 2 ** (attempt - 1))
    }
  }
  throw lastErr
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

export function buildResult(
  cfg: ProviderConfig,
  result: GenerateTextLike,
  wallMs: number,
  attempt: number,
): GenerateResult {
  const body = asRecord(result.response?.body)

  // A1: the raw usage blob lives on the STEP. `generateText` sums step usages with
  // `addLanguageModelUsage`, which does not carry `raw` forward, so `result.usage.raw` is
  // undefined on every call and reading it would record a null cost every time.
  const stepUsage = result.finalStep?.usage ?? null
  const rawUsage =
    asRecord(stepUsage?.raw) ??
    asRecord(result.usage?.raw) ??
    asRecord(body?.['usage']) ??
    ollamaUsageFrom(body)

  const usage = readUsage(stepUsage ?? result.usage ?? null, rawUsage ?? body)

  // OpenRouter reports spend on the usage blob; `total_cost` is the spelling some proxies use.
  const costUsd =
    toDecimalString(rawUsage?.['cost']) ?? toDecimalString(rawUsage?.['total_cost'])

  // §G: Ollama's durations are NANOSECONDS. Prefer the server-reported total when it is there —
  // it excludes our HTTP overhead — but only after the unit conversion, or latency reads as
  // millions of milliseconds.
  const totalNs = intOr0(rawUsage?.['total_duration'] ?? body?.['total_duration'])
  const latencyMs = totalNs > 0 ? totalNs / 1e6 : wallMs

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
      latencyMs,
      attempt,
      usage,
      costUsd,
      reasoningText: reasoningText === '' ? null : reasoningText,
      rawUsage,
    },
  }
}

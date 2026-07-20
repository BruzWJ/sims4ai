/**
 * Accounting-parity tests for the model-calling layer — docs/PORTING.md §A and §G.
 *
 * These drive the REAL AI SDK through a stubbed `fetch` rather than mocking `generateText`.
 * That is deliberate: every invariant here is lost inside the SDK's own parsing, not in our
 * mapping. A mocked `generateText` would hand us a hand-built result object and happily pass
 * while the real pipeline dropped `cost` on the floor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildResult, clearProviderCache, generate, getModel, providerCacheSize, toDecimalString } from '../llm'

const CFG = {
  provider: 'openrouter',
  model: 'anthropic/claude-sonnet-4.5',
  apiKey: 'sk-test-key',
  baseUrl: 'https://openrouter.example/api/v1',
}

const OPTS = {
  system: 'You are a Sim.',
  messages: [{ role: 'user' as const, content: 'You feel hungry.' }],
}

/** A minimal OpenAI-shaped chat completion, with whatever usage the test cares about. */
function chatResponse(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'gen-abc123',
    model: 'anthropic/claude-sonnet-4.5',
    choices: [{ message: { role: 'assistant', content: 'I make a sandwich.' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 },
    ...over,
  }
}

/** Serve one JSON body to the next fetch, and expose the request bodies that were sent. */
function stubFetch(body: unknown, status = 200): { bodies: () => Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      if (typeof init?.body === 'string') sent.push(JSON.parse(init.body) as Record<string, unknown>)
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )
  return { bodies: () => sent }
}

beforeEach(() => {
  clearProviderCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/* ─── A1: cost is an exact decimal string ──────────────────────────────────── */

describe('A1 — cost survives as an exact decimal string', () => {
  it('round-trips a STRING cost verbatim through the real SDK', async () => {
    stubFetch(
      chatResponse({
        usage: { prompt_tokens: 1200, completion_tokens: 80, cost: '0.00031415' },
      }),
    )
    const res = await generate(CFG, OPTS)
    expect(res.meta.costUsd).toBe('0.00031415')
    // The give-away that someone reached for parseFloat: 0.00031415 stringifies back the same,
    // so also assert the type, which a float would fail.
    expect(typeof res.meta.costUsd).toBe('string')
  })

  it('does NOT turn a NUMERIC cost into a lossy float', async () => {
    stubFetch(
      chatResponse({
        // Note: a JSON *number*, which is exactly what tempted the original parseFloat path.
        usage: { prompt_tokens: 1200, completion_tokens: 80, cost: 0.00031415 },
      }),
    )
    const res = await generate(CFG, OPTS)
    expect(res.meta.costUsd).toBe('0.00031415')
    expect(res.meta.costUsd).not.toMatch(/e/i)
  })

  it('records a numeric cost rather than dropping the record', async () => {
    // A1 is explicit: coerce, never discard — losing the whole call record is worse.
    expect(toDecimalString(0.1 + 0.2)).toBe('0.30000000000000004')
    // A string keeps precision a double could never hold — so it must never become one.
    expect(toDecimalString('0.000000000000000000001')).toBe('0.000000000000000000001')
  })

  it.each([
    ['0.00031415', '0.00031415'],
    ['0', '0'],
    ['12.5', '12.5'],
    ['-0.004', '-0.004'],
    [0.00031415, '0.00031415'],
    [1e-7, '0.0000001'],
    [1.5e-9, '0.0000000015'],
    [2e3, '2000'],
    [0, '0'],
    ['1e-7', '0.0000001'],
    [null, null],
    [undefined, null],
    ['', null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [{}, null],
  ])('toDecimalString(%p) -> %p', (input, expected) => {
    expect(toDecimalString(input)).toBe(expected)
  })

  it('never emits scientific notation, which would not compare equal downstream', () => {
    for (const n of [1e-7, 1e-12, 1.234e-8, 5e-21]) {
      const out = toDecimalString(n)
      expect(out).not.toMatch(/e/i)
      // and it still means the same number
      expect(Number(out)).toBe(n)
    }
  })

  it('reads cost from the STEP usage — result.usage.raw is undefined in the SDK', async () => {
    // Regression guard for the subtlest failure here: `generateText` folds step usages with
    // `addLanguageModelUsage`, which does not carry `raw` forward. Reading `result.usage.raw`
    // records a null cost on 100% of calls while every other field looks perfect.
    stubFetch(chatResponse({ usage: { prompt_tokens: 10, completion_tokens: 5, cost: '0.0002' } }))
    const res = await generate(CFG, OPTS)
    expect(res.meta.costUsd).toBe('0.0002')
    expect(res.meta.rawUsage).toMatchObject({ cost: '0.0002' })
  })

  it('is null when the provider reports no cost (local models)', async () => {
    stubFetch(chatResponse())
    const res = await generate(CFG, OPTS)
    expect(res.meta.costUsd).toBeNull()
  })
})

/* ─── A2: reasoning tokens are a subset ────────────────────────────────────── */

describe('A2 — reasoning tokens are a subset, never an addend', () => {
  it('records total 1280, not 1330, for 1200 prompt / 80 completion / 50 reasoning', async () => {
    stubFetch(
      chatResponse({
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 80,
          total_tokens: 1280,
          completion_tokens_details: { reasoning_tokens: 50 },
        },
      }),
    )
    const res = await generate(CFG, OPTS)
    expect(res.meta.usage.totalTokens).toBe(1280)
    expect(res.meta.usage.totalTokens).not.toBe(1330)
    expect(res.meta.usage.reasoningTokens).toBe(50)
    expect(res.meta.usage.completionTokens).toBe(80)
    // The subset relation itself.
    expect(res.meta.usage.reasoningTokens).toBeLessThanOrEqual(res.meta.usage.completionTokens)
  })

  it('treats cached prompt tokens as a subset of prompt tokens', async () => {
    stubFetch(
      chatResponse({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 900 },
        },
      }),
    )
    const res = await generate(CFG, OPTS)
    expect(res.meta.usage.cachedPromptTokens).toBe(900)
    expect(res.meta.usage.promptTokens).toBe(1000)
    expect(res.meta.usage.totalTokens).toBe(1020)
  })
})

/* ─── missing usage degrades, never throws ─────────────────────────────────── */

describe('a missing usage block degrades to zeros', () => {
  it('does not throw when usage is absent entirely', async () => {
    stubFetch({
      id: 'gen-1',
      model: 'local/model',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    })
    const res = await generate(CFG, OPTS)
    expect(res.meta.usage).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      reasoningTokens: 0,
      cachedPromptTokens: 0,
    })
    expect(res.meta.costUsd).toBeNull()
    expect(res.text).toBe('ok')
  })

  it('does not throw when usage is null', async () => {
    stubFetch(chatResponse({ usage: null }))
    const res = await generate(CFG, OPTS)
    expect(res.meta.usage.totalTokens).toBe(0)
  })

  it('does not throw when usage fields are null', async () => {
    stubFetch(
      chatResponse({ usage: { prompt_tokens: null, completion_tokens: null, cost: null } }),
    )
    const res = await generate(CFG, OPTS)
    expect(res.meta.usage.promptTokens).toBe(0)
    expect(res.meta.costUsd).toBeNull()
  })
})

/* ─── G: the served model, not the requested one ───────────────────────────── */

describe('G — record what the provider actually served', () => {
  it('records the served model over the requested one', async () => {
    stubFetch(chatResponse({ model: 'anthropic/claude-sonnet-4.5:thinking' }))
    const res = await generate(CFG, OPTS)
    expect(res.meta.model).toBe('anthropic/claude-sonnet-4.5:thinking')
    expect(res.meta.model).not.toBe(CFG.model)
  })

  it('falls back to the requested model only when the provider names none', () => {
    const res = buildResult(CFG, { response: { modelId: '' } }, 5, 1)
    expect(res.meta.model).toBe(CFG.model)
  })

  it('records the provider generation id', async () => {
    stubFetch(chatResponse({ id: 'gen-abc123' }))
    const res = await generate(CFG, OPTS)
    expect(res.meta.generationId).toBe('gen-abc123')
  })

  it('converts Ollama nanosecond durations and top-level counts', () => {
    // Ollama has no `usage` object: counts sit at the top level and durations are NANOseconds.
    const res = buildResult(
      CFG,
      {
        text: 'hi',
        response: {
          modelId: 'llama3.2',
          body: {
            model: 'llama3.2',
            prompt_eval_count: 26,
            eval_count: 298,
            total_duration: 4_883_583_458,
          },
        },
      },
      12_000,
      1,
    )
    expect(res.meta.usage.promptTokens).toBe(26)
    expect(res.meta.usage.completionTokens).toBe(298)
    expect(res.meta.usage.totalTokens).toBe(324)
    // 4.883s, not 4_883_583_458ms.
    expect(res.meta.latencyMs).toBeCloseTo(4883.583458, 3)
    expect(res.meta.costUsd).toBeNull()
  })
})

/* ─── A3: no usage.include ─────────────────────────────────────────────────── */

describe('A3 — never send usage/include to an OpenAI-compatible endpoint', () => {
  it('sends no `usage` or `stream_options` field in the request body', async () => {
    const stub = stubFetch(chatResponse())
    await generate(CFG, OPTS)
    const body = stub.bodies()[0]
    expect(body).toBeDefined()
    expect(body).not.toHaveProperty('usage')
    expect(body).not.toHaveProperty('stream_options')
  })
})

/* ─── replies ──────────────────────────────────────────────────────────────── */

describe('reply shapes', () => {
  it('returns text for a text reply', async () => {
    stubFetch(chatResponse())
    const res = await generate(CFG, OPTS)
    expect(res.text).toBe('I make a sandwich.')
    expect(res.toolCalls).toEqual([])
    expect(res.meta.finishReason).toBe('stop')
    expect(res.meta.attempt).toBe(1)
    expect(res.meta.provider).toBe('openrouter')
  })

  it('returns tool calls with parsed args, and null text (D6)', async () => {
    stubFetch(
      chatResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'act', arguments: '{"action_id":"a1","reason":"hungry"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    )
    const res = await generate(CFG, {
      ...OPTS,
      tools: {
        name: 'act',
        description: 'Do one thing.',
        parameters: {
          type: 'object',
          properties: { action_id: { type: 'string' }, reason: { type: 'string' } },
          required: ['action_id'],
        },
      },
    })
    expect(res.toolCalls).toEqual([
      { id: 'call_1', name: 'act', args: { action_id: 'a1', reason: 'hungry' } },
    ])
    // A tool-call reply has no text; null keeps it distinguishable from "said nothing".
    expect(res.text).toBeNull()
  })

  it('declares the tool to the provider without an executable body', async () => {
    const stub = stubFetch(chatResponse())
    await generate(CFG, {
      ...OPTS,
      tools: { name: 'act', description: 'Do one thing.', parameters: { type: 'object' } },
    })
    const body = stub.bodies()[0]
    expect(body?.['tools']).toMatchObject([{ type: 'function', function: { name: 'act' } }])
  })

  it('captures reasoning text when the provider returns it', async () => {
    stubFetch(
      chatResponse({
        choices: [
          {
            message: { role: 'assistant', content: 'Sandwich.', reasoning: 'I am hungry.' },
            finish_reason: 'stop',
          },
        ],
      }),
    )
    const res = await generate(CFG, OPTS)
    expect(res.meta.reasoningText).toBe('I am hungry.')
  })
})

/* ─── provider cache ───────────────────────────────────────────────────────── */

describe('provider cache', () => {
  it('reuses one model instance for the same config', () => {
    expect(getModel(CFG)).toBe(getModel(CFG))
    expect(providerCacheSize()).toBe(1)
  })

  it('does NOT share a client across different credentials', () => {
    // The bug this prevents: Sim B billed to Sim A's key, and a rotated key resolving to a dead
    // client until the process restarts.
    const a = getModel({ ...CFG, apiKey: 'sk-player-a' })
    const b = getModel({ ...CFG, apiKey: 'sk-player-b' })
    expect(a).not.toBe(b)
    expect(providerCacheSize()).toBe(2)
  })

  it('does not share a client across models or base urls', () => {
    const base = getModel(CFG)
    expect(getModel({ ...CFG, model: 'openai/gpt-4o' })).not.toBe(base)
    expect(getModel({ ...CFG, baseUrl: 'http://localhost:1234/v1' })).not.toBe(base)
  })

  it('stays bounded as tenants accumulate', () => {
    for (let i = 0; i < 200; i += 1) getModel({ ...CFG, apiKey: `sk-${i}` })
    expect(providerCacheSize()).toBeLessThanOrEqual(64)
  })
})

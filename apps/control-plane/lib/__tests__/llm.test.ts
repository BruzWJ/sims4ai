/**
 * Accounting-contract tests for the model-calling layer — docs/ARCHITECTURE.md §7-§8.
 *
 * These drive the REAL AI SDK through a stubbed `fetch` rather than mocking `generateText`.
 * That is deliberate: every invariant here is lost inside the SDK's own parsing, not in our
 * mapping. A mocked `generateText` would hand us a hand-built result object and happily pass
 * while the real pipeline dropped `cost` on the floor.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  buildResult,
  generate,
  getModel,
  LlmCapacityExhaustedError,
  providerCacheKey,
  toDecimalString,
  type LlmCallAttempt,
} from '../llm'

const CFG = {
  provider: 'openrouter',
  model: 'anthropic/claude-sonnet-4.5',
  apiKey: 'sk-test-key',
  baseUrl: 'https://openrouter.example/api/v1',
}

/**
 * One physical attempt admits itself, then settles itself. `beginAttempt` returns the row id the
 * ledger INSERTed before the request — that row is the per-hour cap — or `null` when the cap is
 * already reached. There is no retry ordinal: every physical attempt is its own row.
 */
const OPTS = {
  system: 'You are a Sim.',
  messages: [{ role: 'user' as const, content: 'You feel hungry.' }],
  timeoutMs: 5_000,
  beginAttempt: async () => '1',
  finishAttempt: async () => {},
}

/** Admit `n` attempts and then deny, recording every attempt the layer asked to start. */
function meter(limit = Number.POSITIVE_INFINITY) {
  const started: LlmCallAttempt[] = []
  return {
    started,
    beginAttempt: async (attempt: LlmCallAttempt) => {
      started.push(attempt)
      return started.length > limit ? null : String(started.length)
    },
  }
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
    const res = buildResult(CFG, { response: { modelId: '' } }, 5)
    expect(res.meta.model).toBe(CFG.model)
  })

  it('records the provider generation id', async () => {
    stubFetch(chatResponse({ id: 'gen-abc123' }))
    const res = await generate(CFG, OPTS)
    expect(res.meta.generationId).toBe('gen-abc123')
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
      tools: [{
        name: 'act',
        description: 'Do one thing.',
        parameters: {
          type: 'object',
          properties: { action_id: { type: 'string' }, reason: { type: 'string' } },
          required: ['action_id'],
        },
      }],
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
      tools: [{ name: 'act', description: 'Do one thing.', parameters: { type: 'object' } }],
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

describe('physical provider-attempt metering', () => {
  it('checks capacity immediately before the first physical request', async () => {
    const stub = stubFetch(chatResponse())
    const gate = meter(0)

    await expect(generate(CFG, { ...OPTS, ...gate })).rejects.toMatchObject({
      name: 'LlmCapacityExhaustedError',
      attemptsStarted: 0,
    })

    expect(gate.started).toHaveLength(1)
    // The cap is checked BEFORE the request, so a denied attempt costs the provider nothing.
    expect(stub.bodies()).toEqual([])
  })

  it('meters every physical request, including a retry', async () => {
    let fetches = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      fetches += 1
      if (fetches === 1) {
        return new Response(JSON.stringify({ error: { message: 'temporary failure' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify(chatResponse()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))
    const gate = meter()
    const outcomes: { id: string; outcome: string; error?: string }[] = []

    await generate(CFG, {
      ...OPTS,
      ...gate,
      finishAttempt: async (id, settlement) => {
        outcomes.push({
          id,
          outcome: settlement.outcome,
          ...(settlement.outcome === 'error' ? { error: settlement.error } : {}),
        })
      },
    })

    // Two rows, because two requests physically left this process. ARCHITECTURE.md §6/§7.
    expect(gate.started).toHaveLength(2)
    expect(gate.started[0]).toEqual({
      provider: CFG.provider,
      requestedModel: CFG.model,
      // The exact generation input, verbatim and once.
      promptText: expect.stringContaining('You feel hungry.'),
    })
    expect(fetches).toBe(2)
    expect(outcomes).toEqual([
      { id: '1', outcome: 'error', error: expect.stringContaining('API') },
      { id: '2', outcome: 'ok' },
    ])
  })

  it('does not start a retry when the next physical-attempt gate denies capacity', async () => {
    let fetches = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      fetches += 1
      return new Response(JSON.stringify({ error: { message: 'temporary failure' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }))
    const gate = meter(1)

    await expect(generate(CFG, { ...OPTS, ...gate })).rejects.toSatisfy((error: unknown) =>
      error instanceof LlmCapacityExhaustedError
      && error.attemptsStarted === 1
      && error.lastProviderError !== undefined)
    expect(gate.started).toHaveLength(2)
    expect(fetches).toBe(1)
  })

  it('settles an attempt when the SDK rejects outside the retry classes', async () => {
    const finishAttempt = vi.fn(async () => {})
    await expect(generate(CFG, {
      ...OPTS,
      messages: [{ role: 'unexpected', content: 'bad prompt' }] as never,
      finishAttempt,
    })).rejects.toBeDefined()
    expect(finishAttempt).toHaveBeenCalledWith('1', {
      outcome: 'error',
      error: expect.stringContaining('Invalid'),
    })
  })

  it('does not start or meter a retry after the request deadline expires during backoff', async () => {
    let fetches = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      fetches += 1
      return new Response(JSON.stringify({ error: { message: 'temporary failure' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }))
    const gate = meter()

    await expect(generate(CFG, { ...OPTS, ...gate, timeoutMs: 20 })).rejects.toBeDefined()

    expect(gate.started).toHaveLength(1)
    expect(fetches).toBe(1)
  })
})

describe('provider deadline', () => {
  it('aborts one whole generation within the supplied lease-derived timeout', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn((_url: unknown, init?: RequestInit) => {
      calls += 1
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted === true) {
          reject(signal.reason)
          return
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }))
    const started = performance.now()

    await expect(generate(CFG, { ...OPTS, timeoutMs: 20 })).rejects.toBeDefined()

    expect(performance.now() - started).toBeLessThan(500)
    expect(calls).toBe(1)
  })
})

/* ─── provider cache ───────────────────────────────────────────────────────── */

describe('provider cache', () => {
  it('keys on the exact endpoint and a HASH of the credential, never the credential', () => {
    const first = providerCacheKey(CFG)
    expect(first).not.toContain(CFG.apiKey)
    expect(providerCacheKey({ ...CFG, apiKey: 'rotated-secret' })).not.toBe(first)
    expect(providerCacheKey({ ...CFG, baseUrl: 'https://other.example/v1' })).not.toBe(first)
    expect(providerCacheKey({ ...CFG, model: 'openai/gpt-4o' })).not.toBe(first)
  })

  it('reuses one model instance for the same config', () => {
    expect(getModel(CFG)).toBe(getModel(CFG))
  })

  it('does NOT share a client across different credentials', () => {
    // The bug this prevents: Sim B billed to Sim A's key, and a rotated key resolving to a dead
    // client until the process restarts.
    const a = getModel({ ...CFG, apiKey: 'sk-player-a' })
    const b = getModel({ ...CFG, apiKey: 'sk-player-b' })
    expect(a).not.toBe(b)
  })

  it('does not share a client across models or base urls', () => {
    const base = getModel(CFG)
    expect(getModel({ ...CFG, model: 'openai/gpt-4o' })).not.toBe(base)
    expect(getModel({ ...CFG, baseUrl: 'http://localhost:1234/v1' })).not.toBe(base)
  })

  it('stays bounded as tenants accumulate', () => {
    const initialConfig = { ...CFG, apiKey: 'sk-before-cap' }
    const initial = getModel(initialConfig)
    for (let i = 0; i < 200; i += 1) getModel({ ...CFG, apiKey: `sk-${i}` })
    expect(getModel(initialConfig)).not.toBe(initial)
  })
})

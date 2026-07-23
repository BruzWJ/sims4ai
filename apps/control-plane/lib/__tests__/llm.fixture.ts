import type { CallMeta, GenerateResult } from '../llm'

export const CALL_META: CallMeta = {
  provider: 'openrouter',
  model: 'served/model',
  generationId: 'generation-1',
  finishReason: 'stop',
  latencyMs: 10,
  attempt: 1,
  usage: {
    promptTokens: 10,
    completionTokens: 4,
    totalTokens: 14,
    reasoningTokens: 0,
    cachedPromptTokens: 0,
  },
  costUsd: '0.00001',
  reasoningText: null,
  rawUsage: { cost: '0.00001' },
}

export const reply = (over: Partial<GenerateResult> = {}): GenerateResult => ({
  text: 'I let this moment pass.',
  toolCalls: [],
  rawResponse: { id: 'raw-1' },
  meta: CALL_META,
  ...over,
})

export const replyWithMeta = (meta: Partial<CallMeta>) =>
  (over: Partial<GenerateResult> = {}): GenerateResult =>
    reply({ ...over, meta: { ...CALL_META, ...meta } })

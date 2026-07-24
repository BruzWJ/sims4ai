import { z } from 'zod'

import {
  actDispatchSchema,
  availableActionsSchema,
  interpretActArgs,
  safeActCalls,
  type AvailableAction,
} from './actions'
import { hasAtMostOneAspirationCall, setAspirationDispatchSchema } from './aspiration'
import { wireUuidSchema } from './wire'

/** The one complete action surface captured beside every decision context. */
export const bodyStateSchema = z.strictObject({
  available_actions: availableActionsSchema,
})

export interface ModelToolCall {
  id?: string
  name?: string
  args?: Record<string, unknown>
}

export type BodyOutput =
  | { kind: 'act'; id: string; label: string; sentence: string }
  | { kind: 'noop'; sentence: string }
  | { kind: 'rejected_action'; sentence: string }
  | { kind: 'malformed'; error: string }

/** The first offered action call decides the turn; unoffered calls cannot shadow it. */
export function interpretBodyOutput(
  text: string | null | undefined,
  toolCalls: readonly ModelToolCall[] | null | undefined,
  actions: readonly AvailableAction[],
): BodyOutput {
  const calls = toolCalls ?? []
  const selected = safeActCalls(calls, actions)[0]
  const actCall = selected ?? calls.find((call) => call.name === 'act')
  if (actCall === undefined) {
    if (calls.length > 0) return { kind: 'malformed', error: 'unexpected tool call' }
    const sentence = text?.trim() ?? ''
    return sentence === ''
      ? { kind: 'malformed', error: 'noop missing authored sentence' }
      : { kind: 'noop', sentence }
  }
  const interpreted = interpretActArgs(actCall.args, actions)
  if (interpreted.kind === 'malformed') return interpreted
  if (interpreted.kind === 'rejected') {
    return { kind: 'rejected_action', sentence: interpreted.reason }
  }
  return {
    kind: 'act',
    id: interpreted.id,
    label: interpreted.label,
    sentence: interpreted.reason,
  }
}

export const wireToolCallSchema = z.discriminatedUnion('name', [
  actDispatchSchema,
  setAspirationDispatchSchema,
])

export type WireToolCall = z.infer<typeof wireToolCallSchema>

/** The neutral settlement vocabulary shared by every dispatched tool. */
export const wireToolResultSchema = z.strictObject({
  // `opened` dispatched nothing — it drilled into the pick's own choices, which come back with it.
  status: z.enum(['acted', 'opened', 'failed', 'gone', 'unavailable']),
  error: z.string().max(200).optional(),
})
export type WireToolResult = z.infer<typeof wireToolResultSchema>

/** A turn may carry reflection work beside one body choice, but never two body mutations. */
export function hasAtMostOneBodyCall(calls: readonly { name: string }[]): boolean {
  return calls.filter((call) => call.name === 'act').length <= 1
}

export const wireToolCallsSchema = z
  .array(wireToolCallSchema)
  .refine(
    (calls) => new Set(calls.map((call) => call.id)).size === calls.length,
    'tool call ids must be unique',
  )
  .refine(hasAtMostOneBodyCall, 'at most one body tool call is allowed')
  .refine(hasAtMostOneAspirationCall, 'at most one aspiration tool call is allowed')
  .refine(
    (calls) => calls.every((call, index) => call.name !== 'act' || index === calls.length - 1),
    'the body tool call must be last',
  )

export const wireDecisionSchema = z.enum([
  'noop',
  'off_lot',
  'deduped',
  'act',
  'loop_capped',
  'error',
  'busy',
])
export type WireDecision = z.infer<typeof wireDecisionSchema>

/** The one success envelope stored, replayed, and returned by every decision endpoint. */
export const wireResponseSchema = z.strictObject({
  request_id: wireUuidSchema,
  reply: z.string(),
  provider: z.string().min(1).refine((value) => value === value.trim()),
  tool_calls: wireToolCallsSchema,
  decision: wireDecisionSchema,
}).superRefine((response, context) => {
  const expected = response.tool_calls.some((call) => call.name === 'act') ? 'act' : null
  if ((expected !== null && response.decision !== expected)
      || (expected === null && response.decision === 'act')) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['decision'],
      message: 'decision must match the dispatched action',
    })
  }
})
export type WireResponse = z.infer<typeof wireResponseSchema>

export function createWireResponse(
  requestId: string,
  decision: WireDecision,
  opts: { reply?: string; provider?: string; toolCalls?: WireToolCall[] } = {},
): WireResponse {
  const provider = opts.provider ?? 'drive'
  return wireResponseSchema.parse({
    request_id: requestId,
    reply: opts.reply ?? '',
    provider,
    tool_calls: opts.toolCalls ?? [],
    decision,
  })
}

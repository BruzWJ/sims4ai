import { describe, expect, it } from 'vitest'

import { actionDescriptor } from '../action-descriptor'
import type { AvailableAction } from '../actions'
import { interpretBodyOutput, wireResponseSchema, wireToolCallsSchema } from '../dispatch'
import { EAT, SELL_APPLE } from './game-event.fixture'

const actions = [EAT, SELL_APPLE].map(actionDescriptor) satisfies AvailableAction[]
const act = (id: string, actionId = EAT.id) => ({
  id, name: 'act', args: { action_id: actionId, reason: 'I act.', preempt: false },
})
const aspiration = (id: string) => ({
  id, name: 'set_aspiration', args: { aspiration: 'creative' },
})

describe('canonical body output', () => {
  it('allows one body call beside one reflection but rejects duplicates of either', () => {
    expect(wireToolCallsSchema.safeParse([
      aspiration('00000000-0000-4000-8000-000000000001'),
      act('00000000-0000-4000-8000-000000000002'),
    ]).success).toBe(true)
    for (const invalid of [
      [act('00000000-0000-4000-8000-000000000001'),
        act('00000000-0000-4000-8000-000000000002')],
      [aspiration('00000000-0000-4000-8000-000000000001'),
        aspiration('00000000-0000-4000-8000-000000000002')],
      [act('00000000-0000-4000-8000-000000000001'),
        aspiration('00000000-0000-4000-8000-000000000002')],
    ]) expect(wireToolCallsSchema.safeParse(invalid).success).toBe(false)
  })

  it('keeps the wire decision closed and matched to the dispatched action', () => {
    const response = {
      request_id: '00000000-0000-4000-8000-000000000001',
      reply: '',
      provider: 'drive',
      tool_calls: [act('00000000-0000-4000-8000-000000000002')],
      decision: 'act',
    }
    expect(wireResponseSchema.safeParse(response).success).toBe(true)
    expect(wireResponseSchema.safeParse({ ...response, tool_calls: [] }).success).toBe(false)
  })

  const EATING = `${EAT.label} — ${EAT.target}`
  const SELLING = `${SELL_APPLE.label} — ${SELL_APPLE.target}`

  it('drops unoffered and incomplete calls before selecting the first safe action', () => {
    expect(interpretBodyOutput(null, [
      { name: 'act', args: { doing: 'Raid the Fridge', reason: 'I vanish.' } },
      { name: 'act', args: { reason: 'I try.' } },
      { name: 'act', args: { doing: EATING, reason: 'I eat.' } },
    ], actions)).toEqual({
      // The agent named the thing; what the body dispatches, and the record keeps, is the real id.
      kind: 'act',
      id: EAT.id,
      label: EAT.label,
      sentence: 'I eat.',
    })
  })

  it('refuses words that name nothing it was offered', () => {
    expect(interpretBodyOutput(null, [
      // The bare label of a thing whose option carries its object: close, and still not on offer.
      { name: 'act', args: { doing: SELL_APPLE.label, reason: 'I sell.' } },
    ], actions)).toEqual({ kind: 'rejected_action', sentence: 'I sell.' })
  })

  it('keeps an offered malformed call authoritative', () => {
    expect(interpretBodyOutput(null, [
      { name: 'act', args: { doing: SELLING } },
      { name: 'act', args: { doing: EATING, reason: 'I eat.' } },
    ], actions)).toEqual({ kind: 'malformed', error: 'act call missing authored reason' })
  })

  it.each([
    [[], '   ', { kind: 'malformed', error: 'noop missing authored sentence' }],
    [[{ name: 'act', args: { reason: 'I try.' } }], null,
      { kind: 'malformed', error: 'act call missing what it is doing' }],
  ])('rejects malformed output instead of reinterpreting it', (calls, text, expected) => {
    expect(interpretBodyOutput(text, calls, actions)).toEqual(expected)
  })
})

import { describe, expect, it } from 'vitest'

import type { AvailableAction } from '../actions'
import { interpretBodyOutput, wireResponseSchema, wireToolCallsSchema } from '../dispatch'
import { EAT, SELL_APPLE } from './game-event.fixture'

const actions = [EAT, SELL_APPLE] satisfies AvailableAction[]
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

  it('drops unoffered and incomplete calls before selecting the first safe action', () => {
    expect(interpretBodyOutput(null, [
      { name: 'act', args: { action_id: 'missing', reason: 'I vanish.' } },
      { name: 'act', args: { reason: 'I try.' } },
      { name: 'act', args: { action_id: EAT.id, reason: 'I eat.' } },
    ], actions)).toEqual({
      kind: 'act',
      id: EAT.id,
      label: EAT.label,
      sentence: 'I eat.',
    })
  })

  it('keeps an offered malformed call authoritative', () => {
    expect(interpretBodyOutput(null, [
      { name: 'act', args: { action_id: EAT.id } },
      { name: 'act', args: { action_id: SELL_APPLE.id, reason: 'I sell.' } },
    ], actions)).toEqual({ kind: 'malformed', error: 'act call missing authored reason' })
  })

  it.each([
    [[], '   ', { kind: 'malformed', error: 'noop missing authored sentence' }],
    [[{ name: 'act', args: { reason: 'I try.' } }], null,
      { kind: 'malformed', error: 'act call missing action_id' }],
  ])('rejects malformed output instead of reinterpreting it', (calls, text, expected) => {
    expect(interpretBodyOutput(text, calls, actions)).toEqual(expected)
  })
})

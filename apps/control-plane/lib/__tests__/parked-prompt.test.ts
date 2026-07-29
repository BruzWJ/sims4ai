/**
 * What a parked turn carries, and — just as important — what it must NOT.
 *
 * The parked prompt schema is `.strict()`, and the turn state used to be built by SPREADING the
 * live `PromptState` into it. That is invisible to TypeScript: excess-property checking only fires
 * on object literals, never on a variable, so adding a field to `PromptState` compiled cleanly and
 * then failed `parkTurn` at runtime, in production, on every chained turn — `unrecognized_keys:
 * ["history"]`. Both suites were green.
 *
 * So this pins the boundary from the shape that actually reaches it: the whole live PromptState,
 * extra fields and all.
 */
import { describe, expect, it } from 'vitest'

import { agentStateSchema } from '../agent'

/** Everything the live turn holds — a superset of what may be parked, which is the point. */
const livePromptState = {
  soul: 'I value calm.',
  memories: 'I moved here.',
  sinceAbsTicks: 100,
  sinceDecisionId: 7,
  // Re-read from the ledger on resume against the same window bounds, so parking a copy could
  // only ever disagree with it.
  history: [
    { role: 'user' as const, content: 'You finished Take a Shower — what now?' },
    { role: 'assistant' as const, content: 'Want to read.' },
  ],
}

const parkedState = (prompt: Record<string, unknown>) => ({
  requestId: '00000000-0000-4000-8000-000000000001',
  controlEpoch: 0,
  captureSessionId: '00000000-0000-4000-8000-000000000002',
  captureSequence: '1',
  userId: 'user-1',
  scope: { playerId: `player-${'a'.repeat(32)}`, simId: '309929141167128621' },
  provider: 'openrouter',
  model: 'model-a',
  credentialKey: 'OPENROUTER_API_KEY',
  baseUrl: null,
  maxTokens: 512,
  leaseTtlSeconds: 60,
  dispatchedAtMs: 1_700_000_000_000,
  hop: 0,
  pendingToolCalls: [{
    id: '00000000-0000-4000-8000-000000000003',
    name: 'act',
    args: { action_id: 'a'.repeat(64), reason: 'I want this.', preempt: false },
    label: 'Eat Leftovers',
  }],
  prompt,
  policy: {
    comfortNeed: 55, criticalNeed: 20, maxConsecutive: 3, maxLlmCallsPerHour: 60,
    budgetUsd: null, blockedTools: [],
  },
  record: {
    clock: { simDay: 1, simHour: 9, absTicks: 100 },
    runId: '00000000-0000-4000-8000-000000000009',
  },
})

describe('the parked prompt', () => {
  it('refuses the live prompt state wholesale', () => {
    // The exact production failure: `prompt,` shorthand spread everything the turn was holding.
    const result = agentStateSchema.safeParse(parkedState(livePromptState))
    expect(result.success).toBe(false)
    const keys = result.success
      ? []
      : result.error.issues.flatMap((i) => ('keys' in i ? (i as { keys: string[] }).keys : []))
    expect(keys).toContain('history')
  })

  it('accepts exactly the four fields a resume cannot rebuild for itself', () => {
    // soul and memories are point-in-time and would drift if re-read later; the window bounds are
    // what the resume re-reads the lived past AGAINST. Nothing else belongs here.
    const { soul, memories, sinceAbsTicks, sinceDecisionId } = livePromptState
    const result = agentStateSchema.safeParse(
      parkedState({ soul, memories, sinceAbsTicks, sinceDecisionId }),
    )
    expect(result.success).toBe(true)
    if (result.success) {
      expect(Object.keys(result.data.prompt).sort())
        .toEqual(['memories', 'sinceAbsTicks', 'sinceDecisionId', 'soul'])
    }
  })
})

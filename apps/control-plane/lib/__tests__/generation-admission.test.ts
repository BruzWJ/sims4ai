import { describe, expect, it, vi } from 'vitest'

import { admitGeneration } from '../generation-admission'
import { createRequestDeadline } from '../request-deadline'

const base = () => ({
  fence: {
    scope: ['player', 'sim'] as const,
    controlEpoch: 4,
    captureSessionId: '00000000-0000-4000-8000-000000000501',
    captureSequence: '9',
    requestId: '00000000-0000-4000-8000-000000000401',
  },
  budgetUsd: '2.00' as string | null,
  deadline: createRequestDeadline(60_000),
  leaseTtlSeconds: 30,
  lifetimeSpend: vi.fn(async () => '1.00'),
  renewLease: vi.fn(async () => true),
})

describe('logical generation admission', () => {
  it('does not read spend when the budget is explicitly uncapped', async () => {
    const input = { ...base(), budgetUsd: null }
    await expect(admitGeneration(input)).resolves.toMatchObject({ kind: 'admitted' })
    expect(input.lifetimeSpend).not.toHaveBeenCalled()
  })

  it.each([
    ['not-a-cost', '2.00', 'invalid spent accounting decimal'],
    ['1.00', 'not-a-budget', 'invalid budget accounting decimal'],
    ['1.00', '', 'invalid budget accounting decimal'],
  ])('fails closed before lease renewal for %s / %s', async (spent, budget, error) => {
    const input = { ...base(), budgetUsd: budget, lifetimeSpend: vi.fn(async () => spent) }
    await expect(admitGeneration(input)).resolves.toEqual({ kind: 'budget', error })
    expect(input.renewLease).not.toHaveBeenCalled()
  })

  it('preserves the exact reached-budget reason', async () => {
    const input = {
      ...base(),
      budgetUsd: '0.90',
      lifetimeSpend: vi.fn(async () => '0.90'),
    }
    await expect(admitGeneration(input)).resolves.toEqual({
      kind: 'budget',
      error: 'cumulative USD budget reached',
    })
    // One argument: the budget gate sums `llm_call.cost_usd` over the SIM, so there is nothing
    // in flight to reconcile and nothing that can be double-counted.
    expect(input.lifetimeSpend).toHaveBeenCalledWith(input.fence.scope)
    expect(input.lifetimeSpend).toHaveBeenCalledOnce()
  })

  it('admits a signed negative provider aggregate and renews the lease', async () => {
    const input = { ...base(), lifetimeSpend: vi.fn(async () => '-0.0040') }
    await expect(admitGeneration(input)).resolves.toMatchObject({ kind: 'admitted' })
    expect(input.renewLease).toHaveBeenCalledWith(input.fence, 30)
  })

  it('does not misclassify an accounting-store failure as a budget outcome', async () => {
    const failure = new Error('accounting store unavailable')
    const input = { ...base(), lifetimeSpend: vi.fn(async () => { throw failure }) }

    await expect(admitGeneration(input)).rejects.toBe(failure)
    expect(input.renewLease).not.toHaveBeenCalled()
  })
})

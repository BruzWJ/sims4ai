import { describe, expect, it, vi } from 'vitest'

import { admitGeneration } from '../generation-admission'
import { createRequestDeadline } from '../request-deadline'

const base = () => ({
  scope: ['player', 'sim'] as const,
  requestId: 'request',
  budgetUsd: '2.00' as string | null,
  sameRequestSpendUsd: [] as string[],
  deadline: createRequestDeadline(60_000),
  leaseTtlSeconds: 30,
  spendSince: vi.fn(async () => '1.00'),
  renewLease: vi.fn(async () => true),
})

describe('logical generation admission', () => {
  it('does not read spend when the budget is explicitly uncapped', async () => {
    const input = { ...base(), budgetUsd: null }
    await expect(admitGeneration(input)).resolves.toMatchObject({ kind: 'admitted' })
    expect(input.spendSince).not.toHaveBeenCalled()
  })

  it.each([
    ['not-a-cost', '2.00', 'invalid spent accounting decimal'],
    ['1.00', 'not-a-budget', 'invalid budget accounting decimal'],
    ['1.00', '', 'invalid budget accounting decimal'],
  ])('fails closed before lease renewal for %s / %s', async (spent, budget, error) => {
    const input = { ...base(), budgetUsd: budget, spendSince: vi.fn(async () => spent) }
    await expect(admitGeneration(input)).resolves.toEqual({ kind: 'budget', error })
    expect(input.renewLease).not.toHaveBeenCalled()
  })

  it('preserves the exact reached-budget reason', async () => {
    const input = { ...base(), spendSince: vi.fn(async () => '2.00') }
    await expect(admitGeneration(input)).resolves.toEqual({
      kind: 'budget',
      error: 'cumulative USD budget reached',
    })
  })

  it('admits a signed negative provider aggregate and renews the lease', async () => {
    const input = { ...base(), spendSince: vi.fn(async () => '-0.0040') }
    await expect(admitGeneration(input)).resolves.toMatchObject({ kind: 'admitted' })
    expect(input.renewLease).toHaveBeenCalledOnce()
  })

  it('does not misclassify an accounting-store failure as a budget outcome', async () => {
    const failure = new Error('accounting store unavailable')
    const input = { ...base(), spendSince: vi.fn(async () => { throw failure }) }

    await expect(admitGeneration(input)).rejects.toBe(failure)
    expect(input.renewLease).not.toHaveBeenCalled()
  })
})

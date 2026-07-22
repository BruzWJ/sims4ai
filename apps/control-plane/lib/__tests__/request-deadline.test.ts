import { describe, expect, it } from 'vitest'

import {
  createRequestDeadline,
  generationTimeoutMs,
  remainingRequestMs,
  REQUEST_GENERATION_BUDGET_MS,
} from '../request-deadline'

describe('request-wide generation deadline', () => {
  it('owns one absolute 20-second cutoff for the whole transport request', () => {
    let now = 1_000
    const deadline = createRequestDeadline(undefined, () => now)

    expect(deadline.expiresAtMs).toBe(1_000 + REQUEST_GENERATION_BUDGET_MS)
    now += 3_000
    expect(remainingRequestMs(deadline)).toBe(17_000)
    expect(generationTimeoutMs(deadline, 120)).toBe(17_000)
  })

  it('preserves the lease settlement reserve and never floors an exhausted timeout', () => {
    let now = 1_000
    const deadline = createRequestDeadline(20_000, () => now)

    expect(generationTimeoutMs(deadline, 10)).toBe(5_000)
    now = deadline.expiresAtMs
    expect(generationTimeoutMs(deadline, 120)).toBeNull()
    expect(generationTimeoutMs(createRequestDeadline(1_000, () => now), 5)).toBeNull()
  })
})

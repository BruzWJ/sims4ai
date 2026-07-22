/**
 * Transport-local generation deadline shared by every model call in one HTTP request.
 *
 * Installed mods close the connection after 25 seconds. Generative work therefore stops at
 * 20 seconds, preserving five seconds for survival fallback, durable settlement, and JSON
 * serialization. The absolute deadline is deliberately never persisted in `sim.pending`: every
 * result request gets a fresh transport window.
 */
export const REQUEST_GENERATION_BUDGET_MS = 20_000
export const LEASE_SETTLEMENT_RESERVE_MS = 5_000

export interface RequestDeadline {
  readonly expiresAtMs: number
  readonly now: () => number
}

export function createRequestDeadline(
  budgetMs = REQUEST_GENERATION_BUDGET_MS,
  now: () => number = Date.now,
): RequestDeadline {
  return { expiresAtMs: now() + Math.max(0, budgetMs), now }
}

export function remainingRequestMs(deadline: RequestDeadline): number {
  return Math.max(0, deadline.expiresAtMs - deadline.now())
}

/** Remaining model time after preserving both the transport and lease settlement margins. */
export function generationTimeoutMs(
  deadline: RequestDeadline,
  leaseTtlSeconds: number,
): number | null {
  const leaseBudget = leaseTtlSeconds * 1_000 - LEASE_SETTLEMENT_RESERVE_MS
  const timeout = Math.floor(Math.min(remainingRequestMs(deadline), leaseBudget))
  return Number.isFinite(timeout) && timeout > 0 ? timeout : null
}

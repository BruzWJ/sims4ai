import {
  exceedsBudget,
  InvalidBudgetDecimalError,
  type Scope,
} from '../../../packages/db/index'

import { generationTimeoutMs, type RequestDeadline } from './request-deadline'

export type GenerationAdmission =
  | { kind: 'admitted'; timeoutMs: number }
  | { kind: 'budget'; error: string }
  | { kind: 'deadline' }
  | { kind: 'no_lease' }

export interface GenerationAdmissionInput {
  scope: Scope
  requestId: string
  budgetUsd: string | null
  activeRequestSpend: Record<string, string>
  deadline: RequestDeadline
  leaseTtlSeconds: number
  lifetimeSpend(scope: Scope, excludedDecisionUids: readonly string[]): Promise<string>
  renewLease(scope: Scope, requestId: string, ttlSeconds: number): Promise<boolean>
}

/** Authoritative gate entered immediately before every logical model generation. */
export async function admitGeneration(
  input: GenerationAdmissionInput,
): Promise<GenerationAdmission> {
  if (input.budgetUsd !== null) {
    try {
      if (exceedsBudget(
        await input.lifetimeSpend(input.scope, Object.keys(input.activeRequestSpend)),
        input.budgetUsd,
        ...Object.values(input.activeRequestSpend),
      )) {
        return { kind: 'budget', error: 'cumulative USD budget reached' }
      }
    } catch (error) {
      if (error instanceof InvalidBudgetDecimalError) {
        return { kind: 'budget', error: error.message }
      }
      throw error
    }
  }

  if (generationTimeoutMs(input.deadline, input.leaseTtlSeconds) === null) {
    return { kind: 'deadline' }
  }
  if (!await input.renewLease(input.scope, input.requestId, input.leaseTtlSeconds)) {
    return { kind: 'no_lease' }
  }

  const timeoutMs = generationTimeoutMs(input.deadline, input.leaseTtlSeconds)
  return timeoutMs === null
    ? { kind: 'deadline' }
    : { kind: 'admitted', timeoutMs }
}

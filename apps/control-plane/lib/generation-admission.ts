import {
  beginLlmCall,
  exceedsBudget,
  finishLlmCall,
  InvalidBudgetDecimalError,
  lifetimeSpend,
  renewLease,
  type Db,
  type ExecutionFence,
  type Scope,
} from '../../../packages/db/index'

import {
  generate,
  type GenerateOptions,
  type GenerateResult,
  type ProviderConfig,
} from './llm'
import { generationTimeoutMs, type RequestDeadline } from './request-deadline'

export type GenerationAdmission =
  | { kind: 'admitted'; timeoutMs: number }
  | { kind: 'budget'; error: string }
  | { kind: 'deadline' }
  | { kind: 'no_lease' }

export interface GenerationAdmissionInput {
  fence: ExecutionFence
  budgetUsd: string | null
  deadline: RequestDeadline
  leaseTtlSeconds: number
  lifetimeSpend(scope: Scope): Promise<string>
  renewLease(fence: ExecutionFence, ttlSeconds: number): Promise<boolean>
}

export type OperationalGenerationInput = Omit<GenerateOptions, 'beginAttempt' | 'finishAttempt'> & {
  fence: ExecutionFence
  maxLlmCallsPerHour: number
  provider: ProviderConfig
  /** The immutable run this physical call is evidence for. */
  runId: string
  /** Set instead of a decision when the call belongs to a scheduled reflection. */
  jobId?: string | null
  /**
   * Every admitted attempt id, in order. The rate claim precedes the decision by the whole turn,
   * so this is the only place the two can be joined — see `recordTurn`'s attribution UPDATE.
   */
  onAttempt?: ((attemptId: string) => void) | undefined
}

export interface OperationalGenerationPorts {
  lifetimeSpend: GenerationAdmissionInput['lifetimeSpend']
  renewLease: GenerationAdmissionInput['renewLease']
  generate(input: OperationalGenerationInput): Promise<GenerateResult>
}

/** The one production adapter for the exact operational spend, lease, and attempt ledger. */
export function defaultOperationalGenerationPorts(db: Db): OperationalGenerationPorts {
  return {
    lifetimeSpend: (scope) => lifetimeSpend(db, scope),
    renewLease: (fence, ttl) => renewLease(db, fence, ttl),
    generate: ({ fence, maxLlmCallsPerHour, provider, runId, jobId, onAttempt, ...options }) =>
      generate(provider, {
        ...options,
        async beginAttempt(attempt) {
          const attemptId = await beginLlmCall(db, fence, maxLlmCallsPerHour, {
            ...attempt,
            runId,
            jobId: jobId ?? null,
          })
          if (attemptId !== null) onAttempt?.(attemptId)
          return attemptId
        },
        async finishAttempt(attemptId, settlement) {
          if (!(await finishLlmCall(db, fence.scope, attemptId, settlement))) {
            throw new Error('operational model attempt settlement was not acknowledged')
          }
        },
      }),
  }
}

/** Authoritative gate entered immediately before every logical model generation. */
export async function admitGeneration(
  input: GenerationAdmissionInput,
): Promise<GenerationAdmission> {
  if (input.budgetUsd !== null) {
    try {
      if (exceedsBudget(await input.lifetimeSpend(input.fence.scope), input.budgetUsd)) {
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
  if (!(await input.renewLease(
    input.fence,
    input.leaseTtlSeconds,
  ))) {
    return { kind: 'no_lease' }
  }

  const timeoutMs = generationTimeoutMs(input.deadline, input.leaseTtlSeconds)
  return timeoutMs === null
    ? { kind: 'deadline' }
    : { kind: 'admitted', timeoutMs }
}

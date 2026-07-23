import {
  exceedsBudget,
  finishLlmAttempt as finishLlmAttemptDb,
  InvalidBudgetDecimalError,
  lifetimeSpend,
  renewLease,
  tryBeginLlmAttempt,
  type Db,
  type ExecutionFence,
  type Scope,
  type UnflushedLlmCosts,
} from '../../../packages/db/index'

import {
  generate,
  type GenerateOptions,
  type GenerateResult,
  type ProviderConfig,
} from './llm'
import type { GenerationSpec } from './prompts'
import { stableStringify } from './recording/models'
import type { DecisionTrace } from './recording/trace'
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
  unflushedCosts: UnflushedLlmCosts
  lifetimeSpend(scope: Scope, unflushed: UnflushedLlmCosts): Promise<string>
  renewLease(fence: ExecutionFence, ttlSeconds: number): Promise<boolean>
}

export type OperationalGenerationInput = Omit<GenerateOptions, 'beginAttempt' | 'finishAttempt'> & {
  fence: ExecutionFence
  maxLlmCallsPerHour: number
  provider: ProviderConfig
}

export interface OperationalGenerationPorts {
  lifetimeSpend: GenerationAdmissionInput['lifetimeSpend']
  renewLease: GenerationAdmissionInput['renewLease']
  generate(input: OperationalGenerationInput): Promise<GenerateResult>
}

/** The one production adapter for the exact operational spend, lease, and attempt ledger. */
export function defaultOperationalGenerationPorts(db: Db): OperationalGenerationPorts {
  return {
    lifetimeSpend: (scope, unflushed) => lifetimeSpend(db, scope, unflushed),
    renewLease: (fence, ttl) => renewLease(db, fence, ttl),
    generate: ({ fence, maxLlmCallsPerHour, provider, ...options }) => generate(provider, {
      ...options,
      beginAttempt: (attempt) =>
        tryBeginLlmAttempt(db, fence, maxLlmCallsPerHour, attempt),
      async finishAttempt(attemptId, settlement) {
        if (!(await finishLlmAttemptDb(db, fence.scope, attemptId, settlement))) {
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
      if (exceedsBudget(
        await input.lifetimeSpend(input.fence.scope, input.unflushedCosts),
        input.budgetUsd,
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

/** Record the exact successful provider response through the same trace projection everywhere. */
export function recordOperationalGeneration(
  trace: DecisionTrace,
  generation: GenerationSpec,
  reply: GenerateResult,
  unflushedCosts: Record<string, string>,
  failure?: { outcome: string; error: string },
): void {
  trace.llmCall(reply.meta, {
    ...(failure ?? {}),
    promptLayers: generation.layers,
    messages: generation.messages,
    rawResponse: reply.rawResponse,
    responseText: stableStringify({ text: reply.text, tool_calls: reply.toolCalls }),
  })
  if (reply.meta.costUsd !== null) {
    unflushedCosts[trace.decisionUid] = reply.meta.costUsd
  }
}

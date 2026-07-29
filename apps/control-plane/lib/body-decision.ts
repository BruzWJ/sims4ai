import {
  ExecutionRevokedError,
  type DecisionOutcome,
  type ExecutionFence,
  type Scope,
} from '../../../packages/db/index'
import {
  buildActTool,
  createActDispatch,
  formatActionMenu,
  hasAvailableActions,
  prepareAvailableActions,
  type ActDispatch,
  type AvailableAction,
  type AvailableActions,
} from './actions'
import { interpretBodyOutput } from './dispatch'
import {
  admitGeneration,
  type OperationalGenerationPorts,
} from './generation-admission'
import {
  LlmCapacityExhaustedError,
  type GenerateResult,
  type ProviderConfig,
} from './llm'
import { buildGeneration, type ModelFacingEvent, type PromptInput } from './prompts'
import type { RequestDeadline } from './request-deadline'
import type { SimContext } from './wire'

/**
 * Faults that are OURS, not the provider's.
 *
 * `decideBodyTurn` records the real outcome whatever goes wrong on our side, so an error noted
 * here would otherwise vanish entirely — and a memory-recall or prompt-build failure recorded as a
 * provider error corrupts the per-model reliability comparison this record exists to support.
 */
export class Faults {
  private readonly notes: string[] = []
  note = (error: string): void => { this.notes.push(error) }
  joined(error?: string | null | undefined): string | null {
    return [...this.notes, ...(error == null ? [] : [error])].join('; ') || null
  }
}

export interface BodyDecisionPolicy {
  comfortNeed: number
  criticalNeed: number
  maxConsecutive: number
  maxLlmCallsPerHour: number
  blockedTools: readonly string[]
}

export interface BodyDecisionPorts extends OperationalGenerationPorts {
  recentActionIds(scope: Scope): Promise<string[]>
  consecutiveSameAction(scope: Scope, actionId: string): Promise<number>
}

interface BodyDecisionInput {
  fence: ExecutionFence
  context: SimContext
  actions: AvailableActions
  prompt: Omit<PromptInput, 'simContext'>
  event: ModelFacingEvent
  provider: string
  model: string | null
  apiKey: string | null
  baseUrl: string | null
  maxTokens: number
  /** The immutable run this turn's physical calls are evidence for. */
  runId: string
  budgetUsd: string | null
  deadline: RequestDeadline
  leaseTtlSeconds: number
  policy: BodyDecisionPolicy
  preempt: boolean
  unavailableDetail: string
  /** Collects every admitted attempt id so the settling decision can claim them. */
  onAttempt: (attemptId: string) => void
  /** Faults that are OURS, not the provider's; they ride out on the decision this turn records. */
  noteError: (error: string) => void
  ports: BodyDecisionPorts
}

interface BodyResultBase {
  usedLlm: boolean
  provider: string
  reply: string
  error?: string | undefined
}

type BodyDecisionResult =
  | (BodyResultBase & {
      kind: 'dispatch'
      call: ActDispatch
      label: string
      /** `drive` covers every autopilot dispatch; WHY it fell back rides on `error`. */
      outcome: 'act' | 'drive'
    })
  | (BodyResultBase & {
      kind: 'terminal'
      wireDecision: 'noop' | 'loop_capped' | 'error'
      outcome: DecisionOutcome
      actionId?: string | undefined
      actionLabel?: string | undefined
    })
  | {
      kind: 'no_lease'
      usedLlm: false
      provider: 'drive'
      reply: ''
      error: string
    }

type SurvivalFallbackCause =
  | 'budget'
  | 'rate_cap'
  | 'provider_error'
  | 'model_unavailable'
  | 'critical_noop'

export async function decideBodyTurn(input: BodyDecisionInput): Promise<BodyDecisionResult> {
  let recentIds: string[] = []
  if (hasAvailableActions(input.actions)) {
    try {
      recentIds = await input.ports.recentActionIds(input.fence.scope)
    } catch {
      input.noteError('action history unavailable')
    }
  }
  const prepared = prepareAvailableActions(input.actions, input.context.needs, {
    comfort: input.policy.comfortNeed,
    critical: input.policy.criticalNeed,
    recentIds,
  }, input.policy.blockedTools)
  if (prepared.unavailableReasons.length > 0) {
    input.noteError(`action choices unavailable: ${prepared.unavailableReasons.join('; ')}`)
  }
  const actions = prepared.actions

  if (input.apiKey === null || input.model === null || input.model === '') {
    input.noteError(input.unavailableDetail)
    return survival(input, prepared.fallback, 'model_unavailable', false)
  }

  const generation = buildGeneration({
    kind: 'autonomous',
    prompt: {
      ...input.prompt,
      simContext: input.context,
      actionMenu: formatActionMenu(actions, prepared.health),
    },
    event: input.event,
    // The Sim's own thresholds, so the prose and the survival fallback cannot disagree.
    thresholds: { critical: input.policy.criticalNeed, comfort: input.policy.comfortNeed },
  })
  const admission = await admitGeneration({
    fence: input.fence,
    budgetUsd: input.budgetUsd,
    deadline: input.deadline,
    leaseTtlSeconds: input.leaseTtlSeconds,
    lifetimeSpend: input.ports.lifetimeSpend,
    renewLease: input.ports.renewLease,
  })
  if (admission.kind === 'budget') {
    return survival(input, prepared.fallback, 'budget', false, admission.error)
  }
  if (admission.kind === 'deadline') {
    input.noteError('request deadline exhausted before generation')
    return survival(input, prepared.fallback, 'model_unavailable', false)
  }
  if (admission.kind === 'no_lease') {
    return {
      kind: 'no_lease',
      usedLlm: false,
      provider: 'drive',
      reply: '',
      error: 'lease expired before generation',
    }
  }

  const provider: ProviderConfig = {
    provider: input.provider,
    model: input.model,
    apiKey: input.apiKey,
    ...(input.baseUrl === null ? {} : { baseUrl: input.baseUrl }),
  }
  let reply: GenerateResult
  try {
    reply = await input.ports.generate({
      fence: input.fence,
      maxLlmCallsPerHour: input.policy.maxLlmCallsPerHour,
      provider,
      runId: input.runId,
      onAttempt: input.onAttempt,
      system: generation.system,
      messages: generation.messages,
      maxTokens: input.maxTokens,
      timeoutMs: admission.timeoutMs,
      ...(actions.length === 0
        ? {}
        : { tools: [buildActTool(actions)] }),
    })
  } catch (error) {
    if (error instanceof ExecutionRevokedError) throw error
    if (error instanceof LlmCapacityExhaustedError) {
      input.noteError('per-hour model-call cap reached')
      return survival(input, prepared.fallback, 'rate_cap', error.attemptsStarted > 0)
    }
    return survival(input, prepared.fallback, 'provider_error', true)
  }

  const output = interpretBodyOutput(reply.text, reply.toolCalls, actions)

  if (output.kind === 'rejected_action') {
    return {
      kind: 'terminal',
      wireDecision: 'noop',
      outcome: output.kind,
      usedLlm: true,
      provider: reply.meta.provider,
      reply: output.sentence,
    }
  }
  if (output.kind === 'malformed') {
    return {
      kind: 'terminal',
      wireDecision: 'error',
      outcome: 'error',
      usedLlm: true,
      provider: reply.meta.provider,
      reply: '',
      error: output.error,
    }
  }
  if (output.kind === 'noop') {
    if (Object.values(input.context.needs).some(
      (value) => value < input.policy.criticalNeed,
    )) {
      return survival(input, prepared.fallback, 'critical_noop', true, output.sentence)
    }
    return {
      kind: 'terminal',
      wireDecision: 'noop',
      outcome: 'noop',
      usedLlm: true,
      provider: reply.meta.provider,
      reply: output.sentence,
    }
  }

  return {
    kind: 'dispatch',
    call: createActDispatch(output.id, output.sentence, input.preempt),
    label: output.label,
    outcome: 'act',
    usedLlm: true,
    provider: reply.meta.provider,
    reply: output.sentence,
  }
}

async function survival(
  input: BodyDecisionInput,
  fallback: AvailableAction | null,
  cause: SurvivalFallbackCause,
  usedLlm: boolean,
  detail?: string,
): Promise<BodyDecisionResult> {
  const error = detail ? `fallback:${cause}: ${detail}` : `fallback:${cause}`
  if (fallback === null) {
    return {
      kind: 'terminal',
      wireDecision: 'noop',
      outcome: 'no_actions',
      usedLlm,
      provider: 'drive',
      reply: '',
      error,
    }
  }
  if ((await input.ports.consecutiveSameAction(input.fence.scope, fallback.id))
      >= input.policy.maxConsecutive) {
    return {
      kind: 'terminal',
      wireDecision: 'loop_capped',
      outcome: 'loop_guard',
      actionId: fallback.id,
      actionLabel: fallback.label,
      usedLlm,
      provider: 'drive',
      reply: '',
      error,
    }
  }
  // The Sim DID act, so the outcome is the autopilot one and every clock counts it. Recording a
  // refusal outcome here would hide a budget-capped Sim's own loop from the loop guard, which is
  // precisely when the drive layer runs every single turn.
  return {
    kind: 'dispatch',
    call: createActDispatch(fallback.id, '', input.preempt),
    label: fallback.label,
    outcome: 'drive',
    usedLlm,
    provider: 'drive',
    reply: '',
    error,
  }
}

import {
  ExecutionRevokedError,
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
  recordOperationalGeneration,
  type OperationalGenerationPorts,
} from './generation-admission'
import {
  LlmCapacityExhaustedError,
  type GenerateResult,
  type ProviderConfig,
} from './llm'
import { buildGeneration, type ModelFacingEvent, type PromptInput } from './prompts'
import type { DecisionOutcome } from './recording/models'
import type { DecisionTrace } from './recording/trace'
import type { RequestDeadline } from './request-deadline'
import type { SimContext } from './wire'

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
  runConfigDigest: string
  budgetUsd: string | null
  unflushedCosts: Record<string, string>
  deadline: RequestDeadline
  leaseTtlSeconds: number
  policy: BodyDecisionPolicy
  preempt: boolean
  unavailableDetail: string
  trace: DecisionTrace
  ports: BodyDecisionPorts
}

interface BodyResultBase {
  usedLlm: boolean
  provider: string
  reply: string
  error?: string | undefined
}

export type BodyDecisionResult =
  | (BodyResultBase & {
      kind: 'dispatch'
      call: ActDispatch
      label: string
      source: 'act' | 'drive' | 'budget'
    })
  | (BodyResultBase & {
      kind: 'terminal'
      wireDecision: 'noop' | 'loop_capped' | 'error'
      outcome: DecisionOutcome
      source: string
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
      input.trace.noteError('action history unavailable')
    }
  }
  const prepared = prepareAvailableActions(input.actions, input.context.needs, {
    comfort: input.policy.comfortNeed,
    critical: input.policy.criticalNeed,
    recentIds,
  }, input.policy.blockedTools)
  if (prepared.unavailableReasons.length > 0) {
    input.trace.noteError(
      `action choices unavailable: ${prepared.unavailableReasons.join('; ')}`,
    )
  }
  const actions = prepared.actions
  input.trace.menu({
    offered: prepared.offered,
    blocked: prepared.blocked,
    ranked: actions.length,
  })

  if (input.apiKey === null || input.model === null || input.model === '') {
    input.trace.noteError(input.unavailableDetail)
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
  })
  const admission = await admitGeneration({
    fence: input.fence,
    budgetUsd: input.budgetUsd,
    deadline: input.deadline,
    leaseTtlSeconds: input.leaseTtlSeconds,
    unflushedCosts: input.unflushedCosts,
    lifetimeSpend: input.ports.lifetimeSpend,
    renewLease: input.ports.renewLease,
  })
  if (admission.kind === 'budget') {
    return survival(input, prepared.fallback, 'budget', false, admission.error)
  }
  if (admission.kind === 'deadline') {
    input.trace.noteError('request deadline exhausted before generation')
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
      system: generation.system,
      messages: generation.messages,
      maxTokens: input.maxTokens,
      timeoutMs: admission.timeoutMs,
      runConfigDigest: input.runConfigDigest,
      ...(actions.length === 0
        ? {}
        : { tools: [buildActTool(actions)] }),
    })
  } catch (error) {
    if (error instanceof ExecutionRevokedError) throw error
    if (error instanceof LlmCapacityExhaustedError) {
      input.trace.noteError('per-hour model-call cap reached')
      return survival(input, prepared.fallback, 'rate_cap', error.attemptsStarted > 0)
    }
    return survival(input, prepared.fallback, 'provider_error', true)
  }

  const output = interpretBodyOutput(reply.text, reply.toolCalls, actions)
  recordOperationalGeneration(
    input.trace,
    generation,
    reply,
    input.unflushedCosts,
    output.kind === 'malformed'
      ? { outcome: 'malformed_generation', error: output.error }
      : undefined,
  )

  if (output.kind === 'rejected_action') {
    return {
      kind: 'terminal',
      wireDecision: 'noop',
      outcome: output.kind,
      source: output.kind,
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
      source: 'malformed_generation',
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
      source: 'noop',
      usedLlm: true,
      provider: reply.meta.provider,
      reply: output.sentence,
    }
  }

  return {
    kind: 'dispatch',
    call: createActDispatch(output.id, output.sentence, input.preempt),
    label: output.label,
    source: output.kind,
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
      source: 'fallback_no_actions',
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
      source: 'loop_guard',
      actionId: fallback.id,
      actionLabel: fallback.label,
      usedLlm,
      provider: 'drive',
      reply: '',
      error,
    }
  }
  return {
    kind: 'dispatch',
    call: createActDispatch(fallback.id, '', input.preempt),
    label: fallback.label,
    source: cause === 'budget' || cause === 'rate_cap' ? 'budget' : 'drive',
    usedLlm,
    provider: 'drive',
    reply: '',
    error,
  }
}

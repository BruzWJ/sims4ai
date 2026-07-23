import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import {
  bestAction,
  dynamicActionsSchema,
  prepareDynamicActions,
  type DynamicActionScoreOptions,
} from './dynamic-actions'
import {
  lifeActionsSchema,
  prepareLifeActions,
} from './life-actions'
import {
  actionDescriptor,
  actionIdSchema,
  type ActionDescriptor,
  type ActionHealth,
} from './action-descriptor'
import { wireUuidSchema } from './wire'

/** Owner contracts remain separate until this neutral wire integration boundary. */
export const availableActionsSchema = z.strictObject({
  dynamic: dynamicActionsSchema,
  life: lifeActionsSchema,
})
export type AvailableActions = z.infer<typeof availableActionsSchema>
export type AvailableAction = ActionDescriptor

export interface PreparedAvailableActions {
  actions: AvailableAction[]
  fallback: AvailableAction | null
  health: 'ready' | 'partial' | 'unavailable'
  unavailableReasons: string[]
  offered: number
  blocked: number
}

interface CandidateToolCall {
  name?: string
  args?: Record<string, unknown>
}

export const actDispatchSchema = z.strictObject({
  id: wireUuidSchema,
  name: z.literal('act'),
  args: z.strictObject({
    action_id: actionIdSchema,
    reason: z.string(),
    preempt: z.boolean(),
  }),
})
export type ActDispatch = z.infer<typeof actDispatchSchema>

/** The one result vocabulary shared by every owner behind the public `act` contract. */
export const actResultSchema = z.strictObject({
  status: z.enum(['acted', 'failed', 'gone', 'unavailable']),
  error: z.string().max(200).optional(),
})
export type ActResult = z.infer<typeof actResultSchema>

export function createActDispatch(
  actionId: string,
  reason: string,
  preempt: boolean,
): ActDispatch {
  return {
    id: randomUUID(),
    name: 'act',
    args: { action_id: actionId, reason, preempt },
  }
}

export function formatActionMenu(
  actions: readonly AvailableAction[],
  health: 'ready' | 'partial' | 'unavailable',
): string {
  const lines: string[] = []
  if (actions.length > 0) {
    lines.push('', '=== WHAT YOU CAN DO RIGHT NOW ===')
    for (const action of actions) {
      lines.push(`[${action.id}] ${action.label}${action.target ? ` — ${action.target}` : ''}`)
    }
    lines.push('Pick ONE with act(action_id=…), or do nothing if none fits.')
  }
  if (health !== 'ready') {
    lines.push('', health === 'unavailable'
      ? 'Your immediate choices are unavailable right now.'
      : 'Some immediate choices may be missing.')
  }
  return lines.join('\n')
}

export function combinedActionHealth(
  dynamic: ActionHealth,
  life: ActionHealth,
): 'ready' | 'partial' | 'unavailable' {
  if (dynamic.status === 'unavailable' && life.status === 'unavailable') return 'unavailable'
  if (dynamic.status === 'ready' && life.status === 'ready') return 'ready'
  return 'partial'
}

export function hasAvailableActions(actions: AvailableActions): boolean {
  return actions.dynamic.entries.length > 0 || actions.life.entries.length > 0
}

/**
 * Preserve owner policy until both branches have been projected to the neutral agent contract.
 *
 * Dynamic actions alone are denylisted, motive-ranked, and eligible for survival fallback. Life
 * actions remain untouched by those policies. Callers receive no owner tag or owner-specific
 * branch to inspect.
 */
export function prepareAvailableActions(
  available: AvailableActions,
  needs: Record<string, number>,
  options: DynamicActionScoreOptions,
  blockedPatterns: readonly string[],
): PreparedAvailableActions {
  const dynamic = prepareDynamicActions(
    available.dynamic.entries,
    needs,
    options,
    blockedPatterns,
  )
  const fallback = bestAction(dynamic.survival, needs, options)
  return {
    actions: [
      ...dynamic.actions,
      ...prepareLifeActions(available.life.entries),
    ],
    fallback: fallback === null ? null : actionDescriptor(fallback),
    health: combinedActionHealth(available.dynamic.health, available.life.health),
    unavailableReasons: [available.dynamic.health, available.life.health]
      .filter((ownerHealth) => ownerHealth.status === 'unavailable')
      .flatMap((ownerHealth) => ownerHealth.reasons),
    offered: dynamic.offered + available.life.entries.length,
    blocked: dynamic.blocked,
  }
}

/** The one action tool. Its `action_id` enum is exactly the current menu. */
export function buildActTool(actions: readonly AvailableAction[]) {
  return {
    name: 'act',
    description:
      'Do one thing from the list of what you can do right now. Pick the action_id that best ' +
      'fits what you want to do. If nothing fits, do not call this tool.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action_id: { type: 'string', enum: actions.map((a) => a.id) },
        reason: {
          type: 'string',
          description:
            'One sentence, present tense, in your own voice — what you want and why, e.g. ' +
            '"want to watch tv because I\'m bored". No menu labels, clocks, or technical jargon.',
        },
      },
      required: ['action_id', 'reason'],
    },
  } as const
}

/**
 * Keep only model calls authorized by the exact offered menu, then cap body work to one.
 *
 * Membership comes before argument interpretation so an invented or incomplete call cannot hide
 * a later offered choice. An offered call remains authoritative even when another required
 * argument is malformed; `interpretActArgs` owns that contract.
 */
export function safeActCalls<T extends CandidateToolCall>(
  calls: readonly T[],
  actions: readonly AvailableAction[],
): T[] {
  const offered = new Set(actions.map((action) => action.id))
  return calls
    .filter((call) => call.name === 'act'
      && typeof call.args?.['action_id'] === 'string'
      && offered.has(call.args['action_id']))
    .slice(0, 1)
}

export type ActionSelection =
  | { kind: 'selected'; id: string; label: string; reason: string }
  | { kind: 'rejected'; reason: string }
  | { kind: 'malformed'; error: string }

/** Strict membership gate for the combined public `act` menu. */
export function interpretActArgs(
  value: unknown,
  actions: readonly AvailableAction[],
): ActionSelection {
  const args = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  const id = args['action_id']
  if (typeof id !== 'string' || id === '' || id !== id.trim()) {
    return { kind: 'malformed', error: 'act call missing action_id' }
  }
  const reason = typeof args['reason'] === 'string' ? args['reason'].trim() : ''
  if (reason === '') return { kind: 'malformed', error: 'act call missing authored reason' }
  if (Object.keys(args).length !== 2 || !Object.hasOwn(args, 'action_id')
      || !Object.hasOwn(args, 'reason')) {
    return { kind: 'malformed', error: 'act call has invalid arguments' }
  }
  const action = actions.find((item) => item.id === id)
  return action === undefined
    ? { kind: 'rejected', reason }
    : { kind: 'selected', id, label: action.label, reason }
}

import { z } from 'zod'

import {
  actionDescriptor,
  actionDescriptorSchema,
  actionHealthSchema,
  recencyMultiplier,
  type ActionDescriptor,
} from './action-descriptor'

export const dynamicActionSchema = actionDescriptorSchema.extend({
  category: z.string(),
  commodities: z.array(z.string()),
})
export type DynamicAction = z.infer<typeof dynamicActionSchema>
export const dynamicActionsSchema = z.strictObject({
  entries: z.array(dynamicActionSchema),
  health: actionHealthSchema,
})
export type DynamicActions = z.infer<typeof dynamicActionsSchema>

export interface DynamicActionScoreOptions {
  comfort?: number
  critical?: number
  recentIds?: readonly string[]
}

export function scoreDynamicAction(
  action: DynamicAction,
  needs: Record<string, number>,
  opts: DynamicActionScoreOptions = {},
): number {
  const { comfort = 55, critical = 20, recentIds = [] } = opts
  let score = 1
  for (const commodity of action.commodities) {
    const level = needs[commodity.toLowerCase()]
    if (level === undefined) continue
    if (level < critical) score += 100 + (critical - level)
    else if (level < comfort) score += comfort - level
  }
  return score * recencyMultiplier(action.id, recentIds)
}

/** Apply only dynamic-owner motive ranking, then project to the neutral agent contract. */
export function prepareDynamicActions(
  entries: readonly DynamicAction[],
  needs: Record<string, number>,
  opts: DynamicActionScoreOptions,
): ActionDescriptor[] {
  return entries
    .map((action, index) => ({
      action,
      index,
      score: scoreDynamicAction(action, needs, opts),
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ action }) => actionDescriptor(action))
}

/** Select a survival action only for the single lowest visible motive. */
export function bestAction(
  actions: readonly DynamicAction[],
  needs: Record<string, number>,
  opts: DynamicActionScoreOptions = {},
): DynamicAction | null {
  const lowest = Object.entries(needs).reduce<[string, number] | null>((selected, current) => {
    if (selected === null) return current
    if (current[1] < selected[1]) return current
    if (current[1] > selected[1]) return selected
    return current[0] < selected[0] ? current : selected
  }, null)
  if (lowest === null) return null

  const candidates = actions.filter((action) => action.commodities.some(
    (commodity) => commodity.toLowerCase() === lowest[0],
  ))
  const top = candidates
    .map((action, index) => ({
      action, index, score: scoreDynamicAction(action, needs, opts),
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index)[0]
  return top?.action ?? null
}

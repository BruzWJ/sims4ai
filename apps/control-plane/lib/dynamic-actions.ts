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

export interface PreparedDynamicActions {
  actions: ActionDescriptor[]
  survival: DynamicAction[]
  offered: number
  blocked: number
}

/** Apply only dynamic-owner policy, then project to the neutral agent contract. */
export function prepareDynamicActions(
  entries: readonly DynamicAction[],
  needs: Record<string, number>,
  opts: DynamicActionScoreOptions,
  blockedPatterns: readonly string[],
): PreparedDynamicActions {
  const survival = entries.filter((action) => !isBlocked(action, blockedPatterns))
  const ranked = survival
    .map((action, index) => ({
      action,
      index,
      score: scoreDynamicAction(action, needs, opts),
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ action }) => action)
  return {
    actions: ranked.map(actionDescriptor),
    survival,
    offered: entries.length,
    blocked: entries.length - survival.length,
  }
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

const BLOCKED_LABEL_RE =
  /\b(die|death|kill|murder|reset\s*(sim|object)?|delete|motherlode|rosebud|kaching|cheat|debug|set\s*money|money\s*cheat|age\s*up|set\s*age|make\s*(a\s*)?ghost|resurrect|possess|add\s*to\s*(active\s*)?family)\b/i
const BLOCKED_BRAND_STEMS = [
  'wicked', 'mccc', 'mccommand', 'mastercontroller', 'nisa', 'sacrificial',
  'testingcheats', 'cheatcode', 'basemental',
] as const
const BLOCKED_CATEGORY_SUBSTR = ['debug', 'cheat', 'admin', 'developer'] as const

export function isBlocked(action: DynamicAction, extraPatterns: readonly string[] = []): boolean {
  const text = `${action.label} ${action.category}`.toLowerCase()
  if (BLOCKED_LABEL_RE.test(text)) return true
  const compact = text.replace(/[^a-z0-9]/g, '')
  if (BLOCKED_BRAND_STEMS.some((stem) => compact.includes(stem))) return true
  if (BLOCKED_CATEGORY_SUBSTR.some((part) => action.category.toLowerCase().includes(part)))
    return true
  return extraPatterns.some((pattern) => pattern !== '' && text.includes(pattern.toLowerCase()))
}

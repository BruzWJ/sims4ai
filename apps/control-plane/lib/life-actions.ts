import { z } from 'zod'

import {
  actionDescriptor,
  actionHealthSchema,
  actionWireSchema,
  type ActionDescriptor,
} from './action-descriptor'

/** One surface for all four panels: a Sim's own records, reachable without an object or a walk. */
const lifeSurfaceSchema = actionWireSchema.extend({ source: z.literal('life') })

export const lifeActionSchema = z.discriminatedUnion('category', [
  lifeSurfaceSchema.extend({
    target: z.literal('Rewards'),
    category: z.literal('rewards'),
  }),
  lifeSurfaceSchema.extend({
    target: z.literal('Clubs'),
    category: z.literal('club'),
  }),
  lifeSurfaceSchema.extend({
    target: z.literal('Calendar'),
    category: z.literal('calendar'),
  }),
  lifeSurfaceSchema.extend({
    target: z.literal('Inventory'),
    category: z.literal('inventory'),
  }),
])
export type LifeAction = z.infer<typeof lifeActionSchema>
export const lifeActionsSchema = z.strictObject({
  entries: z.array(lifeActionSchema),
  health: actionHealthSchema,
})

export function prepareLifeActions(entries: readonly LifeAction[]): ActionDescriptor[] {
  return entries.map(actionDescriptor)
}

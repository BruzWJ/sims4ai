import { z } from 'zod'

import {
  actionDescriptor,
  actionDescriptorSchema,
  actionHealthSchema,
  type ActionDescriptor,
} from './action-descriptor'

export const lifeActionSchema = z.discriminatedUnion('category', [
  actionDescriptorSchema.extend({
    target: z.literal('Rewards'),
    category: z.literal('rewards'),
  }),
  actionDescriptorSchema.extend({
    target: z.literal('Clubs'),
    category: z.literal('club'),
  }),
  actionDescriptorSchema.extend({
    target: z.literal('Calendar'),
    category: z.literal('calendar'),
  }),
  actionDescriptorSchema.extend({
    target: z.literal('Inventory'),
    category: z.literal('inventory'),
  }),
])
export type LifeAction = z.infer<typeof lifeActionSchema>
export const lifeActionsSchema = z.strictObject({
  entries: z.array(lifeActionSchema),
  health: actionHealthSchema,
})
export type LifeActions = z.infer<typeof lifeActionsSchema>

export function prepareLifeActions(entries: readonly LifeAction[]): ActionDescriptor[] {
  return entries.map(actionDescriptor)
}

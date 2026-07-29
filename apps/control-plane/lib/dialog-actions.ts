import { z } from 'zod'

import { actionHealthSchema, actionWireSchema } from './action-descriptor'

/**
 * The choices a window the GAME opened is waiting on.
 *
 * A third menu owner beside `dynamic` and `life`, and the only one that is EXCLUSIVE: while a
 * window stands the mod offers nothing else, because a modal is modal (ARCHITECTURE.md §3). So an
 * event carrying dialog entries carries empty ones for the other two, and that is correct rather
 * than a degraded scan.
 *
 * The label is whatever words the window's own response carried — the game authors those, so
 * nothing here constrains them beyond the shared wire shape.
 */
export const dialogActionSchema = actionWireSchema.extend({
  source: z.literal('dialog'),
  /** A window offers choices and nothing else; there is no second kind to discriminate on. */
  category: z.literal('choice'),
  /** A choice belongs to the window, not to an object in the room. */
  target: z.literal(''),
})
export type DialogAction = z.infer<typeof dialogActionSchema>

export const dialogActionsSchema = z.strictObject({
  entries: z.array(dialogActionSchema),
  health: actionHealthSchema,
})

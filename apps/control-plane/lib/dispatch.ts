import { randomUUID } from 'node:crypto'
import { z } from 'zod'

export const wireToolCallSchema = z.discriminatedUnion('name', [
  z.object({
    id: z.string().uuid(),
    name: z.literal('act'),
    args: z.object({
      action_id: z.string().min(1),
      reason: z.string(),
      preempt: z.boolean(),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().uuid(),
    name: z.literal('set_aspiration'),
    args: z.object({ aspiration: z.string().min(1) }).strict(),
  }).strict(),
])

export type WireToolCall = z.infer<typeof wireToolCallSchema>
export type ActDispatch = Extract<WireToolCall, { name: 'act' }>
export type SetAspirationDispatch = Extract<WireToolCall, { name: 'set_aspiration' }>

/** Provider call ids are response metadata; every operational act has one exact server contract. */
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

/** The sole non-affordance game write also receives a server-owned dispatch UUID. */
export function createSetAspirationDispatch(aspiration: string): SetAspirationDispatch {
  return {
    id: randomUUID(),
    name: 'set_aspiration',
    args: { aspiration },
  }
}

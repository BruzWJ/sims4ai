import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import { wireUuidSchema } from './wire'

export const setAspirationDispatchSchema = z.strictObject({
  id: wireUuidSchema,
  name: z.literal('set_aspiration'),
  args: z.strictObject({ aspiration: z.string().min(1) }),
})
export type SetAspirationDispatch = z.infer<typeof setAspirationDispatchSchema>

/** Every exact result shape the current reflection-only aspiration executor can produce. */
export const setAspirationResultSchema = z.strictObject({
  status: z.enum(['acted', 'failed']),
  error: z.string().max(200).optional(),
})

export function createSetAspirationDispatch(aspiration: string): SetAspirationDispatch {
  return {
    id: randomUUID(),
    name: 'set_aspiration',
    args: { aspiration },
  }
}

/** Reflection may stage at most one game-owned aspiration write. */
export function hasAtMostOneAspirationCall(calls: readonly { name?: string }[]): boolean {
  return calls.filter((call) => call.name === 'set_aspiration').length <= 1
}

export interface Ambition {
  aspiration: string
  label: string
  category: string | null
}

export function buildSetAspirationTool(options: readonly Ambition[]) {
  return {
    name: 'set_aspiration',
    description: 'Commit to one aspiration from the available choices, or call nothing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        aspiration: {
          type: 'string',
          enum: options.map((option) => option.aspiration),
          description: options.map((option) => `${option.aspiration} = ${option.label}`).join('; '),
        },
      },
      required: ['aspiration'],
    },
  } as const
}

export function safeSetAspiration(
  toolCalls: readonly {
    id?: string
    name?: string
    args?: Record<string, unknown>
  }[],
  valid: ReadonlySet<string>,
): SetAspirationDispatch | null {
  if (!hasAtMostOneAspirationCall(toolCalls)) return null
  const selected = toolCalls.find((call) => call.name === 'set_aspiration')
  if (selected === undefined) return null
  const args = selected.args
  if (args === undefined || Object.keys(args).length !== 1
      || !Object.hasOwn(args, 'aspiration')) return null
  const aspiration = args['aspiration']
  return typeof aspiration === 'string' && aspiration !== ''
      && aspiration === aspiration.trim() && valid.has(aspiration)
    ? createSetAspirationDispatch(aspiration)
    : null
}

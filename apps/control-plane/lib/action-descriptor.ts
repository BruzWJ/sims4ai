import { z } from 'zod'

export const actionIdSchema = z.string().regex(/^[0-9a-f]{64}$/)

/** The only action shape visible after owner-specific processing. */
export const actionDescriptorSchema = z.strictObject({
  id: actionIdSchema,
  label: z.string(),
  target: z.string(),
})
export type ActionDescriptor = z.infer<typeof actionDescriptorSchema>

export const actionHealthSchema = z.strictObject({
  status: z.enum(['ready', 'partial', 'unavailable']),
  reasons: z.array(z.string()),
})
export type ActionHealth = z.infer<typeof actionHealthSchema>

export function actionDescriptor(
  action: Pick<ActionDescriptor, 'id' | 'label' | 'target'>,
): ActionDescriptor {
  return { id: action.id, label: action.label, target: action.target }
}

export function recencyMultiplier(id: string, recentIds: readonly string[] = []): number {
  const index = recentIds.indexOf(id)
  return index < 0 ? 1 : index === 0 ? 0.25 : 0.5
}

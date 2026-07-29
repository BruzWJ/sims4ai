import { z } from 'zod'

export const actionIdSchema = z.string().regex(/^[0-9a-f]{64}$/)

/**
 * L1 of the menu: the surface the Sim reached the action through.
 *
 * Not the game's own pie-menu category — three quarters of affordances tune none, so grouping on
 * that alone yields one giant unnamed bucket. The surface is the enumeration branch that produced
 * the entry, which is what a player's own hand reaches for: the phone, its pockets, the map, the
 * room in front of it. A pack's additions land in an existing branch, so they group on day one.
 */
// Every source the mod enumerates, and each one is a real place the Sim can reach: its phone
// (gated by the engine's own DISABLE_PHONE_TESTS), what it carries, what is in the room, where it
// can walk, and a window the game opened. There is no synthetic surface — `life` was one, and it
// offered an infant five parties it could not host.
const actionSourceSchema = z.enum(['phone', 'carrying', 'go', 'here', 'dialog'])
export type ActionSource = z.infer<typeof actionSourceSchema>

/** What every enumeration source states about an action on the wire. */
export const actionWireSchema = z.strictObject({
  id: actionIdSchema,
  label: z.string(),
  target: z.string(),
  source: actionSourceSchema,
})

/**
 * The only action shape visible after owner-specific processing.
 *
 * Derived from the wire schema rather than restated, so a field added there cannot be forgotten
 * here — but as a TYPE, not a zod object: nothing ever parses this shape (it is produced by our own
 * code, from already-validated wire data), and building a schema at module load to feed `z.infer`
 * implied a runtime check that never happens.
 */
export type ActionDescriptor = z.infer<typeof actionWireSchema> & {
  /** The game's own category, resolved to its root path — '' when the affordance tunes none. */
  group: string
}

export const actionHealthSchema = z.strictObject({
  status: z.enum(['ready', 'partial', 'unavailable']),
  reasons: z.array(z.string()),
})
export type ActionHealth = z.infer<typeof actionHealthSchema>

/**
 * The one choke point every owner's entries funnel through — so it is the one place that can keep
 * what the menu groups on. It used to project the category away before any renderer saw it.
 */
export function actionDescriptor(
  action: z.infer<typeof actionWireSchema> & { category: string },
): ActionDescriptor {
  return {
    id: action.id,
    label: action.label,
    target: action.target,
    source: action.source,
    group: action.category,
  }
}

export function recencyMultiplier(id: string, recentIds: readonly string[] = []): number {
  const index = recentIds.indexOf(id)
  return index < 0 ? 1 : index === 0 ? 0.25 : 0.5
}

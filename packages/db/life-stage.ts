/**
 * The life stages, in the order a Sim lives them.
 *
 * A leaf like `clock.ts`: it imports nothing, so both the SQL that buckets memories by stage and
 * the UI that labels them can read the same list. The order IS the data — an ordinal is a position
 * in this array — so a second copy is not a duplicate name, it is a second opinion about which
 * stage came first, and the one that was hand-written as a SQL `CASE` had to be kept in step by
 * hand across two languages.
 */
export const MEMORY_STAGES = [
  'infant', 'toddler', 'child', 'teen', 'youngadult', 'adult', 'elder',
] as const
export type MemoryStage = (typeof MEMORY_STAGES)[number]

/** Aspiration is chosen at teen — the first stage the game requires one. */
export const TEEN_ORDINAL = 3

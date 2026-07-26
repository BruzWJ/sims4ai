/**
 * Roster grouping — the households the game itself groups by, folded out of a flat Sim list.
 *
 * Grouping ONLY. Identity is still (player_id, sim_id), so a Sim that marries out or moves house
 * keeps its one continuous life and simply appears under a different heading next time.
 */

export interface HouseholdGroup<T> {
  /** Stable React key. Not the household id: two installs can share one — see below. */
  key: string
  playerId: string
  householdId: string
  name: string
  rows: T[]
}

interface Groupable {
  playerId: string
  simId: string
  simName: string | null
  householdId: string
  householdName: string
}

/**
 * Group by (player_id, household_id), name-ordered.
 *
 * The PLAYER is part of the key because one account can own two game installs whose saves happen
 * to share a household id; those are different families and merging them would put a stranger's
 * Sims in your card grid. The NAME cannot be the key either — two households in one save may
 * legitimately both be called "Goth", and folding them together would hide one of them.
 */
export function groupHouseholds<T extends Groupable>(sims: T[]): HouseholdGroup<T>[] {
  const by = new Map<string, HouseholdGroup<T>>()
  for (const sim of sims) {
    // Joined on the unit separator: ids are arbitrary strings from the game, so the key has to be
    // built on a character neither of them can contain.
    const key = `${sim.playerId}\u001Fid:${sim.householdId}`
    const group = by.get(key)
    if (group !== undefined) {
      group.rows.push(sim)
      continue
    }
    // Household is NOT NULL, so every Sim groups under a named household — there is no "unknown"
    // bucket. Id and name are taken from the first Sim seen for that key.
    by.set(key, {
      key,
      playerId: sim.playerId,
      householdId: sim.householdId,
      name: sim.householdName,
      rows: [sim],
    })
  }

  const groups = [...by.values()]
  // Human order, not `last_seen` order: a roster that reshuffles under the 10s refresh is one you
  // cannot point at. An unnamed Sim sorts last rather than first, where a null would put it.
  for (const group of groups) {
    group.rows.sort((a, b) =>
      compareNames(a.simName, b.simName) || a.simId.localeCompare(b.simId))
  }
  return groups.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key))
}

function compareNames(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a.localeCompare(b)
}

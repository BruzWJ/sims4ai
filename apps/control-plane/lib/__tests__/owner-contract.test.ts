/**
 * The menu owners are a CROSS-PROCESS contract, and nothing was holding both ends.
 *
 * The mod names its owners in `available_actions._OWNERS`; the server names them in
 * `availableActionsSchema`, which is strict. Adding one on the mod side only made every single
 * `POST /v1/events` fail with 400 `Unrecognized key: "dialog"` — the Sim stopped living entirely —
 * and BOTH suites stayed green, because the mod tests only ever validated the mod's own shape and
 * the server tests only ever fed the server shapes it already knew.
 *
 * This reads the mod's Python source directly. That is deliberate: any test that restated the
 * owner list in TypeScript would be a third copy, and a third copy is how this breaks again.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { availableActionsSchema } from '../actions'

const MOD_FACADE = join(
  import.meta.dirname, '../../../../sims4_ai_mod/ai_sim_mod/available_actions.py',
)

/** The `_OWNERS = (a, b, c)` tuple, as module names. */
function modOwnerModules(): string[] {
  const source = readFileSync(MOD_FACADE, 'utf8')
  const tuple = /^_OWNERS\s*=\s*\(([^)]*)\)/m.exec(source)
  if (tuple === null) throw new Error('the mod no longer declares _OWNERS as a tuple')
  return tuple[1]!.split(',').map((name) => name.trim()).filter(Boolean)
}

/** Each owner module declares the wire key it answers under: `OWNER = "dialog"`. */
function ownerKeyOf(moduleName: string): string {
  const source = readFileSync(
    join(import.meta.dirname, `../../../../sims4_ai_mod/ai_sim_mod/${moduleName}.py`), 'utf8',
  )
  const owner = /^OWNER\s*=\s*["']([^"']+)["']/m.exec(source)
  if (owner === null) throw new Error(`${moduleName} declares no OWNER key`)
  return owner[1]!
}

describe('the act menu owner set', () => {
  it('names the same owners on both sides of the wire', () => {
    const fromMod = modOwnerModules().map(ownerKeyOf).sort()
    const fromServer = Object.keys(availableActionsSchema.shape).sort()

    expect(fromServer).toEqual(fromMod)
  })

  it('refuses an envelope missing an owner the mod always sends', () => {
    // Strict in both directions: a dropped owner is as wrong as an extra one, because the server
    // reads `.health` off every one of them.
    const owner = { entries: [], health: { status: 'ready' as const, reasons: [] } }
    const complete = Object.fromEntries(
      Object.keys(availableActionsSchema.shape).map((key) => [key, owner]),
    )
    expect(availableActionsSchema.safeParse(complete).success).toBe(true)

    for (const dropped of Object.keys(complete)) {
      const partial = { ...complete }
      delete partial[dropped]
      expect(availableActionsSchema.safeParse(partial).success).toBe(false)
    }
  })
})

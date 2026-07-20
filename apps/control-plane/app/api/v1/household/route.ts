/**
 * POST /v1/household — the roster sync.
 *
 * The mod sends every Sim in the player's household; the server registers all of them against the
 * tenant that owns the API key. This is how a Sim becomes known, and it exists because the old
 * route could not work:
 *
 *   `registerSim` ran on the EVENT path, and events only ever fired for the Sim the player had
 *   selected in-game. So an unselected Sim never registered, never appeared in the control plane,
 *   could never be enabled, and therefore never fired an event. Circular, and silent — the Sim
 *   simply was not there.
 *
 * Registration is deliberately decoupled from drivability. A household member at work in a rabbit
 * hole, or on another lot, has a `SimInfo` but no instanced `Sim`, so the game may not let us act
 * for it right now — but it is still a real person in this household and belongs in the roster.
 * Whether it can be driven is answered per event, later, by whether the game affords anything.
 *
 * Tenancy comes from the verified key, NEVER from the body. The body names a `player_id`, which is
 * user-controlled input: honouring it would let any valid key claim another tenant's household.
 * `registerSim`'s upsert keeps ownership first-come-then-fixed, so a second tenant naming an
 * already-owned Sim adopts nothing.
 */
import { db } from '../../../../../../packages/db/index'
import { claimOwnership, resolveTenant } from '../../../../lib/auth'
import { registerSim } from '../../../../lib/control'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/** Guards a household big enough to be a mistake or an attack rather than a family. */
const MAX_SIMS = 64

interface HouseholdBody {
  player_id?: unknown
  household_id?: unknown
  household_name?: unknown
  sims?: unknown
}

interface RosterEntry {
  simId: string
  simName: string | null
}

/** Tolerant of the mod's shape, like every other reader of game-supplied data. */
function parseRoster(raw: unknown): RosterEntry[] {
  if (!Array.isArray(raw)) return []
  const out: RosterEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const simId = typeof rec['sim_id'] === 'string' ? rec['sim_id'] : String(rec['sim_id'] ?? '')
    // "0" is the mod's "no Sim" sentinel — registering it would create one shared life that every
    // id-less Sim in every household writes into.
    if (simId === '' || simId === '0' || seen.has(simId)) continue
    seen.add(simId)
    const name = rec['sim_name']
    out.push({ simId, simName: typeof name === 'string' && name !== '' ? name : null })
    if (out.length >= MAX_SIMS) break
  }
  return out
}

export async function POST(req: Request): Promise<Response> {
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return json({ error: { code: 'AUTH_TOKEN_MISMATCH', message: 'invalid or missing API key' } }, 401)
  }

  let raw: HouseholdBody
  try {
    raw = (await req.json()) as HouseholdBody
  } catch {
    return json({ error: { code: 'INVALID_JSON', message: 'body is not JSON' } }, 400)
  }

  const playerId = typeof raw.player_id === 'string' ? raw.player_id : ''
  if (playerId === '') {
    return json({ error: { code: 'INVALID_REQUEST', message: 'player_id is required' } }, 400)
  }

  // Grouping only. Identity stays (player_id, sim_id), so a Sim that moves house keeps its life.
  const householdId = typeof raw.household_id === 'string' ? raw.household_id : ''
  const householdName = typeof raw.household_name === 'string' ? raw.household_name.slice(0, 120) : ''

  const roster = parseRoster(raw.sims)

  // One upsert per Sim rather than one statement: `registerSim` already carries the ownership and
  // name-preservation rules, and a second bulk path would be a second place for them to drift.
  // Households are small; this is a handful of indexed upserts on a primary key.
  const sims: { sim_id: string; status: string; configured: boolean }[] = []
  for (const entry of roster) {
    try {
      // OWNERSHIP FIRST. `registerSim`'s upsert protects the `user_id` column — it COALESCEs, so a
      // second tenant cannot take a Sim — but it still writes `sim_name`. Without this gate a
      // valid key could rename another tenant's Sims by naming their ids, which is exactly what
      // the first cross-tenant test of this endpoint did: HTTP 200, and the victim's Sim came back
      // called "Stolen". The events path has always claimed before registering; this endpoint was
      // written without it.
      const owned = await claimOwnership(db, tenant, playerId, entry.simId)
      if (!owned.ok) continue

      const config = await registerSim(
        db,
        { playerId, simId: entry.simId },
        {
          simName: entry.simName,
          userId: tenant.userId,
          householdId: householdId === '' ? null : householdId,
          householdName: householdName === '' ? null : householdName,
        },
      )
      sims.push({
        sim_id: entry.simId,
        status: config.status,
        configured: config.model !== null,
      })
    } catch (e) {
      // One malformed Sim must not cost the rest of the household its registration.
      console.error('[household] failed to register', entry.simId, e)
    }
  }

  // The roster comes back so the mod can see what the server made of it — a Sim that registered
  // but is `unconfigured` is waiting on a human in the control plane, which is exactly the state
  // the setup flow needs to be able to show.
  return json({ player_id: playerId, sims }, 200)
}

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
import { z } from 'zod'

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

const playerIdSchema = z.string().regex(/^player-[0-9a-f]{32}$/)
const simIdSchema = z.string().regex(/^[1-9]\d*$/)
const householdIdSchema = z.string().regex(/^[1-9]\d*$/).nullable()

const rosterEntrySchema = z.strictObject({
  sim_id: simIdSchema,
  sim_name: z.string().min(1).nullable(),
})

const householdBodySchema = z.strictObject({
  player_id: playerIdSchema,
  household_id: householdIdSchema,
  household_name: z.string().min(1).max(120).nullable(),
  sims: z.array(rosterEntrySchema).min(1).max(MAX_SIMS).superRefine((sims, ctx) => {
    const seen = new Set<string>()
    for (const [index, sim] of sims.entries()) {
      if (seen.has(sim.sim_id)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'sim_id'],
          message: 'sim_id must be unique within a household roster',
        })
      }
      seen.add(sim.sim_id)
    }
  }),
})

export async function POST(req: Request): Promise<Response> {
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return json({ error: { code: 'AUTH_KEY_MISMATCH', message: 'invalid or missing API key' } }, 401)
  }

  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return json({ error: { code: 'INVALID_JSON', message: 'body is not JSON' } }, 400)
  }

  const parsed = householdBodySchema.safeParse(raw)
  if (!parsed.success) {
    return json({
      error: { code: 'INVALID_REQUEST', message: 'invalid household roster' },
    }, 400)
  }

  const { player_id: playerId, household_id: householdId, household_name: householdName } = parsed.data

  const owned = await claimOwnership(db, tenant, playerId)
  if (!owned.ok) {
    return json({ error: { code: 'NOT_YOUR_SIM', message: 'this game install belongs to another account' } }, 403)
  }

  // The roster is one fact, so register it in one transaction. A malformed or failed row must not
  // leave a partial household in which some members can be configured and others do not exist.
  const sims = await db.transaction(async (tx) => {
    const registered: { sim_id: string; status: string }[] = []
    for (const entry of parsed.data.sims) {
      const config = await registerSim(
        tx,
        tenant.userId,
        { playerId, simId: entry.sim_id },
        {
          simName: entry.sim_name,
          householdId,
          householdName,
        },
      )
      registered.push({
        sim_id: entry.sim_id,
        status: config.status,
      })
    }
    return registered
  })

  // The roster comes back so the mod can see what the server made of it — a Sim that registered
  // but is `unconfigured` is waiting on a human in the control plane, which is exactly the state
  // the setup flow needs to be able to show.
  return json({ player_id: playerId, sims }, 200)
}

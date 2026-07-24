import { db } from '../../../../../../packages/db/index'
import { z } from 'zod'

import { claimOwnership } from '../../../../lib/auth'
import {
  InactiveCaptureSessionError,
  registerCaptureSession,
  registerSim,
} from '../../../../lib/control'
import { modJson, readModJsonRequest } from '../../../../lib/mod-http'
import { wirePlayerIdSchema, wireSimIdSchema, wireUuidSchema } from '../../../../lib/wire'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const MAX_SIMS = 64

const rosterEntrySchema = z.strictObject({
  sim_id: wireSimIdSchema,
  sim_name: z.string().min(1).nullable(),
})

const householdBodySchema = z.strictObject({
  capture_session_id: wireUuidSchema,
  player_id: wirePlayerIdSchema,
  // Household is NOT NULL end to end: the mod refuses to publish a roster whose household it could
  // not read, so a missing or null household here is a malformed request, not a Sim without one.
  household_id: wireSimIdSchema,
  household_name: z.string().min(1).max(120),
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
  const request = await readModJsonRequest(req)
  if (request instanceof Response) return request
  const { tenant, body: raw } = request

  const parsed = householdBodySchema.safeParse(raw)
  if (!parsed.success) {
    return modJson(
      { error: { code: 'INVALID_REQUEST', message: 'invalid household roster' } },
      400,
    )
  }

  const { player_id: playerId, household_id: householdId, household_name: householdName } = parsed.data

  const owned = await claimOwnership(db, tenant, playerId)
  if (!owned.ok) {
    return modJson(
      { error: { code: 'NOT_YOUR_SIM', message: 'this game install belongs to another account' } },
      403,
    )
  }

  try {
    await registerCaptureSession(
      db,
      tenant.userId,
      playerId,
      parsed.data.capture_session_id,
    )
  } catch (error) {
    if (error instanceof InactiveCaptureSessionError) {
      return modJson(
        { error: { code: 'CAPTURE_SESSION_REVOKED', message: error.message } },
        409,
      )
    }
    throw error
  }

  const sims = await db.transaction(async (tx) => {
    const registered: { sim_id: string; status: string; control_epoch: number }[] = []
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
        control_epoch: config.controlEpoch,
      })
    }
    return registered
  })

  return modJson({
    capture_session_id: parsed.data.capture_session_id,
    player_id: playerId,
    sims,
  }, 200)
}

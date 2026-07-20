/**
 * GET /v1/status — what the `ai.status` cheat prints in-game.
 *
 * Kept even though the control plane shows more, because the game is usually on another screen
 * (or another machine) from the browser, and "is this Sim actually running" is the first thing a
 * player asks. Scoped by ?player_id=&sim_id=.
 *
 * Field names match what the mod reads (main.py): chain[].name/.healthy/.last_error,
 * autonomy, memory_provider, live.enabled, live.scope.*. Changing them silently breaks the
 * in-game readout, since the mod ships compiled inside the player's install.
 */
import { db } from '../../../../../../packages/db/index'
import { llmCallsLastHour, decisionsThisSession, type Scope } from '../../../../../../packages/db/index'
import { resolveTenant } from '../../../../lib/auth'
import { claimOwnership } from '../../../../lib/auth'
import { listSims } from '../../../../lib/control'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(req: Request): Promise<Response> {
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return Response.json(
      { error: { code: 'AUTH_TOKEN_MISMATCH', message: 'invalid or missing API key' } },
      { status: 401 },
    )
  }

  const url = new URL(req.url)
  const playerId = url.searchParams.get('player_id') ?? ''
  const simId = url.searchParams.get('sim_id') ?? ''

  const body: Record<string, unknown> = {
    // The provider chain is per-Sim now, so a global health list would be a lie. Reported per
    // scope below instead.
    chain: [],
    // No `mode`. There was exactly one — 'autonomous' — hardcoded here and echoed by the mod, so
    // it was a constant pretending to be configuration. A Sim is either enabled or it is not, and
    // that is `status`.
    autonomy: 'live',
    memory_provider: 'none',
    live: { enabled: false } as Record<string, unknown>,
  }

  if (playerId !== '' && simId !== '') {
    // Ownership, not just authentication. Without this any valid key could read another
    // tenant's Sim simply by naming their ids — the body/query says WHICH Sim, the key says
    // WHOSE (lib/auth.ts).
    const owned = await claimOwnership(db, tenant, playerId, simId)
    if (!owned.ok) {
      return Response.json(
        { error: { code: 'NOT_YOUR_SIM', message: 'this Sim belongs to another account' } },
        { status: 403 },
      )
    }

    // READ ONLY. This is a GET: registering here let a caller create control-plane rows for
    // arbitrary ids just by polling status, filling another tenant's Sim list with junk.
    // Registration belongs to the event path, which is the only place a Sim genuinely appears.
    const sims = await listSims(db, tenant.userId)
    const sim = sims.find((c) => c.playerId === playerId && c.simId === simId)
    if (sim === undefined) {
      return Response.json({ ...body, live: { enabled: false, status: 'unknown' } })
    }
    const scope: Scope = [playerId, simId]
    body['autonomy'] = sim.autonomy
    body['chain'] = sim.model === null
      ? []
      : [{ name: sim.provider ?? 'openrouter', healthy: true, last_error: null }]
    body['live'] = {
      // The single fact a player most wants: is this Sim actually acting?
      enabled: sim.status === 'enabled',
      status: sim.status,
      model: sim.model,
      max_llm_calls_per_hour: sim.maxLlmCallsPerHour,
      scope: {
        decisions_this_session: await decisionsThisSession(db, scope),
        llm_calls_last_hour: await llmCallsLastHour(db, scope),
      },
    }
  }

  // Recording health. Dropped > 0 means the sink cannot keep up and the dataset has holes;
  // startError means it never connected and there is no dataset at all.
  const { getRecorder } = await import('../../../../lib/runtime')
  body['recording'] = getRecorder().stats()

  return Response.json(body)
}

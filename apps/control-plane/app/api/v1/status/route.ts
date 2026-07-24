import { sql } from 'drizzle-orm'

import {
  db,
  decisionsThisSession,
  llmCallsLastHour,
  type Scope,
} from '../../../../../../packages/db/index'
import { verifyOwnership } from '../../../../lib/auth'
import { getSim } from '../../../../lib/control'
import { resolveConfig, runIdentityFor } from '../../../../lib/decide'
import { authenticateModRequest } from '../../../../lib/mod-http'
import { wireScopeSchema } from '../../../../lib/wire'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(req: Request): Promise<Response> {
  const tenant = await authenticateModRequest(req)
  if (tenant instanceof Response) return tenant

  const url = new URL(req.url)
  const playerIds = url.searchParams.getAll('player_id')
  const simIds = url.searchParams.getAll('sim_id')
  const playerId = playerIds[0]
  const simId = simIds[0]

  const parsedScope = wireScopeSchema.safeParse({ player_id: playerId, sim_id: simId })
  if (playerIds.length !== 1 || simIds.length !== 1 || !parsedScope.success) {
    return Response.json(
      {
        error: {
          code: 'INVALID_REQUEST',
          message: 'player_id and sim_id must match the canonical player and positive Sim identities',
        },
      },
      { status: 400 },
    )
  }
  const { player_id: canonicalPlayerId, sim_id: canonicalSimId } = parsedScope.data

  const owned = await verifyOwnership(db, tenant, canonicalPlayerId)
  if (!owned.ok) {
    return Response.json(
      { error: { code: 'NOT_YOUR_SIM', message: 'this Sim belongs to another account' } },
      { status: 403 },
    )
  }

  const sim = await getSim(db, tenant.userId, {
    playerId: canonicalPlayerId, simId: canonicalSimId,
  })
  if (sim === null) {
    return Response.json(
      { error: { code: 'SIM_NOT_REGISTERED', message: 'this Sim is not registered' } },
      { status: 404 },
    )
  }
  const scope: Scope = [canonicalPlayerId, canonicalSimId]
  const runConfigDigest = runIdentityFor(sim, resolveConfig(sim)).configDigest
  const chain = sim.model === null
    ? []
    : [await providerStatus(
        scope,
        sim.provider ?? 'openrouter',
        sim.model,
        runConfigDigest,
      )]

  // No `recording` block: there is no queue left to report the depth of. Every row this endpoint
  // reads was written synchronously inside the turn that produced it, so `chain` and `live` ARE
  // the recording health — a number that disagreed with them could no longer exist.
  return Response.json({
    chain,
    live: {
      status: sim.status,
      control_epoch: sim.controlEpoch,
      model: sim.model,
      max_llm_calls_per_hour: sim.maxLlmCallsPerHour,
      scope: {
        decisions_this_session: await decisionsThisSession(db, scope),
        llm_calls_last_hour: await llmCallsLastHour(db, scope),
      },
    },
  })
}

interface AttemptRow {
  provider: string
  requested_model: string
  run_config_digest: string
  outcome: 'pending' | 'ok' | 'error'
  error: string | null
  started_at: Date | string
  completed_at: Date | string | null
}

/**
 * The newest PHYSICAL attempt this Sim made, and whether it is evidence about the configuration
 * the Sim is living under right now.
 *
 * The attempt row carries the provider and the model that was asked for; the run it belongs to
 * carries the configuration digest. If any of the three disagrees with the current settings, the
 * attempt is a fact about a configuration the human has since changed — reporting it would show a
 * green light for a model that has never answered.
 */
async function providerStatus(
  scope: Scope,
  provider: string,
  model: string,
  runConfigDigest: string,
) {
  const rows = await db.execute(sql`
    SELECT call.provider, call.requested_model, run.config_digest AS run_config_digest,
           call.outcome, call.error, call.started_at, call.completed_at
    FROM llm_call AS call
    JOIN run ON run.run_id = call.run_id
    WHERE call.player_id = ${scope[0]} AND call.sim_id = ${scope[1]}
    ORDER BY call.started_at DESC, call.id DESC
    LIMIT 1`) as unknown as AttemptRow[]
  const attempt = rows[0]
  if (attempt === undefined
      || attempt.provider !== provider
      || attempt.requested_model !== model
      || attempt.run_config_digest !== runConfigDigest) {
    return {
      name: provider,
      healthy: false,
      last_error: 'provider has not produced a measured outcome for the current configuration',
      observed_at: null,
    }
  }
  return {
    name: provider,
    healthy: attempt.outcome === 'ok',
    last_error: attempt.outcome === 'ok'
      ? null
      : attempt.outcome === 'pending'
        ? 'provider attempt pending'
        : attempt.error ?? 'provider request failed',
    observed_at: iso(attempt.completed_at ?? attempt.started_at),
  }
}

const iso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString()

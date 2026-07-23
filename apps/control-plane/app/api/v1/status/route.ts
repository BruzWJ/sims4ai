import { sql } from 'drizzle-orm'

import {
  db,
  decisionsThisSession,
  llmCallsLastHour,
  scopeKey,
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

  const { getRecorder } = await import('../../../../lib/runtime')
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
    recording: getRecorder().stats(),
  })
}

interface AttemptRow {
  provider: string
  requested_model: string
  run_config_digest: string
  outcome: 'pending' | 'ok' | 'error'
  error: string | null
  ts: number | string
  completed_at: number | string | null
}

async function providerStatus(
  scope: Scope,
  provider: string,
  model: string,
  runConfigDigest: string,
) {
  const rows = await db.execute(sql`
    SELECT provider, requested_model, run_config_digest, outcome, error, ts, completed_at
    FROM sim.provider_attempt
    WHERE scope = ${scopeKey(scope)}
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
    observed_at: epochIso(attempt.completed_at ?? attempt.ts),
  }
}

const epochIso = (value: number | string): string =>
  new Date(Number(value) * 1000).toISOString()

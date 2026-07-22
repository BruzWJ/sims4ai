/**
 * GET /v1/status — what the `ai.status` cheat prints in-game.
 *
 * Kept even though the control plane shows more, because the game is usually on another screen
 * (or another machine) from the browser, and "is this Sim actually running" is the first thing a
 * player asks. Scoped by ?player_id=&sim_id=.
 *
 * The response has one current contract: provider observations in `chain`, the configured
 * state in `live.status`, scoped counters in `live.scope`, and recorder health in `recording`.
 */
import {
  db,
  decisionsThisSession,
  llmCallsLastHour,
  scopeKey,
  type Scope,
} from '../../../../../../packages/db/index'
import { providerCredential, resolveTenant, verifyOwnership, type Tenant } from '../../../../lib/auth'
import { credentialKeyFor, resolveConfig, runIdentityFor } from '../../../../lib/decide'
import { getSim, type SimConfig } from '../../../../lib/control'
import { providerConfigDigest, type ProviderConfig } from '../../../../lib/llm'
import { sql } from 'drizzle-orm'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(req: Request): Promise<Response> {
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return Response.json(
      { error: { code: 'AUTH_KEY_MISMATCH', message: 'invalid or missing API key' } },
      { status: 401 },
    )
  }

  const url = new URL(req.url)
  const playerIds = url.searchParams.getAll('player_id')
  const simIds = url.searchParams.getAll('sim_id')
  const playerId = playerIds[0]
  const simId = simIds[0]

  if (playerIds.length !== 1 || simIds.length !== 1
      || !isPlayerId(playerId) || !isSimId(simId)) {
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

  // Ownership, not just authentication. Without this any valid key could read another
  // tenant's Sim simply by naming their ids — the body/query says WHICH Sim, the key says
  // WHOSE (lib/auth.ts).
  const owned = await verifyOwnership(db, tenant, playerId)
  if (!owned.ok) {
    return Response.json(
      { error: { code: 'NOT_YOUR_SIM', message: 'this Sim belongs to another account' } },
      { status: 403 },
    )
  }

  // READ ONLY. This is a GET: registering here let a caller create control-plane rows for
  // arbitrary ids just by polling status, filling another tenant's Sim list with junk.
  // Registration belongs to authenticated household sync, the canonical roster observation.
  const sim = await getSim(db, tenant.userId, { playerId, simId })
  if (sim === null) {
    return Response.json(
      { error: { code: 'SIM_NOT_REGISTERED', message: 'this Sim is not registered' } },
      { status: 404 },
    )
  }
  const scope: Scope = [playerId, simId]
  const chain = sim.model === null ? [] : [await providerStatus(tenant, scope, sim)]

  // Recording health. Dropped > 0 means the sink cannot keep up and the dataset has holes;
  // startError means it never connected and there is no dataset at all.
  const { getRecorder } = await import('../../../../lib/runtime')
  return Response.json({
    chain,
    live: {
      status: sim.status,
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

const isPlayerId = (value: string | undefined): value is string =>
  value !== undefined && /^player-[0-9a-f]{32}$/.test(value)

const isSimId = (value: string | undefined): value is string =>
  value !== undefined && /^[1-9]\d*$/.test(value)

interface ProviderObservation {
  outcome: string
  error: string | null
  observed_at: number | string
}

/** Latest persisted provider outcome is evidence; configuration by itself is not health. */
async function providerStatus(tenant: Tenant, scope: Scope, sim: SimConfig) {
  const configured = sim.provider ?? 'openrouter'
  try {
    const config = resolveConfig(sim)
    const credential = await providerCredential(
      db,
      tenant,
      credentialKeyFor(sim.provider, config.credentialKey),
    )
    if (credential === null) {
      return {
        name: configured,
        healthy: false,
        last_error: 'provider credential unavailable',
        observed_at: null,
      }
    }
    const provider: ProviderConfig = {
      provider: configured,
      model: sim.model as string,
      apiKey: credential,
      ...(config.baseUrl === null ? {} : { baseUrl: config.baseUrl }),
    }
    const providerDigest = providerConfigDigest(provider)
    const runDigest = runIdentityFor(sim, config).configDigest
    const rows = await db.execute(sql`
      SELECT outcome, error, coalesce(completed_at, started_at) AS observed_at
      FROM sim.provider_attempt
      WHERE scope = ${scopeKey(scope)}
        AND provider_config_digest = ${providerDigest}
        AND run_config_digest = ${runDigest}
      LIMIT 1`) as unknown as ProviderObservation[]
    const row = rows[0]
    if (row === undefined) {
      return {
        name: configured,
        healthy: false,
        last_error: 'provider has not produced a measured outcome for the current configuration',
        observed_at: null,
      }
    }
    return {
      name: configured,
      healthy: row.outcome === 'ok',
      last_error: row.outcome === 'ok'
        ? null
        : row.outcome === 'pending'
          ? 'provider attempt pending'
          : row.error ?? 'provider request failed',
      observed_at: new Date(Number(row.observed_at) * 1000).toISOString(),
    }
  } catch (error) {
    return {
      name: configured,
      healthy: false,
      last_error: `provider health unavailable: ${brief(error)}`,
      observed_at: null,
    }
  }
}

const brief = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 160)

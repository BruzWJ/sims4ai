/**
 * Authentication and tenancy.
 *
 * Two different callers, two different mechanisms:
 *   - The **control plane UI** authenticates humans with better-auth (sessions, cookies).
 *   - The **in-game mod** authenticates with an API key, verified by Unkey. It runs on the
 *     player's machine and cannot hold a session.
 *
 * ─── THE RULE THAT MATTERS ───────────────────────────────────────────────────
 * Tenancy is derived from the VERIFIED KEY, never from the request body.
 *
 * The mod sends `scope.player_id` in its payload. That is user-controlled input: anybody with a
 * valid key could put another tenant's player_id in the body and read or drive their Sim. So the
 * body's scope identifies WHICH SIM, and the key identifies WHOSE. A `player_id` is claimed by
 * the first tenant to present it and is bound to them from then on.
 *
 * The fallback matters too: with no auth configured (a single-user local install) there is no
 * tenant, `userId` is null, and every Sim is unowned. That must not silently become "every Sim
 * is owned by whoever asks first" once auth IS configured — hence the explicit claim step.
 */
import { and, eq, isNull, or, sql } from 'drizzle-orm'

import type { Db } from '../../../packages/db/index'
import { simConfig } from '../../../packages/db/index'

export interface Tenant {
  /** null in a single-user local install with no auth configured. */
  /** NEVER null. Every Sim, key and credential belongs to an account. */
  userId: string
  keyId?: string
}

/**
 * THE header, and the only one. `X-API-Key` — the conventional name, and what
 * `@better-auth/api-key` uses by default, so the plugin and this reader agree without either
 * being configured.
 *
 * Three names were accepted before: `Authorization: Bearer`, `X-Sims4AI-Token` here, and a
 * separate `apiKeyHeaders: ['x-simai-key', 'x-api-key']` on the plugin — which listed two more
 * that the mod never sent. Every extra accepted name is another thing to check when a key is
 * rejected, and it is always the one nobody thinks to check.
 */
const KEY_HEADER = 'x-api-key'

function apiKey(req: Request): string | null {
  const value = req.headers.get(KEY_HEADER)
  return value === null || value.trim() === '' ? null : value.trim()
}

/**
 * Verify the caller's API key and return the tenant it belongs to.
 *
 * Returns `null` on an invalid key — the caller MUST treat that as 401 and stop. There is no
 * anonymous tenant: local mode was deleted because it was a second, parallel auth model, and it
 * produced exactly the failure it was meant to avoid — a control plane that rendered for anyone
 * while every control returned an error, because the page gate and the API gate disagreed about
 * whether the deployment had users.
 */
export async function resolveTenant(req: Request): Promise<Tenant | null> {
  const key = apiKey(req)
  if (!key) return null
  try {
    const { auth } = await import('./better-auth')
    const res = await auth.api.verifyApiKey({ body: { key } })
    if (!res.valid || !res.key) return null

    // `referenceId` IS `auth.user.id` — the plugin stores the owner on the key row, in this
    // database. Under Unkey this was `identity.externalId` on a third system that had to be set
    // by hand at provisioning; a key minted without it verified fine and resolved to nobody, and
    // one minted with the wrong value resolved to the wrong tenant. Neither errored. There is now
    // no second system to disagree with.
    const userId = res.key.referenceId
    if (!userId) return null
    return { userId, keyId: res.key.id }
  } catch (e) {
    // A verification failure must fail CLOSED. Failing open would turn a transient database error
    // into open access to every tenant's Sims.
    console.error('key verification failed', e)
    return null
  }
}

export type OwnershipResult =
  | { ok: true }
  | { ok: false; reason: 'owned_by_another_tenant' }

/**
 * Bind this (player_id, sim_id) to the tenant, or confirm it already is.
 *
 * First tenant to present a player_id claims it. Any other tenant naming the same player_id is
 * refused — that is the check that makes the body's scope safe to use as an identity key while
 * still deriving *ownership* from the key.
 */
export async function claimOwnership(
  db: Db, tenant: Tenant, playerId: string, simId: string,
): Promise<OwnershipResult> {
  const claimed = await db
    .update(simConfig)
    .set({ userId: tenant.userId })
    .where(and(
      eq(simConfig.playerId, playerId),
      eq(simConfig.simId, simId),
      or(isNull(simConfig.userId), eq(simConfig.userId, tenant.userId)),
    ))
    .returning({ userId: simConfig.userId })

  if (claimed.length > 0) return { ok: true }

  // Either the row does not exist yet (fine — registration will create it owned by us) or it
  // exists and belongs to somebody else.
  const existing = await db
    .select({ userId: simConfig.userId })
    .from(simConfig)
    .where(and(eq(simConfig.playerId, playerId), eq(simConfig.simId, simId)))
    .limit(1)

  if (existing.length === 0) return { ok: true }
  return { ok: false, reason: 'owned_by_another_tenant' }
}

/**
 * The tenant's OpenRouter key (or other provider credential).
 *
 * Per-user, not system-wide: on a hosted deployment a single shared key would mean the operator
 * pays for every tenant's Sims.
 */
export async function providerCredential(
  db: Db, tenant: Tenant, key = 'OPENROUTER_API_KEY',
): Promise<string | null> {
  const rows = await db.execute(sql`
    SELECT value FROM sim.user_setting
    WHERE user_id = ${tenant.userId} AND key = ${key} LIMIT 1`)
  const row = rows[0] as { value: string | null } | undefined
  // NO env fallback for a tenant. Falling back would hand the OPERATOR's credential to any
  // tenant who had not set their own — exactly the shared-key billing this is meant to avoid.
  // The env var is the untenanted local-install path only, handled above.
  return row?.value ?? null
}

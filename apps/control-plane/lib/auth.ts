/**
 * Authentication and tenancy.
 *
 * Two different callers, two different mechanisms:
 *   - The **control plane UI** authenticates humans with better-auth (sessions, cookies).
 *   - The **in-game mod** authenticates with a better-auth API key. It runs on the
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
 * There is no anonymous/local ownership mode: every API key resolves to one account, and only the
 * authenticated household roster may establish the immutable player binding.
 */
import { sql } from 'drizzle-orm'

import type { Db } from '../../../packages/db/index'

export interface Tenant {
  /** NEVER null. Every Sim, key and credential belongs to an account. */
  userId: string
  keyId?: string
}

/**
 * The one current header is `X-API-Key`, which is also the unconfigured default used by
 * `@better-auth/api-key`. No alternate header names are accepted.
 */
const KEY_HEADER = 'x-api-key'

function apiKey(req: Request): string | null {
  const value = req.headers.get(KEY_HEADER)
  return value === null || value.trim() === '' ? null : value.trim()
}

/**
 * Verify the caller's API key and return the tenant it belongs to.
 *
 * Returns `null` on an invalid key — the caller MUST treat that as 401 and stop. Every request has
 * one verified tenant; callers must never substitute a default owner when verification fails.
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
  | { ok: false; reason: 'unclaimed' | 'owned_by_another_tenant' }

/**
 * Confirm an existing player binding without creating one.
 *
 * Only the authenticated household-roster endpoint may establish ownership. If an event, status
 * poll, chat request, or control URL could claim an arbitrary player_id, any valid tenant could
 * reserve a victim's id before that install completed its first roster sync.
 */
export async function verifyOwnership(
  db: Db, tenant: Tenant, playerId: string,
): Promise<OwnershipResult> {
  const rows = await db.execute(sql`
    SELECT user_id FROM sim.player_owner
    WHERE player_id = ${playerId}
    LIMIT 1`)
  const owner = (rows[0] as { user_id: string } | undefined)?.user_id
  if (owner === undefined) return { ok: false, reason: 'unclaimed' }
  return owner === tenant.userId
    ? { ok: true }
    : { ok: false, reason: 'owned_by_another_tenant' }
}

/**
 * Bind this player_id to the tenant, or confirm it already is.
 *
 * First tenant to present a player_id claims it. Any other tenant naming the same player_id is
 * refused — that is the check that makes the body's scope safe to use as an identity key while
 * still deriving *ownership* from the key.
 */
export async function claimOwnership(
  db: Db, tenant: Tenant, playerId: string,
): Promise<OwnershipResult> {
  const rows = await db.execute(sql`
    INSERT INTO sim.player_owner (player_id, user_id)
    VALUES (${playerId}, ${tenant.userId})
    ON CONFLICT (player_id) DO UPDATE SET user_id = sim.player_owner.user_id
      WHERE sim.player_owner.user_id = EXCLUDED.user_id
    RETURNING 1`)
  return rows.length > 0
    ? { ok: true }
    : { ok: false, reason: 'owned_by_another_tenant' }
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
  const value = row?.value?.trim() ?? ''
  return value === '' ? null : value
}

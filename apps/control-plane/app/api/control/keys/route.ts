/**
 * POST /api/control/keys — mint the API key the in-game mod authenticates with.
 * GET  /api/control/keys — list this user's keys (never the plaintext; it does not exist here).
 *
 * The missing half of the setup flow. Sims are scoped to a tenant, and until now there was no way
 * to obtain the credential that proves one.
 *
 * ─── WHY THIS IS SHORT ──────────────────────────────────────────────────────
 * It used to mint through Unkey, and most of it was the join: the key had to carry
 * `identity.externalId = auth.user.id` so that `resolveTenant()` could recover the tenant from a
 * third system. That join could be wrong in two directions and errored in neither — a key with no
 * identity resolved to nobody, a key with the wrong one resolved to the wrong tenant, and in both
 * cases the UI wrote `sim.config` under one id while the mod drove Sims under another.
 *
 * `@better-auth/api-key` stores the owner ON the key row, in this database. `referenceId` is the
 * user id. There is nothing left to keep in step.
 *
 * Human-authenticated (better-auth session), never the mod's own key: a key must not be able to
 * mint further keys for its tenant.
 */
import { headers } from 'next/headers'

import { auth } from '../../../../lib/better-auth'
import { getSessionUser } from '../../../../lib/better-auth'
import { InstallFailed, installKey } from '../../../../lib/install-key'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })



export async function GET(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) {
    return json({ error: { code: 'UNAUTHENTICATED', message: 'sign in first' } }, 401)
  }
  try {
    const { apiKeys } = await auth.api.listApiKeys({ headers: await headers() })
    // `start` is the leading characters, which is all a human needs to tell two keys apart. The
    // plaintext is not here to leak: only a hash was ever stored.
    return json(
      {
        keys: apiKeys.map((k) => ({
          id: k.id,
          name: k.name,
          start: k.start,
          createdAt: k.createdAt,
          enabled: k.enabled,
        })),
      },
      200,
    )
  } catch (e) {
    console.error('[keys] list failed', e)
    return json({ error: { code: 'LIST_FAILED', message: 'could not list keys' } }, 500)
  }
}

/**
 * Revoke a key. The mod holding it starts failing its next request — which is the point: a key
 * that cannot be revoked is a key you can never rotate after leaking it.
 */
export async function DELETE(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) {
    return json({ error: { code: 'UNAUTHENTICATED', message: 'sign in first' } }, 401)
  }

  const keyId = new URL(req.url).searchParams.get('id') ?? ''
  if (keyId === '') {
    return json({ error: { code: 'INVALID_REQUEST', message: 'id is required' } }, 400)
  }

  try {
    // Scoped by the SESSION headers, not by the id alone. Deleting on a bare id would let any
    // signed-in user revoke any other tenant's key by guessing one — the plugin resolves the
    // owner from the session and refuses a key that is not theirs.
    await auth.api.deleteApiKey({ body: { keyId }, headers: await headers() })
    return json({ ok: true, id: keyId }, 200)
  } catch (e) {
    console.error('[keys] delete failed', e)
    return json({ error: { code: 'DELETE_FAILED', message: 'could not delete that key' } }, 500)
  }
}

export async function POST(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) {
    return json({ error: { code: 'UNAUTHENTICATED', message: 'sign in first' } }, 401)
  }

  // Everything below the auth check lives in lib/install-key.ts: minting is trivial, but
  // delivering the key touches the filesystem, and that is where the failures are. Keeping it out
  // of the route is what makes it testable — a Next route module imported into vitest never
  // settles, so logic only reachable through the handler was logic nothing could test.
  try {
    const result = await installKey({
      mint: async (name) => {
        const created = await auth.api.createApiKey({
          body: {
            name,
            prefix: 'sims4ai',
            // The tenant, stored on the key row as `referenceId`. Passed explicitly rather than
            // inferred from the session so ownership is stated where it is decided.
            userId,
          },
        })
        return { key: created.key, id: created.id }
      },
      list: async () => {
        const { apiKeys } = await auth.api.listApiKeys({ headers: await headers() })
        return apiKeys.map((k) => ({ id: k.id, name: k.name ?? '' }))
      },
      revoke: async (keyId) => {
        await auth.api.deleteApiKey({ body: { keyId }, headers: await headers() })
      },
    })
    // The path, not the key. A human needs to check it against the path the mod logs at startup —
    // that comparison is the only defence against writing into the wrong OS account, which fails
    // silently.
    return json(result, 201)
  } catch (e) {
    if (e instanceof InstallFailed) {
      console.error('[keys] install failed', e.cause)
      return json(
        {
          error: {
            code: 'INSTALL_FAILED',
            message: e.message,
            hint: 'is the game on this machine? if it runs elsewhere, the server cannot reach its home directory',
          },
        },
        500,
      )
    }
    console.error('[keys] mint failed', e)
    return json({ error: { code: 'MINT_FAILED', message: 'could not mint a key' } }, 500)
  }
}

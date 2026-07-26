/**
 * POST /api/control/keys — mint the API key the in-game mod authenticates with.
 * GET  /api/control/keys — list this user's keys (never the plaintext; it does not exist here).
 *
 * `@better-auth/api-key` stores the owning user directly on each key row in this database.
 *
 * Human-authenticated by session, never by the mod's own key: a key must not be able to
 * mint further keys for its tenant.
 */
import { headers } from 'next/headers'

import { auth, getSessionUser } from '../../../../lib/better-auth'
import { fail, notSignedIn } from '../../../../lib/control-api'
import { InstallFailed, installKey } from '../../../../lib/install-key'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) return notSignedIn()
  try {
    const { apiKeys } = await auth.api.listApiKeys({ headers: await headers() })
    // `start` is the leading characters, which is all a human needs to tell two keys apart. The
    // plaintext is not here to leak: only a hash was ever stored.
    return Response.json({
      keys: apiKeys.map((k) => ({
        id: k.id,
        name: k.name,
        start: k.start,
        createdAt: k.createdAt,
        enabled: k.enabled,
      })),
    })
  } catch (e) {
    console.error('[keys] list failed', e)
    return fail(500, 'LIST_FAILED', 'Could not list keys.')
  }
}

/**
 * Revoke a key. The mod holding it starts failing its next request — which is the point: a key
 * that cannot be revoked is a key you can never rotate after leaking it.
 */
export async function DELETE(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) return notSignedIn()

  const keyId = new URL(req.url).searchParams.get('id') ?? ''
  if (keyId === '') {
    return fail(400, 'INVALID_REQUEST', 'An id is required.')
  }

  try {
    // Scoped by the SESSION headers, not by the id alone. Deleting on a bare id would let any
    // signed-in user revoke any other tenant's key by guessing one — the plugin resolves the
    // owner from the session and refuses a key that is not theirs.
    await auth.api.deleteApiKey({ body: { keyId }, headers: await headers() })
    return Response.json({ ok: true, id: keyId })
  } catch (e) {
    console.error('[keys] delete failed', e)
    return fail(500, 'DELETE_FAILED', 'Could not delete that key.')
  }
}

export async function POST(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) return notSignedIn()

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
    return Response.json(result, { status: 201 })
  } catch (e) {
    if (e instanceof InstallFailed) {
      console.error('[keys] install failed', e.cause)
      return fail(500, 'INSTALL_FAILED', e.message, {
        hint: 'Is the game on this machine? If it runs elsewhere, the server cannot reach its'
          + ' home directory.',
      })
    }
    console.error('[keys] mint failed', e)
    return fail(500, 'MINT_FAILED', 'Could not mint a key.')
  }
}

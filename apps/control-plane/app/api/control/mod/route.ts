/**
 * DELETE /api/control/mod — take the mod off this machine.
 *
 * The filesystem inverse of the Install button: it removes the `.ts4script` from the Mods folder
 * and the `api_key` file. It does NOT revoke the key, clear the database, or delete the account —
 * a user who uninstalls the mod still owns their Sims and their key, and can reinstall with one
 * press. Key revocation is a separate, deliberate action (DELETE /api/control/keys).
 *
 * Human-authenticated, never the mod's own key: removing the mod is an operator action.
 */
import { getSessionUser } from '../../../../lib/better-auth'
import { uninstall } from '../../../../lib/uninstall-mod'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export async function DELETE(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) {
    return json({ error: { code: 'UNAUTHENTICATED', message: 'sign in first' } }, 401)
  }
  try {
    const result = uninstall()
    return json(result, 200)
  } catch (e) {
    console.error('[mod] uninstall failed', e)
    return json({ error: { code: 'UNINSTALL_FAILED', message: 'could not remove the mod files' } }, 500)
  }
}

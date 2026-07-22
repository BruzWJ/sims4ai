/**
 * GET /api/control/sims — the Sims this human may see.
 *
 * ─── THIS IS THE HUMAN PATH, NOT THE MOD PATH ───────────────────────────────
 * Control routes are driven by a browser, so they authenticate with a better-auth session
 * (`getSessionUser`). `resolveTenant()` is deliberately NOT used here: that is the mod's API-key
 * path, and honouring a key on a control route would let the credential we hand to a game client
 * reconfigure and start Sims. The two paths meet at one id — `auth.user.id` ≡ Unkey
 * `identity.externalId` ≡ `sim.config.user_id` — which is what makes scoping by the session user
 * agree with what the mod is allowed to drive. See the header of lib/better-auth.ts.
 */
import { getSessionUser } from '../../../../lib/better-auth'
import { listSims } from '../../../../lib/control'
import { db } from '../../../../../../packages/db/index'

export async function GET(req: Request) {
  const userId = await getSessionUser(req)
  if (userId === null) return Response.json({ error: 'not signed in' }, { status: 401 })

  // Scoped by the SESSION, never by anything the client sent. There is deliberately no `?userId=`
  // parameter — it would be a request-supplied tenancy claim, the exact thing lib/auth.ts exists
  // to prevent, just wearing a different hat.
  const sims = await listSims(db, userId)
  return Response.json({ sims })
}

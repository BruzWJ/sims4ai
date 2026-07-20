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

/**
 * Who is asking, or `null` for "reject this request".
 *
 * DUPLICATED, not shared: this also lives in app/api/control/sims/[playerId]/[simId]/route.ts and
 * app/(control)/sims/page.tsx. A `route.ts` may only export request handlers — Next rejects any
 * other export — so there is nowhere in this file's module to hang it. The *policy* is not
 * duplicated: it is one call to `getSessionUser()`. Lift this into lib/ when the
 * same agent owns both.
 *
 * The nested null matters and is not an oversight: `{ userId: null }` is a legitimate, fully
 * authorised caller. A single-user local install has no auth configured at all, every
 * `sim.config` row has `user_id = NULL`, and `listSims(db, null)` returns all of them — the same
 * looks like the mod is broken.
 *
 * FAILS CLOSED the moment auth exists. Once a deployment configures either mechanism (Unkey for
 * the mod, better-auth for the browser), no session means 401 — the unscoped branch must never
 * become "anyone may read every tenant's Sims".
 */
async function controlUser(req: Request): Promise<{ userId: string } | null> {
  const userId = await getSessionUser(req)
  return userId === null ? null : { userId }
}

export async function GET(req: Request) {
  const user = await controlUser(req)
  if (user === null) return Response.json({ error: 'not signed in' }, { status: 401 })

  // Scoped by the SESSION, never by anything the client sent. There is deliberately no `?userId=`
  // parameter — it would be a request-supplied tenancy claim, the exact thing lib/auth.ts exists
  // to prevent, just wearing a different hat.
  const sims = await listSims(db, user.userId)
  return Response.json({ sims })
}

/**
 * better-auth's HTTP surface for the control-plane UI: /api/auth/*
 *
 * One catch-all mounts every endpoint better-auth defines (sign-up, sign-in, sign-out,
 * get-session, verify-email, reset-password …). `toNextJsHandler` just adapts better-auth's
 * `(Request) => Promise<Response>` to Next's per-method exports — there is no routing logic of
 * ours to get wrong, which is the point.
 *
 * Only GET and POST are re-exported. better-auth's own routes use only those two, and Next
 * synthesises a 405 with a correct `Allow` header for anything else. Re-exporting PATCH/PUT/
 * DELETE as well would advertise methods that every endpoint below rejects anyway.
 *
 * NOTE — this authenticates HUMANS ONLY. The in-game mod never calls these paths; it presents an
 * API key that `resolveTenant()` (lib/auth.ts) verifies through Unkey. See lib/better-auth.ts for
 * why both paths must resolve to the same user id.
 */
import { toNextJsHandler } from 'better-auth/next-js'

import { auth } from '../../../../lib/better-auth'

// Session lookups read cookies and hit the database, so nothing here may be prerendered or
// cached. Next would otherwise be free to treat the GET as static at build time.
export const dynamic = 'force-dynamic'

export const { GET, POST } = toNextJsHandler(auth.handler)

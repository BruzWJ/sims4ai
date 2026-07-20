/**
 * better-auth — human login for the control-plane UI.
 *
 * ─── TWO CALLERS, ONE SOURCE OF TRUTH ───────────────────────────────────────
 * Two mechanisms, both better-auth:
 *
 *   browser  →  session cookie   →  `getSessionUser(req)`  (this file)
 *   the mod  →  API key header   →  `resolveTenant(req)`   (lib/auth.ts)
 *
 * The mod runs inside The Sims 4 on the player's machine, in a stdlib-only Python 3.7 sandbox
 * (PORTING.md G). It cannot hold a cookie, cannot run an OAuth flow, and is always the client.
 * So it presents a long-lived API key instead, issued by the `@better-auth/api-key` plugin below.
 *
 * ─── THE JOIN THAT MAKES TENANCY COHERENT ───────────────────────────────────
 * Both paths land on the SAME id, because a Sim configured by a human in the UI has to be the
 * same Sim the mod's key is allowed to drive:
 *
 *       auth.user.id  ═══  auth.apikey.reference_id  ═══  sim.config.user_id
 *          (canonical)        (written at mint)             (ownership)
 *
 * All three columns live in one database, and the middle one is written by the same call that
 * creates the key. There is nothing to keep in step by hand.
 *
 * This replaced Unkey, where the middle link was `identity.externalId` on a THIRD system and had
 * to be set correctly at provisioning. Getting it wrong errored nowhere: the UI wrote `sim.config`
 * under the better-auth id, the mod authenticated fine and resolved to some other id, and
 * `claimOwnership()` either refused the Sim as another tenant's or registered a second copy of it.
 * The human's model choice, budget and start button then applied to a Sim that was not running.
 *
 * There is deliberately no FK from `sim.config.user_id` to `auth.user.id`: that column is
 * nullable for single-user local installs where there is no auth at all and every Sim is unowned
 * (see lib/auth.ts).
 */
import { apiKey } from '@better-auth/api-key'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { nextCookies } from 'better-auth/next-js'

// Relative, not the `@/` alias: these resolve identically under next, tsc AND vitest, whereas the
// alias needs bundler/tsconfig-paths support that the test runner has no config for.
import { authSchema } from '../../../packages/db/index'
import { db } from '../../../packages/db/index'

/**
 * REQUIRED, like DATABASE_URL. better-auth falls back to a well-known development default
 * when this is unset, which would mean a deployment coming up with a guessable signing key — and
 * since local mode is gone, an unset secret would leave the whole control plane unreachable with
 * no explanation. Fail at startup, naming the fix.
 */
if (!process.env.BETTER_AUTH_SECRET) {
  throw new Error(
    'BETTER_AUTH_SECRET is not set. Generate one with `openssl rand -base64 32` and put it in ' +
    '.env at the repo root, then create an account at /sign-in.',
  )
}

export const auth = betterAuth({
  appName: 'sims4ai control plane',

  // Same Postgres as everything else. The adapter is handed `authSchema.authTables` explicitly because it
  // otherwise falls back to `db._.fullSchema`, and `db` was built from db/schema.ts, which does
  // not define these four tables.
  database: drizzleAdapter(db, { provider: 'pg', schema: authSchema.authTables }),

  // Signs session tokens. better-auth falls back to a well-known development default when this
  // is unset and THROWS in production — which is the behaviour we want: a hosted deployment must
  // not come up with a guessable signing key.
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL,

  // Email + password only. No social providers: the control plane is operated by the same person
  // who installs the mod, and every extra provider is another set of secrets to hold.
  emailAndPassword: {
    enabled: true,
    // Nothing sends mail in this deployment yet. Requiring verification with no mailer would
    // lock every new account out permanently, so it stays off until `sendVerificationEmail` is
    // wired up.
    requireEmailVerification: false,
  },

  session: {
    expiresIn: 60 * 60 * 24 * 30, // 30 days — this is a game companion, not a bank
    updateAge: 60 * 60 * 24,      // slide the expiry at most once a day
  },

  plugins: [
    /**
     * The mod's credential. Replaced Unkey, and the whole reason is that the key row carries its
     * owner in THIS database: `apikey.referenceId` is `auth.user.id`.
     *
     * Under Unkey the tenant came from `identity.externalId` on a third system, set by hand at
     * provisioning. A key minted without it verified perfectly and resolved to nobody; a key
     * minted with the wrong value resolved to the wrong tenant. Neither errored — the UI wrote
     * `sim.config` under one id while the mod drove Sims under another. That class of bug is not
     * mitigated here, it is deleted: there is no second system to disagree with.
     */
    apiKey({
      // No `apiKeyHeaders`. This plugin's own header extraction is unused — `resolveTenant()`
      // reads the one header the mod sends (`X-API-Key`) and calls `verifyApiKey` with the
      // value. Configuring header names here as well listed two MORE names, neither of which the
      // mod sends, so it looked like the source of truth while being dead configuration.
      // Rate limiting is the SERVER's job here, per Sim, in `sim.config.min_response_interval_s`
      // and `max_llm_calls_per_hour` — both of which are experimental variables recorded in the
      // run identity. A second, invisible limiter at the key layer would silently shape results.
      rateLimit: { enabled: false },
    }),

    // Must be LAST. It copies better-auth's Set-Cookie headers onto Next's cookie store so that
    // sessions created from server actions actually persist; the route handler in
    // app/api/auth/[...all] returns headers directly and does not need it, but anything calling
    // `auth.api.*` from a server action does.
    nextCookies(),
  ],
})

/**
 * The signed-in user's id, or null.
 *
 * Returns the id rather than the whole session on purpose: the id is the only part that is a
 * *tenancy* fact, and it is the same value `resolveTenant()` produces from an API key, so
 * control-plane route handlers can treat the two paths uniformly.
 *
 * Takes a `Request` rather than reading `next/headers` so it works in route handlers and stays
 * callable from a test without a Next request scope.
 *
 * FAILS CLOSED. A thrown lookup — database down, malformed cookie — returns null, i.e. "not
 * signed in", which the caller turns into a 401. The alternative is letting an infrastructure
 * blip surface as an unauthenticated user being treated as *some* user; mirrors the same
 * decision in `resolveTenant()`.
 */
export async function getSessionUser(req: Request): Promise<string | null> {
  try {
    const session = await auth.api.getSession({ headers: req.headers })
    return session?.user.id ?? null
  } catch (e) {
    console.error('session lookup failed', e)
    return null
  }
}

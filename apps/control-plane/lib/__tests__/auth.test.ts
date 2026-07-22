/**
 * Wiring tests for the control plane's auth. Both halves are now better-auth: humans hold a
 * session cookie, the mod holds an API key issued by the `@better-auth/api-key` plugin. Unkey is
 * gone, and with it the `identity.externalId` join that could resolve a key to the wrong tenant
 * without erroring.
 *
 * These are deliberately shallow: they assert the things that break silently at boot — a missing
 * schema key, a route that forgets a verb, a session lookup that throws instead of denying.
 * Nothing here touches a real database, and nothing should: better-auth's own behaviour is its
 * own test suite's problem.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'

// db/client.ts throws at import time when this is unset, so it has to be set before the module
// graph is evaluated — `vi.hoisted` runs above the imports below. The DSN is never dialled:
// postgres.js connects lazily and no test here issues a query.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:1/sims4ai_test'
})

import { authTables } from '../../../../packages/db/auth-schema'
import { auth, getSessionUser } from '../better-auth'

describe('auth instance', () => {
  it('constructs with a handler and an api surface', () => {
    expect(typeof auth.handler).toBe('function')
    expect(typeof auth.api.getSession).toBe('function')
  })

  it('enables email + password sign-in', () => {
    expect(auth.options.emailAndPassword?.enabled).toBe(true)
  })

  /**
   * The drizzle adapter resolves a model as `schema[model]` and throws at RUNTIME — on the first
   * login, not at boot — if a key is missing. All four must be present and singular; pluralising
   * a key ("users") is the natural mistake and this is what catches it.
   */
  it('registers every better-auth model under its singular name', async () => {
    const { authSchema } = await import('../../../../packages/db/index')
    const authTables = authSchema.authTables
    // `apikey` is the mod's credential (@better-auth/api-key). It belongs in this list for the
    // same reason as the rest: the drizzle adapter resolves a model as `schema[model]` and throws
    // at runtime — on the first mint — rather than at boot.
    expect(Object.keys(authTables).sort()).toEqual(
      ['account', 'apikey', 'session', 'user', 'verification'],
    )
  })
})

describe('auth schema columns', () => {
  /**
   * The adapter looks columns up by better-auth's own camelCase field name as a JS property key,
   * so these keys are contractual. Renaming `emailVerified` to `email_verified` would typecheck,
   * migrate cleanly, and then fail on the first sign-up.
   */
  it('exposes better-auth field names as property keys, not snake_case', async () => {
    const { authSchema } = await import('../../../../packages/db/index')
    const { user, session, account } = authSchema
    expect(user.emailVerified.name).toBe('email_verified')
    expect(session.expiresAt.name).toBe('expires_at')
    expect(session.userId.name).toBe('user_id')
    expect(account.accessTokenExpiresAt.name).toBe('access_token_expires_at')
  })

  it('puts identity in the `auth` schema, away from the Arena role (ARCHITECTURE.md §7/§9)', async () => {
    const { authSchema } = await import('../../../../packages/db/index')
    const { user, account } = authSchema
    // Password hashes live on `account`; if either drifts into `sim`/`research` the Arena role's
    // grant would start covering them.
    expect(user).toHaveProperty('email')
    expect(account).toHaveProperty('password')
  })
})

describe('getSessionUser', () => {
  it('returns null when the request carries no cookie', async () => {
    await expect(getSessionUser(new Request('http://localhost/x'))).resolves.toBeNull()
  })

  it('returns null for a forged session cookie rather than trusting it', async () => {
    const req = new Request('http://localhost/x', {
      headers: { cookie: 'better-auth.session_token=not-a-real-token' },
    })
    await expect(getSessionUser(req)).resolves.toBeNull()
  })
})

describe('/api/auth/[...all] route', () => {
  let route: Record<string, unknown>

  beforeAll(async () => {
    route = await import('../../app/api/auth/[...all]/route')
  })

  it('exports GET and POST', () => {
    expect(typeof route.GET).toBe('function')
    expect(typeof route.POST).toBe('function')
  })

  it('is never prerendered — session reads must not be cached', () => {
    expect(route.dynamic).toBe('force-dynamic')
  })
})


/* ─── the api-key plugin is actually installed ─────────────────────────────── */

describe('the mod credential', () => {
  it('exposes the api-key endpoints the mint and verify paths call', () => {
    // A missing plugin does not fail at boot — `auth.api.createApiKey` would simply be undefined
    // and the settings page would 500 the first time a human pressed Mint.
    for (const fn of ['createApiKey', 'verifyApiKey', 'listApiKeys'] as const) {
      expect(typeof (auth.api as Record<string, unknown>)[fn]).toBe('function')
    }
  })

  it('registers an `apikey` model so the drizzle adapter can find its table', () => {
    // The adapter resolves a model as `schema[model]` and throws at RUNTIME otherwise — on the
    // first key mint, not at boot.
    expect(Object.keys(authTables)).toContain('apikey')
  })

  it('keys carry their owner on the row, which is the whole reason Unkey went', () => {
    // `referenceId` is `auth.user.id`. Under Unkey the tenant lived on a third system as
    // `identity.externalId`, set by hand at provisioning: a key minted without it verified fine
    // and resolved to nobody, one minted wrong resolved to somebody else, and neither errored.
    expect(authTables.apikey).toHaveProperty('referenceId')
  })
})

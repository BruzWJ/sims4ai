/**
 * better-auth's tables, as Drizzle definitions.
 *
 * These models (`user`/`session`/`account`/`verification`, plus `apikey` from
 * `@better-auth/api-key`) are better-auth's, not ours. The
 * column set is dictated by `getAuthTables()` in @better-auth/core — the names below were read
 * out of `node_modules/@better-auth/core/src/db/get-tables.ts`, not guessed. Adding, renaming or
 * dropping one silently breaks the adapter at runtime rather than at compile time, because the
 * adapter resolves columns by *JS property key* at call time (see the note on casing below).
 *
 * ─── WHY A SEPARATE `auth` SCHEMA ────────────────────────────────────────────
 * `sim.*` is operational and holds provider credentials; `research.*` is the public experimental
 * record, read by the Arena UI through a role granted `research` only (ARCHITECTURE.md §7/§9). Identity
 * belongs to neither: it is the control plane's own bookkeeping, it is the one place a password
 * hash lives, and it must never be reachable from the Arena role. A third schema makes that
 * boundary a `GRANT` rather than a habit.
 *
 * ─── CASING: PROPERTY KEYS ARE camelCase, COLUMNS ARE snake_case ─────────────
 * The drizzle adapter looks a column up as `table[fieldName]`, where `fieldName` is better-auth's
 * own camelCase name (`emailVerified`, `ipAddress`, `accessTokenExpiresAt`). So the **property
 * keys below are not free** — they must match better-auth exactly. The quoted string inside each
 * column IS free, and is snake_case to match the rest of this database. Renaming a property key
 * to snake_case would typecheck, migrate cleanly, and then fail at the first login.
 *
 * ─── MIGRATIONS ─────────────────────────────────────────────────────────────
 * This file IS managed: `drizzle.config.ts` lists it in `schema` and includes `'auth'` in
 * `schemaFilter`. Both are required and either alone is a silent no-op — drizzle-kit only manages
 * the schemas it is filtered to, so a file listed but not filtered emits nothing, `generate`
 * reports success, and the missing relation does not surface until the first sign-up.
 *
 * `bun run db:generate` then `bun run db:migrate`, both from the repo root. Never hand-write a
 * migration. `authSchema` is imported from `schema.ts` rather than re-declared so there is one
 * pgSchema instance and exactly one `CREATE SCHEMA "auth"`.
 *
 * better-auth also ships `bunx @better-auth/cli generate`, which would emit its own version of
 * this file. Do not run it: it writes flat `pgTable(...)` definitions in the `public` schema and
 * would undo both the `auth` schema and the snake_case columns.
 */
import { boolean, index, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'

import { authSchema } from './schema'

/** timestamptz everywhere: better-auth hands the adapter JS `Date`s and compares them absolutely. */
const ts = (name: string) => timestamp(name, { withTimezone: true })

/**
 * THE CANONICAL TENANT IDENTITY.
 *
 * `user.id` is the id every other part of the system means when it says "who owns this Sim":
 *
 *     auth.user.id  ──►  sim.config.user_id       (which human configured this Sim)
 *                   ──►  sim.user_setting.user_id  (whose OpenRouter key pays for it)
 *                   ──►  auth.apikey.reference_id  (what the mod's API key resolves to)
 *
 * All three are columns in this database, and the last is written by the same call that mints the
 * key. That link used to be `identity.externalId` on Unkey — a third system, set by hand at
 * provisioning — and getting it wrong errored nowhere: both sides kept working in isolation while
 * disagreeing about which tenant owned the Sim, so the human's settings never reached the running
 * one.
 *
 * `id` is text, not uuid: better-auth generates it. Fact-table ids are UUIDv7 (ARCHITECTURE.md §7);
 * this is a dimension key and never joins on id order, so its format is better-auth's business.
 */
export const user = authSchema.table('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
}, (t) => ({
  emailIdx: uniqueIndex('auth_user_email_idx').on(t.email),
}))

/**
 * Browser sessions for the control-plane UI. The mod has no row here — it authenticates with an
 * API key on every request and holds no session at all.
 */
export const session = authSchema.table('session', {
  id: text('id').primaryKey(),
  expiresAt: ts('expires_at').notNull(),
  token: text('token').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
}, (t) => ({
  // better-auth looks a session up by token on every authenticated request; unique also stops a
  // duplicate token from ever existing.
  tokenIdx: uniqueIndex('auth_session_token_idx').on(t.token),
  userIdx: index('auth_session_user_idx').on(t.userId),
}))

/**
 * Credentials. For email+password there is one row per user with `providerId: 'credential'` and
 * the scrypt hash in `password`; social logins would add a row per provider.
 *
 * The token columns are marked `returned: false` by better-auth, meaning they are stripped from
 * API responses. That is better-auth's guarantee, not Postgres's — this table is in `auth`, which
 * the Arena role is not granted, so a query that would leak them cannot be issued in the first
 * place.
 */
export const account = authSchema.table('account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: ts('access_token_expires_at'),
  refreshTokenExpiresAt: ts('refresh_token_expires_at'),
  scope: text('scope'),
  password: text('password'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
}, (t) => ({
  userIdx: index('auth_account_user_idx').on(t.userId),
}))

/**
 * Short-lived tokens: email verification, password reset. Rows are looked up by `identifier` and
 * are garbage after `expiresAt`.
 *
 * `identifier` is deliberately NOT unique — better-auth issues several concurrently valid tokens
 * for the same identifier (a user who clicks "resend" twice), and a unique constraint here would
 * turn that into a 500.
 */
export const verification = authSchema.table('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: ts('expires_at').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
}, (t) => ({
  identifierIdx: index('auth_verification_identifier_idx').on(t.identifier),
}))

/**
 * The mod's API keys — `@better-auth/api-key`.
 *
 * This replaced Unkey, and the reason is `referenceId`. Under Unkey the tenant came from
 * `identity.externalId`, a field on a THIRD system that had to be set, by hand, to this database's
 * `auth.user.id`. Get it wrong and nothing errors: the key verifies, the mod resolves to some
 * other tenant, and the human's model choice and budget apply to a Sim that is not the one
 * running. Here the key row simply CARRIES the owner, in the same database and the same
 * transaction as the user it belongs to, so the two cannot disagree.
 *
 * Columns mirror the plugin's own schema exactly (`packages/api-key/src/schema.ts` upstream); the
 * adapter reads and writes these by name, so a missing or renamed one fails at runtime rather
 * than at build. `key` stores a HASH — the plaintext is returned once at creation and never
 * again, which is why the settings page shows it once and stores nothing.
 */
export const apikey = authSchema.table('apikey', {
  id: text('id').primaryKey(),
  configId: text('config_id').notNull().default('default'),
  name: text('name'),
  /** The leading characters, safe to display in a list so a human can tell two keys apart. */
  start: text('start'),
  prefix: text('prefix'),
  key: text('key').notNull(),
  /**
   * THE TENANT. `auth.user.id` under the default `references: 'user'` config.
   *
   * Named `referenceId` rather than `userId` because the plugin also supports organization-owned
   * keys. For this deployment it is always a user id, and `resolveTenant()` returns it directly.
   */
  referenceId: text('reference_id').notNull(),
  refillInterval: text('refill_interval'),
  refillAmount: text('refill_amount'),
  lastRefillAt: ts('last_refill_at'),
  enabled: boolean('enabled').notNull().default(true),
  rateLimitEnabled: boolean('rate_limit_enabled').notNull().default(true),
  rateLimitTimeWindow: text('rate_limit_time_window'),
  rateLimitMax: text('rate_limit_max'),
  requestCount: text('request_count').notNull().default('0'),
  remaining: text('remaining'),
  lastRequest: ts('last_request'),
  expiresAt: ts('expires_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  permissions: text('permissions'),
  metadata: text('metadata'),
}, (t) => ({
  // Verification looks a key up by its hash on EVERY mod request — the hottest read in the system.
  keyIdx: index('auth_apikey_key_idx').on(t.key),
  referenceIdx: index('auth_apikey_reference_idx').on(t.referenceId),
}))

/**
 * The map the drizzle adapter is handed.
 *
 * It MUST be keyed by better-auth's singular model names. The adapter resolves a model as
 * `schema[model]` and throws `The model "user" was not found in the schema object` otherwise.
 * Passing it explicitly is also required here for a subtler reason: the adapter falls back to
 * `db._.fullSchema` when given no schema, and our `db` was constructed with `db/schema.ts` only —
 * which does not contain these tables.
 */
export const authTables = { user, session, account, verification, apikey }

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
 * ─── WHY THE `auth_` PREFIX ─────────────────────────────────────────────────
 * Every table in this database is in `public`, so better-auth's `session` would sit beside ours.
 * The prefix is a physical rename only: the exported symbols are `authUser`/`authSession`/…, the
 * SQL relations are `auth_user`/`auth_session`/…, and the model keys the adapter resolves by are
 * untouched (see `authTables` at the bottom).
 *
 * ─── CASING: PROPERTY KEYS ARE camelCase, COLUMNS ARE snake_case ─────────────
 * The drizzle adapter looks a column up as `table[fieldName]`, where `fieldName` is better-auth's
 * own camelCase name (`emailVerified`, `ipAddress`, `accessTokenExpiresAt`). So the **property
 * keys below are not free** — they must match better-auth exactly. The quoted string inside each
 * column IS free, and is snake_case to match the rest of this database. Renaming a property key
 * to snake_case would typecheck, migrate cleanly, and then fail at the first login.
 *
 * ─── MIGRATIONS ─────────────────────────────────────────────────────────────
 * This file IS managed: `drizzle.config.ts` lists it in `schema`. That list is now the whole
 * story — there is no `schemaFilter`, because there is nothing to filter to.
 *
 * `bun run db:generate` then `bun run db:migrate`, both from the repo root. Never hand-write a
 * migration.
 *
 * better-auth also ships `bunx @better-auth/cli generate`, which would emit its own version of
 * this file. Do not run it: it writes unprefixed `pgTable(...)` definitions with camelCase
 * columns, which would undo both the `auth_` prefix and the snake_case column names.
 */
import { boolean, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'

/** timestamptz everywhere: better-auth hands the adapter JS `Date`s and compares them absolutely. */
const ts = (name: string) => timestamp(name, { withTimezone: true })

/**
 * THE CANONICAL TENANT IDENTITY, and the root of the whole foreign-key graph.
 *
 * `auth_user.id` is the id every other part of the system means when it says "who owns this Sim":
 *
 *     auth_user.id  ──►  player.user_id            (which human owns this game install)
 *                   ──►  sim.user_id               (which human configured this Sim)
 *                   ──►  user_setting.user_id      (whose OpenRouter key pays for it)
 *                   ──►  auth_api_key.reference_id (what the mod's API key resolves to)
 *
 * All four are declared foreign keys, and the last is written by the same call that mints the key,
 * so tenant ownership has one database authority.
 *
 * `id` is text, not uuid: better-auth generates it, and nothing joins on its order.
 */
export const authUser = pgTable('auth_user', {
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
export const authSession = pgTable('auth_session', {
  id: text('id').primaryKey(),
  expiresAt: ts('expires_at').notNull(),
  token: text('token').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id').notNull().references(() => authUser.id, { onDelete: 'cascade' }),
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
 * API responses. That is better-auth's guarantee, and it is the only one: nothing in this database
 * is protected by a `GRANT`. What keeps a hash out of the life view is that no query it issues
 * projects this table at all — and the row list enforces that with a strict column allowlist
 * (lib/life.ts), which is a stronger guarantee than the Arena's was.
 */
export const authAccount = pgTable('auth_account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id').notNull().references(() => authUser.id, { onDelete: 'cascade' }),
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
 * THE ONE TABLE WITH NO OUTGOING FOREIGN KEY. better-auth writes a row keyed by an email BEFORE
 * any user row exists, so a `user_id` reference here would break sign-up. Disclosed, not hidden.
 *
 * `identifier` is deliberately NOT unique — better-auth issues several concurrently valid tokens
 * for the same identifier (a user who clicks "resend" twice), and a unique constraint here would
 * turn that into a 500.
 */
export const authVerification = pgTable('auth_verification', {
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
 * Columns mirror the plugin's own schema exactly (`packages/api-key/src/schema.ts` upstream); the
 * adapter reads and writes these by name, so a missing or renamed one fails at runtime rather
 * than at build. `key` stores a HASH — the plaintext is returned once at creation and never
 * again, which is why the settings page shows it once and stores nothing.
 */
export const authApiKey = pgTable('auth_api_key', {
  id: text('id').primaryKey(),
  configId: text('config_id').notNull().default('default'),
  name: text('name'),
  /** The leading characters, safe to display in a list so a human can tell two keys apart. */
  start: text('start'),
  prefix: text('prefix'),
  key: text('key').notNull(),
  /**
   * THE TENANT: `auth_user.id` under the default `references: 'user'` config.
   *
   * Named `referenceId` rather than `userId` because the plugin also supports organization-owned
   * keys — the property key is the plugin's, not ours. For this deployment it is always a user id,
   * which is exactly what lets it be a real foreign key.
   */
  referenceId: text('reference_id').notNull()
    .references(() => authUser.id, { onDelete: 'cascade' }),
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
  keyIdx: index('auth_api_key_key_idx').on(t.key),
  referenceIdx: index('auth_api_key_reference_idx').on(t.referenceId),
}))

/**
 * The map the drizzle adapter is handed.
 *
 * It MUST be keyed by better-auth's singular model names — the adapter resolves a model as
 * `schema[model]` and throws `The model "user" was not found in the schema object` otherwise. The
 * relations were renamed underneath; these keys were not, and must never be. Passing the map
 * explicitly is also required for a subtler reason: the adapter falls back to `db._.fullSchema`
 * when given no schema, and our `db` was constructed with no schema at all.
 */
export const authTables = {
  user: authUser,
  session: authSession,
  account: authAccount,
  verification: authVerification,
  apikey: authApiKey,
}

/**
 * The database package — the one place the schema is defined.
 *
 * Everything that touches Postgres imports from here: the server, the control-plane UI, and
 * later the read-only Arena UI. One schema, one migration history, no copies to drift.
 *
 * NOTE the namespaced auth export. `research.session` (one control-plane process) and `auth.session`
 * (a signed-in human) are BOTH called `session`, and a flat `export *` made the name ambiguous —
 * TypeScript picked one and a test quietly queried the wrong table. Different schemas, different
 * meanings, so they get different names here.
 */
export * from './schema'
export * from './ledger'
export { db, type Db } from './client'

export * as authSchema from './auth-schema'

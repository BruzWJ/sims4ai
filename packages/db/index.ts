/**
 * The database package — the one place the schema is defined.
 *
 * Everything that touches Postgres imports from here: the server and the control-plane UI. One
 * schema, one migration history, no copies to drift.
 *
 * The auth tables are exported flat like everything else. They could not be, once: `auth.session`
 * and `research.session` were both `session`, so a flat `export *` made the name ambiguous and a
 * test quietly queried the wrong table. `research.session` is gone and the rest are `auth_*`, so
 * there is no longer a collision to hide from.
 */
export * from './schema'
export * from './auth-schema'
export * from './encoding'
export * from './run'
export * from './ledger'
export { db, type Db } from './client'

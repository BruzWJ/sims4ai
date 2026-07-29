/**
 * The database package — the one place the schema is defined.
 *
 * Everything that touches Postgres imports from here: the server and the control-plane UI. One
 * schema, one migration history, no copies to drift.
 *
 * The auth tables are exported flat like everything else; their `auth_` SQL prefix is what keeps
 * every relation name unambiguous in one flat namespace.
 */
export * from './clock'
export * from './life-stage'
export * from './schema'
export * from './auth-schema'
export * from './encoding'
export * from './run'
export * from './ledger'
export { db, type Db } from './client'

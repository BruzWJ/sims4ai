/**
 * Postgres connection — the ONE database.
 *
 * One `public` schema, twenty tables, one write mode: every table is written in the same transaction
 * as the operational statements of the same request. There is no second store and no fallback.
 */
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'


const connectionString = process.env.DATABASE_URL
if (!connectionString) {
  throw new Error(
    'DATABASE_URL is not set. Copy .env.example to .env, then run `bun run db:up` to start ' +
    'PostgreSQL and `bun run db:migrate` to create the schema.',
  )
}

// `max: 1` in dev so Next.js hot-reload does not leak a pool per compile.
const client = postgres(connectionString, { max: process.env.NODE_ENV === 'production' ? 10 : 1 })

// No schema passed on purpose. Every query in this project is hand-written SQL — the
// correctness primitives REQUIRE exact statement shapes (see ledger.ts), and nothing uses
// drizzle's relational query API. Passing a schema only produced a generic that made
// test-constructed connections structurally incompatible for no benefit.
export const db = drizzle(client)
export type Db = typeof db

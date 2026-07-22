/** Provision the group role used by read-only Arena consumers.
 *
 * Drizzle owns tables, columns and indexes; PostgreSQL roles and grants are cluster-level objects
 * and cannot be expressed in its schema DSL. This is deliberately a separate, explicit command:
 * managed migration users commonly cannot create roles, while an Arena administrator can run this
 * once with a sufficiently privileged connection after ordinary migrations have succeeded.
 */
import postgres from 'postgres'

import { loadRootEnv } from '../../load-env.mjs'

loadRootEnv()

const useTestDatabase = process.argv.includes('--test')
const url = useTestDatabase ? process.env.SIMS4AI_TEST_DATABASE_URL : process.env.DATABASE_URL
if (url === undefined || url.trim() === '') {
  throw new Error(`${useTestDatabase ? 'SIMS4AI_TEST_DATABASE_URL' : 'DATABASE_URL'} is required to provision the Arena role`)
}

const db = postgres(url, { max: 1 })

try {
  const ownerRows = await db<{ schema_owner: string }[]>`
    SELECT pg_get_userbyid(nspowner) AS schema_owner
    FROM pg_namespace WHERE nspname = 'research'`
  const schemaOwner = ownerRows[0]?.schema_owner
  if (schemaOwner === undefined) {
    throw new Error('research schema is missing; run database migrations before Arena provisioning')
  }

  await db.unsafe(`
    DO $provision$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sims4ai_arena') THEN
        CREATE ROLE sims4ai_arena NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
      END IF;
    END
    $provision$;

    ALTER ROLE sims4ai_arena NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;

    REVOKE ALL ON SCHEMA sim FROM PUBLIC, sims4ai_arena;
    REVOKE ALL ON SCHEMA auth FROM PUBLIC, sims4ai_arena;
    REVOKE ALL ON ALL TABLES IN SCHEMA sim FROM PUBLIC, sims4ai_arena;
    REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM PUBLIC, sims4ai_arena;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA sim FROM PUBLIC, sims4ai_arena;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA auth FROM PUBLIC, sims4ai_arena;

    REVOKE ALL ON SCHEMA research FROM PUBLIC, sims4ai_arena;
    REVOKE ALL ON ALL TABLES IN SCHEMA research FROM PUBLIC, sims4ai_arena;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA research FROM PUBLIC, sims4ai_arena;
    GRANT USAGE ON SCHEMA research TO sims4ai_arena;
    GRANT SELECT ON ALL TABLES IN SCHEMA research TO sims4ai_arena;
  `)
  await db`GRANT sims4ai_arena TO ${db(schemaOwner)}`
  await db`ALTER DEFAULT PRIVILEGES FOR ROLE ${db(schemaOwner)} IN SCHEMA research
    GRANT SELECT ON TABLES TO sims4ai_arena`
  await db`ALTER DEFAULT PRIVILEGES FOR ROLE ${db(schemaOwner)} IN SCHEMA sim
    REVOKE ALL ON TABLES FROM PUBLIC, sims4ai_arena`
  await db`ALTER DEFAULT PRIVILEGES FOR ROLE ${db(schemaOwner)} IN SCHEMA auth
    REVOKE ALL ON TABLES FROM PUBLIC, sims4ai_arena`
} finally {
  await db.end()
}

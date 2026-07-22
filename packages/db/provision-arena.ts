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
  await db.unsafe(`
    DO $provision$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sims4ai_arena') THEN
        CREATE ROLE sims4ai_arena NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
      END IF;
    END
    $provision$;

    ALTER ROLE sims4ai_arena NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;

    -- The application deliberately drops into this role for Arena reads. Membership permits
    -- SET LOCAL ROLE; it does not widen sims4ai_arena itself, whose grants remain research-only.
    GRANT sims4ai_arena TO CURRENT_USER;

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

    ALTER DEFAULT PRIVILEGES IN SCHEMA research
      GRANT SELECT ON TABLES TO sims4ai_arena;
    ALTER DEFAULT PRIVILEGES IN SCHEMA sim
      REVOKE ALL ON TABLES FROM PUBLIC, sims4ai_arena;
    ALTER DEFAULT PRIVILEGES IN SCHEMA auth
      REVOKE ALL ON TABLES FROM PUBLIC, sims4ai_arena;
  `)
} finally {
  await db.end()
}

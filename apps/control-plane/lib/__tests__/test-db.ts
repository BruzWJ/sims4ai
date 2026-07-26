/**
 * THE database the tests are allowed to write to, and the fixtures every Postgres suite builds on.
 *
 * ─── WHY THE URL IS NOT RESOLVED HERE ───────────────────────────────────────
 * Every Postgres suite used to resolve its connection as:
 *
 *     process.env.SIMS4AI_TEST_DATABASE_URL ?? process.env.DATABASE_URL
 *
 * so on any machine that had only `DATABASE_URL` set — which is every developer machine, because
 * the app needs it — the tests wrote into the REAL database. They mostly cleaned up after
 * themselves, but "mostly" is the problem: a suite left its Sims behind and they showed up in the
 * control plane as Sims the user had never created. Debugging your own product against data your
 * test suite invented is a genuinely bad hour.
 *
 * The fallback was added for a real reason — gating only on `SIMS4AI_TEST_DATABASE_URL` made the
 * whole Postgres suite skip in silence while reporting "tests pass". Both failure modes are
 * avoidable: require the variable, and FAIL rather than skip when it is missing. A red suite that
 * names the fix is fine. A green suite that ran nothing, or one that scribbles on the user's data,
 * is not.
 *
 * ─── WHY THE FIXTURES LIVE HERE ─────────────────────────────────────────────
 * The schema is one flat `public` with real foreign keys, and every one of them reaches
 * `auth_user`. A Sim can no longer be conjured by a bare INSERT: `sim_owner_fk` demands a matching
 * `player` row, which demands the tenant. So "make me a Sim to test against" is now a graph, and a
 * graph belongs in one place rather than copied into eight suites that would each drift.
 *
 * Teardown is the same story from the other end. `sim` CASCADEs to `run`, but `game_event`,
 * `decision` and `llm_call` reference `run` with RESTRICT — deliberately, because evidence must
 * not vanish because a row above it was deleted. A bare `DELETE FROM sim` therefore RAISES, and
 * the only correct teardown is the foreign-key order spelled out in `resetPlayers` below.
 */
import { sql } from 'drizzle-orm'

import type { Db } from '../../../../packages/db/index'

export function testDbUrl(): string {
  // `vitest.config.ts` has already replaced DATABASE_URL with the throwaway database for this
  // whole process, and refuses to start otherwise — so by the time any test runs, this IS the
  // test database. Reading the same variable the app reads is the point: a test that opens its
  // own connection and a test that imports the app's singleton must reach the same place, or the
  // second kind writes somewhere the first never checks.
  const url = process.env.DATABASE_URL
  if (url === undefined || url.trim() === '') {
    throw new Error('DATABASE_URL unset inside the test process — vitest.config.ts should have set it')
  }
  return url
}

/** Anything that can run a statement: the pool, or a transaction the caller already owns. */
type Executor = Pick<Db, 'execute'>

/**
 * The tenant every foreign key in the database ultimately reaches.
 *
 * `auth_user` is better-auth's table and the root of the graph; `player.user_id`, `sim.user_id`
 * and `user_setting.user_id` all reference it, so nothing below exists without it.
 */
export async function seedUser(db: Executor, userId: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO auth_user (id, name, email)
    VALUES (${userId}, ${userId}, ${`${userId}@tests.invalid`})
    ON CONFLICT (id) DO NOTHING`)
}

/** Bind one game install to a tenant, creating the tenant if this is the first mention of it. */
export async function seedPlayer(db: Executor, userId: string, playerId: string): Promise<void> {
  await seedUser(db, userId)
  await db.execute(sql`
    INSERT INTO player (player_id, user_id) VALUES (${playerId}, ${userId})
    ON CONFLICT (player_id) DO NOTHING`)
}

export interface SeedSimOptions {
  status?: 'unconfigured' | 'paused' | 'enabled'
  controlEpoch?: number
  simName?: string | null
  householdId?: string
  householdName?: string
  provider?: string | null
  model?: string | null
  maxLlmCallsPerHour?: number | null
  minResponseIntervalSimMin?: number | null
  budgetUsd?: string | null
}

/**
 * One driven Sim and everything above it, ready for the request path.
 *
 * Defaults to `enabled` with a model because that is the only state the ledger primitives accept —
 * `currentExecution` fences on `status = 'enabled'`, so a Sim seeded any other way makes every
 * mutation return `revoked` for a reason that has nothing to do with the test.
 */
export async function seedSim(
  db: Executor,
  userId: string,
  scope: readonly [playerId: string, simId: string],
  options: SeedSimOptions = {},
): Promise<void> {
  await seedPlayer(db, userId, scope[0])
  const status = options.status ?? 'enabled'
  // `sim_enabled_model_check` refuses an enabled Sim with no model, so the default follows status.
  const model = options.model ?? (status === 'enabled' ? 'model-a' : null)
  await db.execute(sql`
    INSERT INTO sim (player_id, sim_id, user_id, sim_name, household_id, household_name,
                     status, control_epoch, provider, model,
                     max_llm_calls_per_hour, min_response_interval_sim_min, budget_usd)
    VALUES (${scope[0]}, ${scope[1]}, ${userId}, ${options.simName ?? null},
            ${options.householdId ?? 'household-1'}, ${options.householdName ?? 'Test Household'},
            ${status}, ${options.controlEpoch ?? 0},
            ${options.provider ?? 'openrouter'}, ${model},
            ${options.maxLlmCallsPerHour ?? null}, ${options.minResponseIntervalSimMin ?? null},
            ${options.budgetUsd ?? null}::numeric)
    ON CONFLICT (player_id, sim_id) DO UPDATE SET
      status = EXCLUDED.status, control_epoch = EXCLUDED.control_epoch,
      provider = EXCLUDED.provider, model = EXCLUDED.model`)
}

/**
 * Delete every row a set of players owns, in foreign-key order. `pattern` is a SQL `LIKE`, so an
 * exact id and a `prefix%` are the same call.
 *
 * The order is not a preference. Reading the constraints downward:
 *
 *   - `sim.memory_cursor_id` points AT a decision. It is `ON DELETE SET NULL`, so Postgres would
 *     cope — but only by writing `sim` from inside the delete, which is exactly the row the last
 *     statement here is about to lock. Nulling it up front keeps the teardown one direction.
 *   - `game_event`, `decision` and `llm_call` reference `run` with RESTRICT, and `run` CASCADEs
 *     from `sim`. So `DELETE FROM sim` raises unless all three are gone first.
 *   - `memory` references `reflection_job` with RESTRICT, and `reflection_job` references ITSELF
 *     through `depends_on_job_id`, also RESTRICT — hence the UPDATE that breaks the chain before
 *     the delete.
 *   - `reflection_job.claim_capture_session_id` references `capture_session` with NO ACTION, so
 *     the sessions go after the jobs.
 *   - `mod_request` CASCADEs to `parked_turn` and `decision_lease`, which is why neither appears.
 */
export async function resetPlayers(db: Db, pattern: string): Promise<void> {
  const owned = sql`player_id LIKE ${pattern}`
  await db.execute(sql`UPDATE sim SET memory_cursor_id = NULL WHERE ${owned}`)
  await db.execute(sql`DELETE FROM llm_call WHERE ${owned}`)
  await db.execute(sql`DELETE FROM decision WHERE ${owned}`)
  await db.execute(sql`DELETE FROM game_event WHERE ${owned}`)
  await db.execute(sql`DELETE FROM memory WHERE ${owned}`)
  await db.execute(sql`UPDATE reflection_job SET depends_on_job_id = NULL WHERE ${owned}`)
  await db.execute(sql`DELETE FROM reflection_job WHERE ${owned}`)
  await db.execute(sql`DELETE FROM mod_health WHERE ${owned}`)
  await db.execute(sql`DELETE FROM run WHERE ${owned}`)
  await db.execute(sql`DELETE FROM mod_request WHERE ${owned}`)
  await db.execute(sql`DELETE FROM event_dedupe WHERE ${owned}`)
  await db.execute(sql`DELETE FROM sim WHERE ${owned}`)
  await db.execute(sql`DELETE FROM capture_session WHERE ${owned}`)
  await db.execute(sql`DELETE FROM player WHERE ${owned}`)
}

/**
 * Retire tenants once every install they own is gone.
 *
 * `player.user_id` is RESTRICT on purpose — retiring an account that still owns a game install is
 * a deliberate act — so this must follow `resetPlayers`, never precede it.
 */
export async function resetUsers(db: Db, pattern: string): Promise<void> {
  await db.execute(sql`DELETE FROM user_setting WHERE user_id LIKE ${pattern}`)
  await db.execute(sql`DELETE FROM auth_user WHERE id LIKE ${pattern}`)
}

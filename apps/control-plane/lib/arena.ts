/**
 * Read-only Arena projections.
 *
 * Tenant ownership has to be resolved while the connection still has access to `sim.*`. The
 * actual report then runs under `sims4ai_arena`, a role that can SELECT `research.*` and cannot
 * read either operational state or credentials. Keeping those two phases visibly separate is the
 * security boundary: an Arena query cannot grow a convenient join to `sim.user_setting` later.
 */
import { sql } from 'drizzle-orm'

import type { Db } from '../../../packages/db/index'

export interface ArenaRun {
  runId: string
  label: string | null
  playerId: string
  simId: string
  simName: string | null
  provider: string | null
  model: string
  configDigest: string
  codeVersion: string | null
  status: string
  valid: boolean
  invalidReason: string | null
  startedAtIso: string
  endedAtIso: string | null
  lastActivityAtIso: string
  eventCount: string
  decisionCount: string
  llmCallCount: string
  toolCallCount: string
  promptTokens: string
  completionTokens: string
  totalTokens: string
  costUsd: string | null
}

interface ArenaRow {
  run_id: string
  label: string | null
  player_id: string
  sim_id: string
  sim_name: string | null
  provider: string | null
  model: string
  config_digest: string
  code_version: string | null
  status: string
  valid: boolean
  invalid_reason: string | null
  started_at: Date | string
  ended_at: Date | string | null
  last_activity_at: Date | string
  event_count: string
  decision_count: string
  llm_call_count: string
  tool_call_count: string
  prompt_tokens: string
  completion_tokens: string
  total_tokens: string
  cost_usd: string | null
}

/**
 * List every research run belonging to a player id owned by `userId`.
 *
 * Counts and sums are strings deliberately. PostgreSQL's `count`/integer `sum` are int8 and cost
 * is numeric; coercing any of them through JavaScript Number would make a monitoring screen the
 * first place the supposedly exact experimental record becomes lossy.
 */
export async function listArenaRuns(
  db: Db,
  userId: string
): Promise<ArenaRun[]> {
  // This is the ONLY `sim.*` read. It happens before SET ROLE because the Arena role is denied
  // that schema by construction. player_owner is immutable after the first household claim, so
  // passing these ids into the following transaction cannot race an ownership transfer.
  const ownedRows = await db.execute(sql`
    SELECT player_id
    FROM sim.player_owner
    WHERE user_id = ${userId}
    ORDER BY player_id`)
  const playerIds = (ownedRows as unknown as Array<{ player_id: string }>).map(
    (row) => row.player_id
  )
  if (playerIds.length === 0) return []

  const playerList = sql.join(
    playerIds.map((playerId) => sql`${playerId}`),
    sql`, `
  )

  return db.transaction(async (tx) => {
    // SET LOCAL is scoped to this transaction and automatically restores the application role.
    // Never replace this with SET ROLE on a pooled connection.
    await tx.execute(sql`SET LOCAL ROLE sims4ai_arena`)

    const rows = await tx.execute(sql`
      WITH owned_runs AS (
        SELECT
          r.run_id,
          r.label,
          r.provider,
          r.model,
          r.config_digest,
          r.code_version,
          r.status,
          r.valid,
          r.invalid_reason,
          r.started_at,
          r.ended_at,
          s.player_id,
          s.sim_id,
          s.sim_name
        FROM research.run AS r
        JOIN research.sim AS s ON s.sim_uid = r.sim_uid
        WHERE s.player_id IN (${playerList})
      ),
      event_totals AS (
        SELECT
          event.run_id,
          count(*)::text AS event_count,
          max(event.ts) AS last_event_at
        FROM research.game_event AS event
        JOIN owned_runs AS owned ON owned.run_id = event.run_id
        GROUP BY event.run_id
      ),
      decision_totals AS (
        SELECT
          decision.run_id,
          count(*)::text AS decision_count,
          max(decision.ts) AS last_decision_at
        FROM research.decision AS decision
        JOIN owned_runs AS owned ON owned.run_id = decision.run_id
        GROUP BY decision.run_id
      ),
      llm_totals AS (
        SELECT
          call.run_id,
          count(*)::text AS llm_call_count,
          coalesce(sum(call.prompt_tokens), 0)::text AS prompt_tokens,
          coalesce(sum(call.completion_tokens), 0)::text AS completion_tokens,
          coalesce(sum(call.total_tokens), 0)::text AS total_tokens,
          sum(call.cost_usd)::text AS cost_usd,
          max(call.ts) AS last_llm_at
        FROM research.llm_call AS call
        JOIN owned_runs AS owned ON owned.run_id = call.run_id
        GROUP BY call.run_id
      ),
      tool_totals AS (
        SELECT
          tool.run_id,
          count(DISTINCT dispatch_id)::text AS tool_call_count,
          max(tool.ts) AS last_tool_at
        FROM research.tool_call AS tool
        JOIN owned_runs AS owned ON owned.run_id = tool.run_id
        GROUP BY tool.run_id
      ),
      health_totals AS (
        SELECT health.run_id, max(health.ts) AS last_health_at
        FROM research.runtime_health AS health
        JOIN owned_runs AS owned ON owned.run_id = health.run_id
        GROUP BY health.run_id
      )
      SELECT
        owned.*,
        coalesce(events.event_count, '0') AS event_count,
        coalesce(decisions.decision_count, '0') AS decision_count,
        coalesce(calls.llm_call_count, '0') AS llm_call_count,
        coalesce(tools.tool_call_count, '0') AS tool_call_count,
        coalesce(calls.prompt_tokens, '0') AS prompt_tokens,
        coalesce(calls.completion_tokens, '0') AS completion_tokens,
        coalesce(calls.total_tokens, '0') AS total_tokens,
        calls.cost_usd,
        greatest(
          owned.started_at,
          events.last_event_at,
          decisions.last_decision_at,
          calls.last_llm_at,
          tools.last_tool_at,
          health.last_health_at
        ) AS last_activity_at
      FROM owned_runs AS owned
      LEFT JOIN event_totals AS events ON events.run_id = owned.run_id
      LEFT JOIN decision_totals AS decisions ON decisions.run_id = owned.run_id
      LEFT JOIN llm_totals AS calls ON calls.run_id = owned.run_id
      LEFT JOIN tool_totals AS tools ON tools.run_id = owned.run_id
      LEFT JOIN health_totals AS health ON health.run_id = owned.run_id
      ORDER BY (owned.status = 'running') DESC, owned.started_at DESC, owned.run_id`)

    return (rows as unknown as ArenaRow[]).map(toArenaRun)
  })
}

function toArenaRun(row: ArenaRow): ArenaRun {
  return {
    runId: row.run_id,
    label: row.label,
    playerId: row.player_id,
    simId: row.sim_id,
    simName: row.sim_name,
    provider: row.provider,
    model: row.model,
    configDigest: row.config_digest,
    codeVersion: row.code_version,
    status: row.status,
    valid: row.valid,
    invalidReason: row.invalid_reason,
    startedAtIso: iso(row.started_at),
    endedAtIso: row.ended_at === null ? null : iso(row.ended_at),
    lastActivityAtIso: iso(row.last_activity_at),
    eventCount: row.event_count,
    decisionCount: row.decision_count,
    llmCallCount: row.llm_call_count,
    toolCallCount: row.tool_call_count,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    totalTokens: row.total_tokens,
    costUsd: row.cost_usd,
  }
}

function iso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString()
}

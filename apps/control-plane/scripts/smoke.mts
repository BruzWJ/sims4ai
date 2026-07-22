/**
 * Server-side HTTP acceptance run for the installed-mod wire.
 *
 * Deterministic decision/resume behavior belongs to the injected-port test suite. This script is
 * the separate opt-in real-provider run: it spends real tokens and therefore requires
 * SIMS4AI_SMOKE_REAL_PROVIDER=1 plus an API key whose account has a provider credential.
 * It does not claim to validate EA hooks; the final message names the in-game acceptance still due.
 */
import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'

import { db } from '../../../packages/db/index'
import { resolveTenant } from '../lib/auth'
import { configureSim, getSim, setSimStatus } from '../lib/control'

const base = process.env.SIMS4AI_SMOKE_BASE ?? 'http://127.0.0.1:8765'
const apiKey = process.env.SIMS4AI_API_KEY ?? ''
const realProvider = process.env.SIMS4AI_SMOKE_REAL_PROVIDER === '1'
const provider = process.env.SIMS4AI_SMOKE_PROVIDER ?? 'openrouter'
const model = process.env.SIMS4AI_SMOKE_MODEL ?? ''
const smokeId = randomUUID().replaceAll('-', '')
const playerId = `player-${smokeId}`
const simId = String(Number.parseInt(smokeId.slice(0, 12), 16) + 1)
const householdId = String(Number.parseInt(smokeId.slice(12, 24), 16) + 1)
const headers = { 'content-type': 'application/json', 'X-API-Key': apiKey }
let failures = 0

function check(label: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${label}${detail === '' ? '' : ` — ${detail}`}`)
  if (!ok) failures += 1
}

async function post(path: string, body: unknown) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) as Record<string, unknown> } catch { /* reported by caller */ }
  return { status: response.status, json, text }
}

const actions = [
  {
    id: 'smoke-eat', label: 'Eat a Fresh Meal', target: 'Kitchen', category: 'object',
    commodities: ['hunger'], social: false,
  },
]

const context = (ticks: number) => ({
  sim_name: 'Smoke Test',
  age: 'Age.ADULT',
  mood: { name: 'Hungry', intensity: 2 },
  needs: { hunger: 8, energy: 75 },
  traits: ['Thoughtful'],
  current_action: 'Idle',
  queued_actions: [],
  is_idle: true,
  on_lot: true,
  world: {
    day: 3, sim_time: '14:00', game_speed: 1, abs_ticks: ticks, household_funds: 1200,
  },
})

const modHealth = {
  zone_generation: 1,
  active: true,
  healthy: true,
  components: {
    world_hook: { installed: true, healthy: true, errors: [] },
    state_bus: {
      zone_generation: 1,
      installed: true,
      healthy: true,
      required_members: ['MoodChange'],
      registered_members: ['MoodChange'],
      missing_members: [],
      counters: { handled: 1, emitted: 1, filtered: 0 },
      errors: [],
    },
    heartbeat: { installed: true, healthy: true, errors: [] },
  },
  player_identity: {
    healthy: true,
    source: 'account_id',
    path: 'client.account.id',
    error: null,
  },
  errors: [],
}

function event(
  type: string,
  ticks: number,
  urgent = false,
  payload: Record<string, unknown> = {},
) {
  return {
    event_id: randomUUID(),
    type,
    dedupe_key: `smoke:${randomUUID()}`,
    scope: { player_id: playerId, sim_id: simId },
    ts: Date.now() / 1000,
    game_time: { sim_day: 3, sim_hour: 14, abs_ticks: ticks },
    on_lot: true,
    game_speed: 1,
    urgent,
    payload,
    sim_context: context(ticks),
    available_actions: actions,
    available_actions_health: { status: 'ready', reasons: [] },
    mod_health: modHealth,
  }
}

async function researchCounts() {
  const rows = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM research.game_event e
       JOIN research.sim s ON s.sim_uid = e.sim_uid
       WHERE s.player_id = ${playerId} AND s.sim_id = ${simId}) AS events,
      (SELECT count(*)::int FROM research.decision d
       JOIN research.sim s ON s.sim_uid = d.sim_uid
       WHERE s.player_id = ${playerId} AND s.sim_id = ${simId}) AS decisions,
      (SELECT count(*)::int FROM research.llm_call l
       JOIN research.sim s ON s.sim_uid = l.sim_uid
       WHERE s.player_id = ${playerId} AND s.sim_id = ${simId}) AS calls`)
  const row = rows[0] as { events: number; decisions: number; calls: number }
  return { events: Number(row.events), decisions: Number(row.decisions), calls: Number(row.calls) }
}

interface AccountingRow {
  model: string | null
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cost_usd: string | null
  raw_usage: Record<string, unknown> | null
}

async function successfulAccounting(): Promise<AccountingRow[]> {
  return db.execute(sql`
    SELECT l.model, l.prompt_tokens, l.completion_tokens, l.total_tokens,
           l.cost_usd::text AS cost_usd, l.raw_usage
    FROM research.llm_call l
    JOIN research.sim s ON s.sim_uid = l.sim_uid
    WHERE s.player_id = ${playerId} AND s.sim_id = ${simId} AND l.outcome = 'ok'
    ORDER BY l.ts`) as unknown as AccountingRow[]
}

const decimalCost = /^(?:0|[1-9]\d*)(?:\.\d+)?$/
const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function hasProviderCost(row: AccountingRow): boolean {
  const usage = row.raw_usage
  return usage !== null
    && (Object.hasOwn(usage, 'cost') || Object.hasOwn(usage, 'total_cost'))
    && row.cost_usd !== null
    && decimalCost.test(row.cost_usd)
}

async function poll<T>(read: () => Promise<T>, ready: (value: T) => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let value = await read()
  while (!ready(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    value = await read()
  }
  return value
}

type ToolCall = { id: string; name: string; args: Record<string, unknown> }
const callsOf = (body: Record<string, unknown>): ToolCall[] =>
  Array.isArray(body['tool_calls']) ? body['tool_calls'] as ToolCall[] : []

async function main(): Promise<void> {
  console.log(`\nSims4AI server acceptance — ${base}\n`)

  const health = await fetch(`${base}/v1/health`)
  check('unauthenticated GET /v1/health is live', health.status === 200, `status=${health.status}`)
  if (health.status !== 200) return finish()

  check('SIMS4AI_API_KEY is supplied', apiKey !== '')
  const tenant = apiKey === '' ? null : await resolveTenant(new Request(base, { headers }))
  check('API key resolves to one tenant', tenant !== null)
  if (tenant === null) return finish()

  const household = await post('/v1/household', {
    player_id: playerId,
    household_id: householdId,
    household_name: 'Smoke Household',
    sims: [{ sim_id: simId, sim_name: 'Smoke Test' }],
  })
  check('authenticated household sync succeeds', household.status === 200, household.text)
  check(
    'roster starts unconfigured',
    (household.json['sims'] as { status?: string }[] | undefined)?.[0]?.status === 'unconfigured',
  )

  const unconfigured = await post('/v1/events', event('heartbeat', 1_000))
  check('unconfigured event has no action', callsOf(unconfigured.json).length === 0)
  await new Promise((resolve) => setTimeout(resolve, 500))
  check(
    'unconfigured event writes no research rows',
    Object.values(await researchCounts()).every((count) => count === 0),
  )

  check('SIMS4AI_SMOKE_REAL_PROVIDER=1 explicitly opts into token spend', realProvider)
  check('SIMS4AI_SMOKE_MODEL names the real model', model !== '')
  if (!realProvider || model === '') {
    console.log('\n  Deterministic server-loop coverage lives in `bun run test`.')
    console.log('  Re-run with SIMS4AI_SMOKE_REAL_PROVIDER=1 and SIMS4AI_SMOKE_MODEL=… for this acceptance.\n')
    return finish()
  }

  const configured = await configureSim(db, tenant.userId, { playerId, simId }, {
    provider,
    model,
    maxLlmCallsPerHour: 40,
  })
  check('configuration transitions unconfigured → paused', configured?.status === 'paused')

  const paused = await post('/v1/events', event('MoodChange', 2_000))
  check('paused event has no action', callsOf(paused.json).length === 0)
  await new Promise((resolve) => setTimeout(resolve, 500))
  check(
    'paused event writes no research rows',
    Object.values(await researchCounts()).every((count) => count === 0),
  )

  const enabled = await setSimStatus(db, tenant.userId, { playerId, simId }, 'enabled')
  check('owner-scoped control transitions paused → enabled', enabled?.status === 'enabled')

  const beforeAttempts = await llmAttempts()
  const first = await post('/v1/events', event('SituationStarted', 3_000, true))
  const firstCalls = callsOf(first.json)
  check('canonical health/urgency event is admitted', first.status === 200, first.text)
  check('a real model attempt occurs before any fallback', await llmAttempts() > beforeAttempts)
  check('one safe act is dispatched', firstCalls.length === 1 && firstCalls[0]?.name === 'act')
  if (firstCalls.length !== 1) return finish()

  const requestId = first.json['request_id']
  check(
    'event response carries the exact UUID request identity',
    typeof requestId === 'string' && canonicalUuid.test(requestId),
  )
  if (typeof requestId !== 'string' || !canonicalUuid.test(requestId)) return finish()
  const busyCall = firstCalls[0]!
  const beforeBusy = await llmAttempts()
  const busy = await post('/v1/tools/result', {
    request_id: requestId,
    results: { [busyCall.id]: { status: 'acted', action_id: busyCall.args['action_id'] } },
  })
  check('busy result is acknowledged', busy.status === 200)
  check('busy result returns no menu/tool dispatch', callsOf(busy.json).length === 0)
  check('busy result does not resume generation', await llmAttempts() === beforeBusy)

  const idleWake = await post('/v1/events', event('queue_idle', 4_000, false, {
    caused_by: busyCall.id,
    caused_by_label: 'Eat a Fresh Meal',
  }))
  const idleWakeCalls = callsOf(idleWake.json)
  check('idle wake makes another model decision', idleWakeCalls.length === 1)
  if (idleWakeCalls.length !== 1) return finish()

  const idleCall = idleWakeCalls[0]!
  const idleRequestId = idleWake.json['request_id']
  check(
    'idle response carries the exact UUID request identity',
    typeof idleRequestId === 'string' && canonicalUuid.test(idleRequestId),
  )
  if (typeof idleRequestId !== 'string' || !canonicalUuid.test(idleRequestId)) return finish()
  const beforeIdleResult = await llmAttempts()
  const idle = await post('/v1/tools/result', {
    request_id: idleRequestId,
    results: {
      [idleCall.id]: {
        status: 'acted',
        action_id: idleCall.args['action_id'],
        label: 'Eat a Fresh Meal',
        available_actions: actions,
        available_actions_health: { status: 'ready', reasons: [] },
        sim_context: context(5_000),
      },
    },
  })
  check('idle result with a fresh menu is acknowledged', idle.status === 200, idle.text)
  check('idle result performs the resumed model call', await llmAttempts() > beforeIdleResult)

  const recorded = await poll(researchCounts, (counts) => counts.events >= 3
    && counts.decisions >= 3 && counts.calls >= 3)
  check('asynchronous research writer records admitted events', recorded.events >= 3)
  check('asynchronous research writer records decisions', recorded.decisions >= 3)
  check('asynchronous research writer records model calls', recorded.calls >= 3)

  const accounting = await successfulAccounting()
  for (const [index, row] of accounting.entries()) {
    console.log(
      `  ACCOUNTING ${index + 1}  served=${row.model ?? '<missing>'} `
      + `tokens=${row.prompt_tokens}+${row.completion_tokens}=${row.total_tokens} `
      + `cost_usd=${row.cost_usd ?? '<missing>'}`,
    )
  }
  check('at least one successful provider call is recorded', accounting.length > 0)
  check('every successful call names the actual served model', accounting.every((row) =>
    typeof row.model === 'string' && row.model.trim() !== ''))
  check('every successful call has provider token accounting', accounting.every((row) =>
    Number.isInteger(Number(row.prompt_tokens)) && Number(row.prompt_tokens) > 0
      && Number.isInteger(Number(row.completion_tokens)) && Number(row.completion_tokens) >= 0
      && Number.isInteger(Number(row.total_tokens)) && Number(row.total_tokens) > 0))
  check('every successful call has total = prompt + completion', accounting.every((row) =>
    Number(row.total_tokens) === Number(row.prompt_tokens) + Number(row.completion_tokens)))
  check('every successful call has a provider-reported decimal cost',
    accounting.every(hasProviderCost))

  const toolRows = await poll(async () => db.execute(sql`
    SELECT t.dispatch_id, t.phase, t.revision, t.status
    FROM research.tool_call t
    JOIN research.sim s ON s.sim_uid = t.sim_uid
    WHERE s.player_id = ${playerId} AND s.sim_id = ${simId}
    ORDER BY t.ts, t.revision`) as unknown as {
      dispatch_id: string
      phase: string
      revision: number
      status: string
    }[], (rows) => rows.some((row) => row.phase === 'result'))
  check('tool rows carry dispatch_id', toolRows.every((row) => row.dispatch_id !== ''))
  check('tool rows carry dispatch/result phases',
    toolRows.some((row) => row.phase === 'dispatch') && toolRows.some((row) => row.phase === 'result'))
  check('tool rows carry revisions and current status vocabulary', toolRows.every((row) =>
    Number.isInteger(Number(row.revision))
      && ['dispatched', 'acted', 'failed', 'gone', 'unavailable'].includes(row.status)))

  await setSimStatus(db, tenant.userId, { playerId, simId }, 'paused')
  const beforePausedAgain = await researchCounts()
  await post('/v1/events', event('heartbeat', 6_000))
  await new Promise((resolve) => setTimeout(resolve, 500))
  check('post-run paused event still writes no row',
    JSON.stringify(await researchCounts()) === JSON.stringify(beforePausedAgain))
  check('final owner-scoped status is paused',
    (await getSim(db, tenant.userId, { playerId, simId }))?.status === 'paused')

  finish()
}

async function llmAttempts(): Promise<number> {
  const rows = await db.execute(sql`
    SELECT count(*)::int AS n FROM sim.llm_call
    WHERE scope = ${`${playerId}\u001F${simId}`}`)
  return Number((rows[0] as { n: number }).n)
}

function finish(): void {
  console.log(`\n${failures === 0 ? 'SERVER ACCEPTANCE PASSED' : `${failures} CHECK(S) FAILED`}`)
  console.log('This run does not validate EA hooks. Complete docs/IN_GAME_ACCEPTANCE.md on the')
  console.log('named target build for off-camera scoping, hooks, queue drain, and affordances.\n')
  process.exitCode = failures === 0 ? 0 : 1
}

await main()

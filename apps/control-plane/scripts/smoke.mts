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
import { gameEventSchema } from '../lib/decide'
import { wireResponseSchema } from '../lib/dispatch'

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

const isControlEpoch = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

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

const availableActions = {
  dynamic: {
    entries: [{
      id: `${smokeId}${smokeId}`,
      label: 'Eat a Fresh Meal',
      target: 'Kitchen',
      category: 'object',
      commodities: ['hunger'],
    }],
    health: { status: 'ready', reasons: [] },
  },
  life: {
    entries: [],
    health: { status: 'ready', reasons: [] },
  },
}
const context = (ticks: number) => ({
  sim_name: 'Smoke Test',
  sim_id: simId,
  age: 'Age.ADULT',
  mood: { name: 'Hungry', intensity: 2 },
  needs: { hunger: 8, energy: 75 },
  traits: ['Thoughtful'],
  aspiration: null,
  aspiration_reward_points: 0,
  aspiration_options: [],
  preferences: { likes: [], dislikes: [] },
  skills: {},
  relationships: [],
  career: null,
  inventory: [],
  location: { current: 'Kitchen', map: [] },
  calendar: [],
  weather: null,
  clubs: [],
  current_action: 'Idle',
  queued_actions: [],
  is_idle: true,
  on_lot: true,
  at_work: false,
  serviced_commodities: [],
  world: {
    day: 3, sim_time: '14:00', game_speed: 1, abs_ticks: ticks,
    build_mode: false, household_funds: 1200,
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
  controlEpoch: number,
  urgent = false,
  payload: Record<string, unknown> = {},
) {
  return gameEventSchema.parse({
    event_id: randomUUID(),
    type,
    dedupe_key: `smoke:${randomUUID()}`,
    scope: { player_id: playerId, sim_id: simId },
    control_epoch: controlEpoch,
    ts: Date.now() / 1000,
    urgent,
    payload,
    sim_context: context(ticks),
    available_actions: availableActions,
    mod_health: modHealth,
  })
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

type Posted = Awaited<ReturnType<typeof post>>

function parseSuccess(label: string, response: Posted, requestId: string) {
  const parsed = wireResponseSchema.safeParse(response.json)
  const ok = response.status === 200 && parsed.success && parsed.data.request_id === requestId
  check(label, ok, ok ? '' : response.text)
  return ok ? parsed.data : null
}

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
  const rosterSim = (household.json['sims'] as {
    status?: unknown
    control_epoch?: unknown
  }[] | undefined)?.[0]
  check(
    'roster starts unconfigured',
    rosterSim?.status === 'unconfigured',
  )
  check(
    'roster returns the current control epoch',
    isControlEpoch(rosterSim?.control_epoch),
  )
  if (!isControlEpoch(rosterSim?.control_epoch)) return finish()

  const unconfiguredEvent = event('heartbeat', 1_000, rosterSim.control_epoch)
  const unconfigured = await post('/v1/events', unconfiguredEvent)
  const unconfiguredBody = parseSuccess(
    'unconfigured event returns the canonical response',
    unconfigured,
    unconfiguredEvent.event_id,
  )
  check('unconfigured event has no action', unconfiguredBody?.tool_calls.length === 0)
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
  if (configured === null) return finish()

  const pausedEvent = event('MoodChange', 2_000, configured.controlEpoch)
  const paused = await post('/v1/events', pausedEvent)
  const pausedBody = parseSuccess(
    'paused event returns the canonical response',
    paused,
    pausedEvent.event_id,
  )
  check('paused event has no action', pausedBody?.tool_calls.length === 0)
  await new Promise((resolve) => setTimeout(resolve, 500))
  check(
    'paused event writes no research rows',
    Object.values(await researchCounts()).every((count) => count === 0),
  )

  const enabled = await setSimStatus(db, tenant.userId, { playerId, simId }, 'enabled')
  check('owner-scoped control transitions paused → enabled', enabled?.status === 'enabled')
  if (enabled === null) return finish()

  const beforeAttempts = await llmAttempts()
  const firstEvent = event('SituationStarted', 3_000, enabled.controlEpoch, true)
  const first = await post('/v1/events', firstEvent)
  const firstBody = parseSuccess(
    'canonical health/urgency event is admitted',
    first,
    firstEvent.event_id,
  )
  if (firstBody === null) return finish()
  const firstCalls = firstBody.tool_calls
  check('a real model attempt occurs before any fallback', await llmAttempts() > beforeAttempts)
  check('one safe act is dispatched', firstCalls.length === 1 && firstCalls[0]?.name === 'act')
  if (firstCalls.length !== 1 || firstCalls[0]?.name !== 'act') return finish()

  const requestId = firstBody.request_id
  const busyCall = firstCalls[0]!
  const beforeBusy = await llmAttempts()
  const busyEnvelope = {
    control_epoch: enabled.controlEpoch,
    results: {
      [busyCall.id]: {
        status: 'acted',
      },
    },
    idle_state: null,
  }
  const busy = await post('/v1/tools/result', { request_id: requestId, ...busyEnvelope })
  const busyBody = parseSuccess(
    'busy result is durably acknowledged',
    busy,
    requestId,
  )
  check('busy result returns no menu/tool dispatch', busyBody?.tool_calls.length === 0)
  check('busy result does not resume generation', await llmAttempts() === beforeBusy)

  const idleWakeEvent = event('queue_idle', 4_000, enabled.controlEpoch, false, {
    caused_by: busyCall.id,
    caused_by_label: 'Eat a Fresh Meal',
  })
  const idleWake = await post('/v1/events', idleWakeEvent)
  const idleWakeBody = parseSuccess(
    'idle wake returns the canonical response',
    idleWake,
    idleWakeEvent.event_id,
  )
  if (idleWakeBody === null) return finish()
  const idleWakeCalls = idleWakeBody.tool_calls
  check(
    'idle wake makes another action decision',
    idleWakeCalls.length === 1 && idleWakeCalls[0]?.name === 'act',
  )
  if (idleWakeCalls.length !== 1 || idleWakeCalls[0]?.name !== 'act') return finish()

  const idleCall = idleWakeCalls[0]!
  const idleRequestId = idleWakeBody.request_id
  const beforeIdleResult = await llmAttempts()
  const idleEnvelope = {
    control_epoch: enabled.controlEpoch,
    results: {
      [idleCall.id]: {
        status: 'acted',
      },
    },
    idle_state: {
      sim_context: context(5_000),
      available_actions: availableActions,
    },
  }
  const idle = await post('/v1/tools/result', { request_id: idleRequestId, ...idleEnvelope })
  parseSuccess(
    'idle result with fresh owner snapshots is durably acknowledged',
    idle,
    idleRequestId,
  )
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

  const stopped = await setSimStatus(db, tenant.userId, { playerId, simId }, 'paused')
  check('owner-scoped control transitions enabled → paused', stopped?.status === 'paused')
  if (stopped === null) return finish()
  const beforePausedAgain = await researchCounts()
  const finalPausedEvent = event('heartbeat', 6_000, stopped.controlEpoch)
  const finalPaused = await post('/v1/events', finalPausedEvent)
  parseSuccess(
    'post-run paused event returns the canonical response',
    finalPaused,
    finalPausedEvent.event_id,
  )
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

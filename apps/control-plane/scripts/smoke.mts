/**
 * End-to-end smoke test: drives the exact HTTP conversation the in-game mod has with the server.
 *
 * The mod is only an HTTP client, so every request below is byte-for-byte what
 * `sims4_ai_mod/ai_sim_mod/http_client.py` sends. That means this proves the loop without
 * needing The Sims 4 running — which is the difference between "it typechecks" and "it works".
 *
 * Run:  bun run smoke        (see package.json; needs DATABASE_URL and a dev server)
 */
import { db } from '../../../packages/db/index'
import { configureSim, listSims, setSimStatus } from '../lib/control'

const BASE = process.env.SIMS4AI_SMOKE_BASE ?? 'http://127.0.0.1:8765'
const TOKEN = process.env.SIMS4AI_API_KEY ?? ''

const PLAYER = 'smoke-player'
const SIM = '7700'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

const headers: Record<string, string> = { 'content-type': 'application/json' }
if (TOKEN !== '') headers['X-API-Key'] = TOKEN

/** Exactly the body shape `post_event` sends. */
function gameEvent(type: string, extra: Record<string, unknown> = {}) {
  return {
    event_id: `smoke-${type}-${Math.random().toString(36).slice(2, 10)}`,
    type,
    scope: { player_id: PLAYER, sim_id: SIM },
    ts: Date.now() / 1000,
    game_time: { sim_day: 3, sim_hour: 14, abs_ticks: 999, save_gen: 'g1' },
    on_lot: true,
    game_speed: 1,
    payload: {},
    // Explicit and unique per call. The derived key for queue_idle is `idle:<sim>:<hour>`, and
    // every event here shares one game_time — so without this the 2nd..Nth events collapse onto
    // the first claim and come back `deduped`, making this script report failures that are
    // really its own doing. A real game spreads these across sim-hours.
    dedupe_key: `smoke-${Math.random().toString(36).slice(2, 10)}`,
    sim_context: {
      sim_name: 'Bella Smoke',
      age: 'adult',
      mood: { name: 'Tense', intensity: 2 },
      needs: { Hunger: 12, Energy: 80 },
      traits: ['Gloomy'],
      world: { household_funds: 1200 },
    },
    available_actions: [
      { id: 'a-eat', label: 'Have Grilled Cheese', target: 'Fridge', commodities: ['hunger'] },
      { id: 'a-tv', label: 'Watch TV', target: 'TV', commodities: ['fun'] },
      { id: 'a-bad', label: 'Reset Sim', category: 'debug' },
    ],
    ...extra,
  }
}

async function post(path: string, body: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) as Record<string, unknown> } catch { /* keep raw */ }
  return { status: res.status, json, text }
}

async function main(): Promise<void> {
  console.log(`\nSims4AI end-to-end smoke — ${BASE}\n`)

  // 1. Liveness. The one unauthenticated endpoint; the mod uses it to tell "server down" from
  //    "server rejected me", which are different things to show a player.
  console.log('1. server reachable')
  const health = await fetch(`${BASE}/v1/health`)
  check('GET /v1/health returns 200', health.status === 200, `got ${health.status}`)
  if (health.status !== 200) {
    console.log('\n   Server is not up. Start it with: bun run dev\n')
    process.exit(1)
  }

  // 2. A Sim the control plane has never seen fires its first event. It must register itself and
  //    must NOT act — a Sim nobody configured must never spend a token (F2).
  console.log('\n2. unknown Sim auto-registers and stays inert')
  const first = await post('/v1/events', gameEvent('queue_idle'))
  check('POST /v1/events returns 200', first.status === 200, `got ${first.status}`)
  check(
    'decision is "unconfigured" (not acting)',
    first.json['decision'] === 'unconfigured',
    `got ${JSON.stringify(first.json['decision'])}`,
  )
  check('no tool_calls dispatched', ((first.json['tool_calls'] as unknown[]) ?? []).length === 0)

  const sims = await listSims(db)
  const registered = sims.find((s) => s.playerId === PLAYER && s.simId === SIM)
  check('Sim appears in the control plane', registered !== undefined)
  check('status is "unconfigured"', registered?.status === 'unconfigured', registered?.status)
  check('sim_name captured from the game', registered?.simName === 'Bella Smoke', registered?.simName ?? '')

  // 3. A human configures it. Choosing a model promotes unconfigured -> ready.
  console.log('\n3. operator configures a model')
  const configured = await configureSim(db, { playerId: PLAYER, simId: SIM }, {
    provider: 'openrouter', model: 'openai/gpt-4o-mini', maxLlmCallsPerHour: 40,
  })
  check('status promoted to "paused"', configured.status === 'paused', configured.status)

  const stillIdle = await post('/v1/events', gameEvent('queue_idle'))
  check(
    'ready-but-not-started STILL does not act',
    stillIdle.json['decision'] === 'unconfigured',
    `got ${JSON.stringify(stillIdle.json['decision'])}`,
  )

  // 4. Start it. Only now may it act.
  console.log('\n4. operator presses Start')
  const started = await setSimStatus(db, { playerId: PLAYER, simId: SIM }, 'enabled')
  check('status is "enabled"', started?.status === 'enabled', started?.status ?? 'null')

  const acted = await post('/v1/events', gameEvent('queue_idle'))
  const decision = String(acted.json['decision'] ?? '')
  const toolCalls = (acted.json['tool_calls'] as { id?: string; name?: string; args?: Record<string, unknown> }[]) ?? []
  check('a routine event now produces a decision', decision !== 'unconfigured', `decision=${decision}`)
  check('the drive layer acted without a model call', decision === 'act_fast', `decision=${decision}`)
  check('exactly one act dispatched', toolCalls.length === 1, `got ${toolCalls.length}`)

  const chosen = String(toolCalls[0]?.args?.['action_id'] ?? '')
  check('chose the hunger action (need is critical)', chosen === 'a-eat', `chose ${chosen}`)
  check('never offered the blocked debug action', chosen !== 'a-bad', `chose ${chosen}`)

  // 5. The game reports back what happened — the half of the loop that was missing entirely.
  console.log('\n5. game reports the action result')
  const requestId = String(acted.json['request_id'] ?? '')
  const result = await post('/v1/tools/result', {
    request_id: requestId,
    results: { [String(toolCalls[0]?.['id'] ?? 'c1')]: { status: 'acted', action_id: chosen } },
  })
  check('POST /v1/tools/result returns 200', result.status === 200, `got ${result.status}`)
  check('mod tool loop terminates (empty tool_calls)',
    ((result.json['tool_calls'] as unknown[]) ?? []).length === 0)

  // 6. Engine-gated outcomes must be distinguishable from the model choosing to idle (D3).
  console.log('\n6. gates record distinctly')
  const ff = await post('/v1/events', gameEvent('queue_idle', { game_speed: 3 }))
  check('fast-forward is refused', ff.json['decision'] === 'noop', String(ff.json['decision']))
  const offLot = await post('/v1/events', gameEvent('queue_idle', { on_lot: false }))
  check('off-lot is refused', offLot.json['decision'] === 'off_lot', String(offLot.json['decision']))

  // 7. Stop it. Same field the UI writes; no push to the game required.
  console.log('\n7. operator presses Stop')
  await setSimStatus(db, { playerId: PLAYER, simId: SIM }, 'paused')
  const afterStop = await post('/v1/events', gameEvent('queue_idle'))
  check('a stopped Sim is disabled', afterStop.json['decision'] === 'disabled',
    String(afterStop.json['decision']))

  // 8. The record. Gated events must be present, or "blocked" and "chose nothing" look the same.
  console.log('\n8. the research record')
  const { sql } = await import('drizzle-orm')
  const rows = await db.execute(sql`
    SELECT outcome, count(*)::int AS n FROM research.decision d
    JOIN research.sim s ON s.sim_uid = d.sim_uid
    WHERE s.player_id = ${PLAYER} GROUP BY outcome ORDER BY outcome`)
  const outcomes = rows as unknown as { outcome: string; n: number }[]
  console.log('  recorded outcomes:', outcomes.map((r) => `${r.outcome}=${r.n}`).join(' ') || '(none)')
  const names = new Set(outcomes.map((r) => r.outcome))
  // Inverted deliberately. A Sim that is not `enabled` is now refused ABOVE the recorder, so it
  // leaves no run, session, event or decision — the human is playing it by hand and is not part of
  // any experiment. This used to assert the opposite and could no longer pass.
  check('a not-running Sim left no trace at all', !names.has('unconfigured') && !names.has('disabled'))
  check('fast_forward recorded distinctly from noop', names.has('fast_forward'))
  check('the action itself was recorded', names.has('drive') || names.has('act'))

  const tools = await db.execute(sql`
    SELECT status, ok FROM research.tool_call t
    JOIN research.sim s ON s.sim_uid = t.sim_uid
    WHERE s.player_id = ${PLAYER} AND t.status <> 'dispatched' LIMIT 1`)
  const tool = (tools as unknown as { status: string; ok: boolean | null }[])[0]
  check('action OUTCOME recorded (not just the dispatch)', tool !== undefined,
    tool ? `status=${tool.status} ok=${tool.ok}` : 'no result row')
  check('the mod vocabulary survived', tool?.status === 'acted' && tool.ok === true,
    tool ? `status=${tool.status} ok=${tool.ok}` : '')

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`)
  process.exit(failures === 0 ? 0 : 1)
}

await main()

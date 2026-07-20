/**
 * POST /v1/chat — the `ai.chat` cheat.
 *
 * In autonomous mode this is an **intrusive thought, not a command**. The player types
 * something; the Sim hears it the way you hear a stray idea, and may act on it, reflect on it,
 * or ignore it entirely. It is deliberately NOT a control surface — starting and stopping a Sim
 * lives in the control plane, and steering happens through the world, not through this.
 *
 * Shares the decision machinery with /v1/events rather than duplicating it: same gates, same
 * safety denylist, same recording. The only difference is that the player's line is carried in
 * as the event payload.
 */
import { db } from '../../../../../../packages/db/index'
import { resolveTenant } from '../../../../lib/auth'
import { decideEvent, defaultPorts, type DecidePorts } from '../../../../lib/decide'
import { getRecorder, recordPrompts, traceIndex } from '../../../../lib/runtime'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

let ports: DecidePorts | null = null

interface ChatBody {
  request_id?: unknown
  scope?: { player_id?: unknown; sim_id?: unknown }
  player_message?: unknown
  sim_context?: unknown
  available_actions?: unknown
}

export async function POST(req: Request): Promise<Response> {
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return Response.json(
      { error: { code: 'AUTH_TOKEN_MISMATCH', message: 'invalid or missing API key' } },
      { status: 401 },
    )
  }

  let body: ChatBody
  try {
    body = (await req.json()) as ChatBody
  } catch {
    return Response.json({ error: { code: 'INVALID_JSON', message: 'body is not JSON' } }, { status: 400 })
  }

  const requestId = typeof body.request_id === 'string' ? body.request_id : ''
  const message = typeof body.player_message === 'string' ? body.player_message : ''

  // Reshaped into a game event so it goes through exactly the same path as everything else.
  // `intrusive_thought` is not in the ROUTINE set, so it takes the model path — which is the
  // point: a stray thought deserves a considered response, not a need-utility score.
  const event = {
    event_id: requestId,
    type: 'intrusive_thought',
    // MUST be explicit and unique. The generic dedupe key is
    // `<type>:<sim>:<day>:<hour>`, and chat carries no game_time — so day/hour are both '?' and
    // every message from a Sim would derive the SAME key. The player's second message inside
    // the 90s TTL would be silently deduped and they would get no reply at all.
    //
    // Deduping chat is wrong in principle too: a repeated game event is noise to collapse, but
    // a person typing the same line twice means it twice. The mod already sends a fresh uuid4
    // per invocation (main.py), so the request id is exactly the right key.
    dedupe_key: `chat:${requestId}`,
    scope: body.scope ?? {},
    ts: Date.now() / 1000,
    game_time: {},
    on_lot: true,
    game_speed: 1,
    payload: { message },
    sim_context: body.sim_context ?? {},
    available_actions: body.available_actions ?? [],
  }

  ports ??= defaultPorts(db)
  const result = await decideEvent(event, {
    ports,
    recorder: getRecorder(),
    traceIndex,
    tenant,
    recordPrompts,
  })

  return Response.json(result.body, { status: result.status ?? 200 })
}

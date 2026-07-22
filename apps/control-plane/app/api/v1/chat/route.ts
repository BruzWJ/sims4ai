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
import { z } from 'zod'
import { resolveTenant } from '../../../../lib/auth'
import {
  decideEvent,
  defaultPorts,
  wirePlayerIdSchema,
  wireSimIdSchema,
  wireUuidSchema,
  worldClockSchema,
  type DecidePorts,
} from '../../../../lib/decide'
import {
  claimIngressRequest,
  failIngress,
  finishIngress,
  ingressClaimError,
  responseFromIngress,
} from '../../../../lib/ingress'
import { BufferedRecorder } from '../../../../lib/recording/buffered'
import { createRequestDeadline } from '../../../../lib/request-deadline'
import { getRecorder } from '../../../../lib/runtime'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

let ports: DecidePorts | null = null

const chatBodySchema = z.object({
  request_id: wireUuidSchema,
  ts: z.number().finite(),
  scope: z.object({
    player_id: wirePlayerIdSchema,
    sim_id: wireSimIdSchema,
  }).strict(),
  player_message: z.string().min(1),
  sim_context: z.object({
    is_idle: z.boolean(),
    on_lot: z.boolean(),
    world: worldClockSchema,
  }).passthrough(),
  available_actions: z.array(z.unknown()),
  available_actions_health: z.object({
    status: z.enum(['ready', 'partial', 'unavailable']),
    reasons: z.array(z.string()),
  }).strict(),
  mod_health: z.record(z.string(), z.unknown()),
}).strict()
type ChatBody = z.infer<typeof chatBodySchema>

export async function POST(req: Request): Promise<Response> {
  const deadline = createRequestDeadline()
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return Response.json(
      { error: { code: 'AUTH_KEY_MISMATCH', message: 'invalid or missing API key' } },
      { status: 401 },
    )
  }

  let rawText: string
  let parsed: unknown
  try {
    rawText = await req.text()
    parsed = JSON.parse(rawText) as unknown
  } catch {
    return Response.json({ error: { code: 'INVALID_JSON', message: 'body is not JSON' } }, { status: 400 })
  }
  const validated = chatBodySchema.safeParse(parsed)
  if (!validated.success) {
    return Response.json(
      { error: { code: 'INVALID_CHAT', message: 'body does not match the current chat contract' } },
      { status: 400 },
    )
  }
  const body: ChatBody = validated.data

  const requestId = body.request_id
  const playerId = body.scope.player_id
  const simId = body.scope.sim_id
  const message = body.player_message
  const simContext = body.sim_context
  const world = body.sim_context.world
  const hour = world.sim_time === null ? null : Number.parseInt(world.sim_time.slice(0, 2), 10)

  // Reshaped into a game event so it goes through exactly the same path as everything else.
  // `intrusive_thought` is not in the ROUTINE set, so it takes the model path — which is the
  // point: a stray thought deserves a considered response, not a need-utility score.
  ports ??= defaultPorts(db)
  let ingress: Awaited<ReturnType<typeof claimIngressRequest>> | null = null
  try {
    ingress = await claimIngressRequest(
      db, 'chat', tenant.userId, requestId, playerId, simId, rawText,
    )
  } catch (error) {
    return responseFromIngress({
      responseText: JSON.stringify({
        error: {
          code: 'INGRESS_UNAVAILABLE',
          message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
          request_id: requestId,
          retryable: true,
        },
      }),
      status: 200,
      provider: null,
    })
  }
  if (ingress.kind === 'replay') return responseFromIngress(ingress.response)
  if (ingress.kind !== 'claimed') return ingressClaimError(ingress.kind, requestId)

  const event = {
    event_id: requestId,
    type: 'intrusive_thought',
    // A repeated game event is noise to collapse, but a person typing the same line twice means
    // it twice. The mod sends a fresh uuid4 per invocation, so the request id is the exact key.
    dedupe_key: `chat:${requestId}`,
    scope: body.scope,
    ts: body.ts,
    game_time: {
      sim_day: world.day,
      sim_hour: hour,
      abs_ticks: world.abs_ticks,
    },
    on_lot: simContext.on_lot,
    game_speed: world.game_speed,
    urgent: false,
    payload: { message },
    sim_context: simContext,
    available_actions: body.available_actions,
    available_actions_health: body.available_actions_health,
    mod_health: body.mod_health,
  }

  const recorder = new BufferedRecorder(getRecorder())
  let result
  try {
    result = await decideEvent(event, {
      ports,
      recorder,
      tenant,
      deadline,
      ingress: ingress.claim,
    })
  } catch (error) {
    return failIngress(db, ingress.claim, recorder, error)
  }
  return finishIngress(db, ingress.claim, result, recorder)
}

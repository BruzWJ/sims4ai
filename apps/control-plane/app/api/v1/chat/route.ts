import { db } from '../../../../../../packages/db/index'
import { z } from 'zod'
import { bodyStateSchema } from '../../../../lib/dispatch'
import {
  decideEvent,
  defaultPorts,
  modHealthSchema,
  tempoRefusal,
  type DecidePorts,
  type OperationalGameEvent,
} from '../../../../lib/decide'
import { handleIngressRequest } from '../../../../lib/ingress'
import { modJson, readModJsonRequest } from '../../../../lib/mod-http'
import { createRequestDeadline } from '../../../../lib/request-deadline'
import {
  simContextSchema,
  wireCaptureIdentitySchema,
  wireScopeSchema,
  wireUuidSchema,
} from '../../../../lib/wire'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

let ports: DecidePorts | null = null

const chatBodySchema = z.object({
  request_id: wireUuidSchema,
  ts: z.number().finite(),
  scope: wireScopeSchema,
  control_epoch: z.number().int().nonnegative(),
  ...wireCaptureIdentitySchema.shape,
  player_message: z.string().min(1),
  sim_context: simContextSchema,
  ...bodyStateSchema.shape,
  mod_health: modHealthSchema,
}).strict().superRefine((body, context) => {
  if (body.scope.sim_id !== body.sim_context.sim_id) {
    context.addIssue({
      code: 'custom',
      path: ['sim_context', 'sim_id'],
      message: 'sim_context.sim_id must match scope.sim_id',
    })
  }
})
type ChatBody = z.infer<typeof chatBodySchema>

export async function POST(req: Request): Promise<Response> {
  const deadline = createRequestDeadline()
  const request = await readModJsonRequest(req)
  if (request instanceof Response) return request
  const { tenant, rawText, body: raw } = request
  const validated = chatBodySchema.safeParse(raw)
  if (!validated.success) {
    return modJson(
      { error: { code: 'INVALID_CHAT', message: 'body does not match the current chat contract',
        },
      }, 400,
    )
  }
  const body: ChatBody = validated.data

  const requestId = body.request_id
  const playerId = body.scope.player_id
  const simId = body.scope.sim_id
  const message = body.player_message
  const simContext = body.sim_context

  const event: OperationalGameEvent = {
    event_id: requestId,
    type: 'intrusive_thought',
    dedupe_key: `chat:${requestId}`,
    scope: body.scope,
    control_epoch: body.control_epoch,
    capture_session_id: body.capture_session_id,
    capture_sequence: body.capture_sequence,
    ts: body.ts,
    urgent: false,
    payload: { message },
    sim_context: simContext,
    available_actions: body.available_actions,
    mod_health: body.mod_health,
  }

  return handleIngressRequest(
    db,
    {
      kind: 'chat',
      tenant,
      requestId,
      playerId,
      simId,
      controlEpoch: body.control_epoch,
      captureSessionId: body.capture_session_id,
      captureSequence: body.capture_sequence,
      rawText,
    },
    (claim) =>
      decideEvent(event, {
        ports: (ports ??= defaultPorts(db)),
        tenant,
        deadline,
        ingress: claim,
      }),
    // The intrusive thought is a raw world event like any other: §6 gate 4 paces it above the
    // claim, so a refused thought cannot supersede an in-flight act chain either.
    () => tempoRefusal(event, tenant, (ports ??= defaultPorts(db))),
  )
}

import { db } from '../../../../../../packages/db/index'
import {
  decideEvent,
  defaultPorts,
  gameEventSchema,
  invalidEventResult,
  isNoSimEvent,
  noSimEventResult,
  type DecidePorts,
} from '../../../../lib/decide'
import { handleIngressRequest } from '../../../../lib/ingress'
import { modJson, readModJsonRequest } from '../../../../lib/mod-http'
import { createRequestDeadline } from '../../../../lib/request-deadline'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

let ports: DecidePorts | null = null

export async function POST(req: Request): Promise<Response> {
  const deadline = createRequestDeadline()
  const request = await readModJsonRequest(req)
  if (request instanceof Response) return request
  const { tenant, rawText, body: raw } = request

  const parsed = gameEventSchema.safeParse(raw)
  if (!parsed.success) {
    const result = invalidEventResult(parsed.error)
    return modJson(result.body, result.status, result.provider)
  }
  const event = parsed.data
  if (isNoSimEvent(event)) {
    const result = noSimEventResult(event)
    return modJson(result.body, result.status, result.provider)
  }
  const requestId = event.event_id
  const playerId = event.scope.player_id
  const simId = event.scope.sim_id

  return handleIngressRequest(
    db,
    {
      kind: 'event',
      tenant,
      requestId,
      playerId,
      simId,
      controlEpoch: event.control_epoch,
      captureSessionId: event.capture_session_id,
      captureSequence: event.capture_sequence,
      rawText,
    },
    (claim, recorder) =>
      decideEvent(event, {
        ports: (ports ??= defaultPorts(db)),
        recorder,
        tenant,
        deadline,
        ingress: claim,
      }),
  )
}

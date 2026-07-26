import { db } from '../../../../../../packages/db/index'
import {
  decideEvent,
  defaultPorts,
  gameEventSchema,
  invalidEventResult,
  tempoRefusal,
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
  // A scopeless event has no second path: it fails the one strict envelope above and is refused
  // 400 before any gate, because it is a malformed request rather than something a Sim lived.
  const event = parsed.data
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
    (claim) =>
      decideEvent(event, {
        ports: (ports ??= defaultPorts(db)),
        tenant,
        deadline,
        ingress: claim,
      }),
    // §6 gate 4 sits above the claim: a paced refusal must not supersede the admitted request the
    // Sim's in-flight act chain resumes on.
    () => tempoRefusal(event, tenant, (ports ??= defaultPorts(db))),
  )
}

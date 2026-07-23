import { db } from '../../../../../../../packages/db/index'
import { defaultResumePorts, resumeTurn, toolResultEnvelopeSchema } from '../../../../../lib/agent'
import { modJson, readModJsonRequest } from '../../../../../lib/mod-http'
import { createRequestDeadline } from '../../../../../lib/request-deadline'
import { getRecorder } from '../../../../../lib/runtime'
import { wireUuidSchema } from '../../../../../lib/wire'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const technicalError = (requestId: string, error: unknown): Response => modJson({
  error: {
    code: 'RESULT_PROCESSING_ERROR',
    message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    request_id: requestId,
    retryable: true,
  },
}, 200,
  )

const resultError = (
  requestId: string,
  code: string,
  message: string,
  retryable: boolean,
  detail: Record<string, unknown> = {},
): Response => modJson({
  error: { code, message, request_id: requestId, retryable, ...detail },
}, 200)

const toolsResultBodySchema = toolResultEnvelopeSchema
  .extend({ request_id: wireUuidSchema })
  .refine((body) => Object.keys(body.results).length > 0, 'at least one result is required')

export async function POST(req: Request): Promise<Response> {
  const deadline = createRequestDeadline()
  const request = await readModJsonRequest(req)
  if (request instanceof Response) return request
  const { tenant, body: raw } = request

  const parsed = toolsResultBodySchema.safeParse(raw)
  if (!parsed.success) {
    return modJson({ error: { code: 'INVALID_REQUEST', message: 'invalid tool result envelope',
        },
      }, 400,
    )
  }
  const {
    request_id: requestId,
    control_epoch: controlEpoch,
    results,
    idle_state: idleState,
  } = parsed.data

  let result
  try {
    result = await resumeTurn(requestId,
      { control_epoch: controlEpoch, results, idle_state: idleState },
      {
      ports: defaultResumePorts(db, tenant),
      recorder: getRecorder(),
      tenant,
      deadline,
    },
    )
  } catch (error) {
    return technicalError(requestId, error)
  }

  if (result.kind === 'busy') {
    return resultError(requestId, 'RESULT_BUSY', 'another worker is settling this result', true)
  }
  if (result.kind === 'incomplete') {
    return resultError(
      requestId,
      'RESULT_INCOMPLETE',
      'result dispatch ids do not match the parked turn',
      false,
      { expected_dispatch_ids: result.expected, received_dispatch_ids: result.received,
      },
    )
  }
  if (result.kind === 'invalid') {
    return resultError(
      requestId,
      'RESULT_INVALID',
      'tool result does not match the current contract',
      false,
      { dispatch_id: result.dispatchId, tool_name: result.toolName },
    )
  }
  if (result.kind === 'forbidden') {
    return modJson({
      error: { code: 'NOT_YOUR_SIM', message: 'this dispatch belongs to another account',
        },
    }, 403,
    )
  }
  if (result.kind === 'absent') {
    return resultError(requestId, 'RESULT_ABSENT', 'no parked turn exists for this request', false)
  }

  const outcome = result.outcome

  return modJson(outcome, 200, outcome.provider)
}

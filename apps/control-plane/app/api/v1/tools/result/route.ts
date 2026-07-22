/**
 * POST /v1/tools/result — the second half of the action round-trip.
 *
 * An `act` is dispatched on one request and reported by the game on a LATER one, carrying only a
 * `request_id`. This endpoint is what closes that loop (E3). Without it:
 *
 *   - every `research.tool_call` row stays `status='dispatched', ok=null` forever, so the
 *     dataset can say what the Sim *tried* and never whether it *worked* — the action-success
 *     signal, which is one of the things the whole platform exists to measure;
 *   - the mod's tool loop receives a 404, raises inside the game tick, and abandons the turn;
 *   - the lease taken on the LLM path is never released, so that Sim is wedged at `no_lease`
 *     until the TTL expires on every single decision.
 *
 * It also RESUMES the agent (lib/agent.ts). Recording the result and stopping there ended a
 * multi-step action after one step: the model never learned whether the thing it chose actually
 * happened, so it could neither narrate it nor react to it — an action that came back `gone`
 * looked exactly like one that succeeded.
 *
 * Implements the parked-turn contract in docs/ARCHITECTURE.md §2/§12. Deliberately thin:
 * everything that decides anything is in lib/agent.ts, behind injected ports, because the states worth testing
 * here — a chained tool call, a hallucinated action id from the RESUMED model, a resume counted
 * exactly once — cannot be provoked on demand against a live game and a live provider.
 */
import { db } from '../../../../../../../packages/db/index'
import { z } from 'zod'

import { defaultResumePorts, parkedOwner, resumeTurn } from '../../../../../lib/agent'
import { resolveTenant } from '../../../../../lib/auth'
import { wireUuidSchema } from '../../../../../lib/decide'
import { createRequestDeadline } from '../../../../../lib/request-deadline'
import { getRecorder } from '../../../../../lib/runtime'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

const technicalError = (requestId: string, error: unknown): Response => json({
  error: {
    code: 'RESULT_PROCESSING_ERROR',
    message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    request_id: requestId,
    retryable: true,
  },
}, 200)

const resultError = (
  requestId: string,
  code: string,
  message: string,
  retryable: boolean,
  detail: Record<string, unknown> = {},
): Response => json({
  error: { code, message, request_id: requestId, retryable, ...detail },
}, 200)

const resultMapSchema = z.record(
  wireUuidSchema,
  z.record(z.string(), z.unknown()),
).refine((results) => Object.keys(results).length > 0, 'at least one result is required')

const toolsResultBodySchema = z.strictObject({
  request_id: wireUuidSchema,
  results: resultMapSchema,
})

export async function POST(req: Request): Promise<Response> {
  const deadline = createRequestDeadline()
  // Same rule as /v1/events: tenancy from the verified key, never the body.
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return json(
      { error: { code: 'AUTH_KEY_MISMATCH', message: 'invalid or missing API key' } },
      401,
    )
  }

  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return json({ error: { code: 'INVALID_JSON', message: 'body is not JSON' } }, 400)
  }

  const parsed = toolsResultBodySchema.safeParse(raw)
  if (!parsed.success) {
    return json({ error: { code: 'INVALID_REQUEST', message: 'invalid tool result envelope' } }, 400)
  }
  const { request_id: requestId, results } = parsed.data

  let owner: string | null
  try {
    owner = await parkedOwner(db, requestId)
  } catch (error) {
    return technicalError(requestId, error)
  }
  if (owner !== null && owner !== tenant.userId) {
    return json({ error: { code: 'NOT_YOUR_SIM', message: 'this dispatch belongs to another account' } }, 403)
  }

  // Resume the parked turn: apply the results, let the model react to what actually happened, and
  // either chain another action or narrate. Handles its own lease — RENEWED while the loop
  // continues, RELEASED when the turn ends — because only it knows which of those happened.
  let result
  try {
    result = await resumeTurn(requestId, results, {
      ports: defaultResumePorts(db, tenant),
      recorder: getRecorder(),
      tenant,
      deadline,
    })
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
      { expected_dispatch_ids: result.expected, received_dispatch_ids: result.received },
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
  if (result.kind === 'absent') {
    return resultError(requestId, 'RESULT_ABSENT', 'no parked turn exists for this request', false)
  }

  const outcome = result.outcome
  const receipt = outcome.settlementReceipt

  // The mod's loop continues while `tool_calls` is non-empty, so an empty array ends the turn
  // cleanly — which is what every non-resumed result and every final narration returns.
  return json(
    {
      request_id: requestId,
      reply: outcome.reply,
      provider: outcome.provider,
      tool_calls: outcome.toolCalls,
      decision: outcome.decision,
      settlement_receipt: {
        receipt_id: receipt.receiptId,
        request_id: receipt.requestId,
        result_fingerprint: receipt.resultFingerprint,
        dispatch_ids: receipt.dispatchIds,
      },
    },
    200,
    // The mod reads this to show which provider answered without parsing the body.
    { 'X-Sims4AI-Provider': outcome.provider },
  )
}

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
 * Mirrors the Python server this replaced, which has since been deleted; the behaviour it had to
 * match is recorded in docs/PORTING.md. Deliberately thin: everything that
 * decides anything is in lib/agent.ts, behind injected ports, because the states worth testing
 * here — a chained tool call, a hallucinated action id from the RESUMED model, a resume counted
 * exactly once — cannot be provoked on demand against a live game and a live provider.
 */
import { db } from '../../../../../../../packages/db/index'
import { releaseLease, type Scope } from '../../../../../../../packages/db/index'
import { defaultResumePorts, resumeTurn } from '../../../../../lib/agent'
import { resolveTenant } from '../../../../../lib/auth'
import { recordToolResult } from '../../../../../lib/recording/index'
import { getRecorder, recordPrompts, traceIndex } from '../../../../../lib/runtime'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

interface ToolsResultBody {
  request_id?: unknown
  results?: unknown
}

export async function POST(req: Request): Promise<Response> {
  // Same rule as /v1/events: tenancy from the verified key, never the body.
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return json(
      { error: { code: 'AUTH_TOKEN_MISMATCH', message: 'invalid or missing API key' } },
      401,
    )
  }

  let raw: ToolsResultBody
  try {
    raw = (await req.json()) as ToolsResultBody
  } catch {
    return json({ error: { code: 'INVALID_JSON', message: 'body is not JSON' } }, 400)
  }

  const requestId = typeof raw.request_id === 'string' ? raw.request_id : ''
  const results =
    typeof raw.results === 'object' && raw.results !== null
      ? (raw.results as Record<string, unknown>)
      : {}

  if (requestId === '') {
    return json({ error: { code: 'INVALID_REQUEST', message: 'request_id is required' } }, 400)
  }

  // Recorded for BOTH paths, and before anything can bail out. A drive-layer act parks no
  // resumable state, so gating this on "was something parked" would silently discard the
  // outcome of the majority of actions.
  //
  // It also runs BEFORE the resume, and the order matters: `recordToolResult` reads the trace
  // index for the args and the start time this dispatch was registered with, and a resume that
  // chains re-registers that entry with the NEXT hop's calls (E3).
  //
  // `recordToolResult` resolves the scope from the trace index rather than from the body — the
  // body carries no scope, and trusting one would reintroduce the tenancy hole F3 closes.
  const entry = traceIndex.get(requestId)
  recordToolResult(getRecorder(), traceIndex, requestId, results)

  // Resume the parked turn: apply the results, let the model react to what actually happened, and
  // either chain another action or narrate. Handles its own lease — RENEWED while the loop
  // continues, RELEASED when the turn ends — because only it knows which of those happened.
  const outcome = await resumeTurn(requestId, results, {
    ports: defaultResumePorts(db, tenant),
    recorder: getRecorder(),
    traceIndex,
    recordPrompts,
  })

  // Nothing was parked: a deterministic drive-layer act, or a duplicate result whose turn another
  // request already took. Release the lease as before, keyed off the index so an unknown or
  // expired request_id cannot release some OTHER Sim's lease.
  if (!outcome.resumed && entry !== null) {
    const scope: Scope = [entry.playerId, entry.simId]
    try {
      await releaseLease(db, scope, requestId)
    } catch (e) {
      // A failure here costs one lease TTL of latency for this Sim, not correctness — the lease
      // expires on its own. Never let it turn into a failed response: the mod raises inside the
      // game tick on any non-2xx.
      console.error('[tools/result] failed to release lease', e)
    }
  }

  // The mod's loop continues while `tool_calls` is non-empty, so an empty array ends the turn
  // cleanly — which is what every non-resumed result and every final narration returns.
  return json(
    {
      request_id: requestId,
      reply: outcome.reply,
      provider: outcome.provider,
      tool_calls: outcome.toolCalls,
      decision: outcome.decision,
    },
    200,
    // The mod reads this to show which provider answered without parsing the body.
    { 'X-Sims4AI-Provider': outcome.provider },
  )
}

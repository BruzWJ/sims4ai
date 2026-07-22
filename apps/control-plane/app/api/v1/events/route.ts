/**
 * POST /v1/events — the autonomy endpoint the in-game mod calls on every game event.
 *
 * Deliberately thin. Everything that decides anything lives in `lib/decide.ts`, which takes its
 * database and its provider as injected ports; this file owns only what is genuinely HTTP:
 * authenticating the caller, reading the body, and turning a decision into a response.
 *
 * That split is not tidiness. Outcomes such as `fast_forward` versus a genuine `noop` and
 * `rejected_action` versus `noop` cannot be provoked on demand against a live game and provider,
 * so the logic has to be reachable from a test that supplies neither. Configuration state stays
 * in the control plane; every inert roster outcome is the same coarse wire `noop`.
 *
 * The wire protocol is fixed: the mod runs inside The Sims 4's Python 3.7 sandbox and cannot be
 * redeployed on our schedule. Request and response shapes are in lib/decide.ts.
 */
import { db } from '../../../../../../packages/db/index'
import { resolveTenant } from '../../../../lib/auth'
import {
  decideEvent,
  defaultPorts,
  gameEventSchema,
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

/** Reads the request body and writes to the database on every call; nothing here is static. */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/* ─── process-lifetime singletons ──────────────────────────────────────────── */

/**
 * Built once and reused because the ports are stateless adapters over the shared database.
 */
let ports: DecidePorts | null = null



/* ─── the handler ──────────────────────────────────────────────────────────── */

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

export async function POST(req: Request): Promise<Response> {
  const deadline = createRequestDeadline()
  // Tenancy is derived from the VERIFIED KEY and never from the body — see lib/auth.ts. `null`
  // means the key was absent, invalid, or could not be checked, and every one of those is a 401:
  // falling back to an anonymous tenant would turn a verification outage into open access to
  // every other tenant's Sims.
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return json(
      { error: { code: 'AUTH_KEY_MISMATCH', message: 'invalid or missing API key' } },
      401,
    )
  }

  let rawText: string
  let raw: unknown
  try {
    rawText = await req.text()
    raw = JSON.parse(rawText) as unknown
  } catch {
    return json({ error: { code: 'INVALID_JSON', message: 'body is not JSON' } }, 400)
  }

  ports ??= defaultPorts(db)
  // Deliberately NOT awaited (B1/B2). `started` is module-scoped and never reset, so awaiting it
  // here awaited on EVERY request, not just the first — routing the whole decision path through
  // `PostgresSink.connect()`, which writes `INSERT INTO research.session`. A lock on that
  // research-only table (a migration, a VACUUM FULL) would then hang every event indefinitely
  // while the sim.* ledger sat perfectly available: a stall confined to recording becoming a
  // total autonomy outage. The bounded queue already handles emits that arrive before the writer
  // exists — they accumulate and then drop, counted. Losing the first few records is the
  // documented degradation; losing every decision is not.

  const parsed = gameEventSchema.safeParse(raw)
  if (!parsed.success) {
    const result = await decideEvent(raw, {
      ports,
      recorder: getRecorder(),
      tenant,
      deadline,
    })
    return json(
      result.body,
      result.status,
      result.provider === null ? {} : { 'X-Sims4AI-Provider': result.provider },
    )
  }
  const event = parsed.data
  const requestId = event.event_id
  const playerId = event.scope.player_id
  const simId = event.scope.sim_id

  let ingress: Awaited<ReturnType<typeof claimIngressRequest>>
  try {
    ingress = await claimIngressRequest(
      db, 'event', tenant.userId, requestId, playerId, simId, rawText,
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

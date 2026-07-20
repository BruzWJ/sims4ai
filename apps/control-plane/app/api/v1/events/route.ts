/**
 * POST /v1/events — the autonomy endpoint the in-game mod calls on every game event.
 *
 * Deliberately thin. Everything that decides anything lives in `lib/decide.ts`, which takes its
 * database and its provider as injected ports; this file owns only what is genuinely HTTP:
 * authenticating the caller, reading the body, and turning a decision into a response.
 *
 * That split is not tidiness. The outcomes this endpoint exists to distinguish — `fast_forward`
 * vs a genuine `noop`, `rejected_action` vs `noop`, `unconfigured` vs `disabled` — cannot be
 * provoked on demand against a live game and a live provider, so the logic has to be reachable
 * from a test that supplies neither.
 *
 * The wire protocol is fixed: the mod runs inside The Sims 4's Python 3.7 sandbox and cannot be
 * redeployed on our schedule. Request and response shapes are in lib/decide.ts.
 */
import { db } from '../../../../../../packages/db/index'
import { resolveTenant } from '../../../../lib/auth'
import { decideEvent, defaultPorts, type DecidePorts } from '../../../../lib/decide'
import { getRecorder, recordPrompts, traceIndex } from '../../../../lib/runtime'

/** Reads the request body and writes to the database on every call; nothing here is static. */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/* ─── process-lifetime singletons ──────────────────────────────────────────── */

/**
 * Built once and reused, because both hold state that is worthless if it is rebuilt per request:
 * the recorder owns a background writer task and a bounded queue, and the trace index is what
 * correlates a deferred tool result back to the decision that dispatched it (E3) — an act is
 * dispatched on one request and reported by the game on a LATER one.
 *
 * Lazily, not at module scope: Next evaluates route modules during the build, where there is no
 * database to connect to and no reason to start a writer.
 */
let ports: DecidePorts | null = null



/* ─── the handler ──────────────────────────────────────────────────────────── */

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

export async function POST(req: Request): Promise<Response> {
  // Tenancy is derived from the VERIFIED KEY and never from the body — see lib/auth.ts. `null`
  // means the key was absent, invalid, or could not be checked, and every one of those is a 401:
  // falling back to an anonymous tenant would turn a verification outage into open access to
  // every other tenant's Sims.
  const tenant = await resolveTenant(req)
  if (tenant === null) {
    return json(
      { error: { code: 'AUTH_TOKEN_MISMATCH', message: 'invalid or missing API key' } },
      401,
    )
  }

  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return json({ error: { code: 'INVALID_JSON', message: 'body is not JSON' } }, 400)
  }

  const recorderInstance = getRecorder()
  ports ??= defaultPorts(db)
  // Deliberately NOT awaited (B1/B2). `started` is module-scoped and never reset, so awaiting it
  // here awaited on EVERY request, not just the first — routing the whole decision path through
  // `PostgresSink.connect()`, which writes `INSERT INTO research.session`. A lock on that
  // research-only table (a migration, a VACUUM FULL) would then hang every event indefinitely
  // while the sim.* ledger sat perfectly available: a stall confined to recording becoming a
  // total autonomy outage. The bounded queue already handles emits that arrive before the writer
  // exists — they accumulate and then drop, counted. Losing the first few records is the
  // documented degradation; losing every decision is not.

  const result = await decideEvent(raw, {
    ports,
    recorder: recorderInstance,
    traceIndex,
    tenant,
    recordPrompts,
  })

  // The mod reads this header to show which provider answered without parsing the body.
  return json(
    result.body,
    result.status,
    result.provider === null ? {} : { 'X-Sims4AI-Provider': result.provider },
  )
}

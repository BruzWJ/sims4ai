/**
 * GET /v1/health — liveness. The ONLY unauthenticated endpoint.
 *
 * The mod exempts this path from its auth header (see http_client.py `if path != "/v1/health"`)
 * and uses it to tell "server is down" apart from "server rejected me", which are very different
 * things to show a player.
 */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const startedAt = Date.now()

export function GET(): Response {
  return Response.json({
    ok: true,
    version: process.env.SIMS4AI_CODE_VERSION ?? 'dev',
    uptime_s: Math.round((Date.now() - startedAt) / 100) / 10,
  })
}

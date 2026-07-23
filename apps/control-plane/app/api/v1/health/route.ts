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

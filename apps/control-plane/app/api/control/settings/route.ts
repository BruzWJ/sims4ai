/**
 * Per-user settings, including the provider credential.
 *
 * This exists because without it a Sim can never make a model call: `providerCredential()`
 * reads `sim.user_setting`, and until this route nothing anywhere wrote that row. A user could
 * configure a model, press Start, and every decision would fail for want of a key.
 *
 * Human-authenticated (better-auth session), NOT the mod's API key: this is control-plane
 * surface, and the mod has no business writing credentials.
 */
import { sql } from 'drizzle-orm'

import { db } from '../../../../../../packages/db/index'
import { getSessionUser } from '../../../../lib/better-auth'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const SECRET_KEYS = new Set(['OPENROUTER_API_KEY'])



export async function GET(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) return Response.json({ error: 'not signed in' }, { status: 401 })

  const rows = await db.execute(sql`
    SELECT key, is_secret, value FROM sim.user_setting WHERE user_id = ${userId}`)
  // Secrets are reported as present/absent, never echoed. A settings page that renders the key
  // back into an input is a key that leaks through screenshots, logs and browser history.
  const settings = (rows as unknown as {
    key: string
    is_secret: boolean
    value: string | null
  }[]).map((r) => ({
    key: r.key,
    isSecret: r.is_secret,
    value: r.is_secret ? null : r.value,
    configured: r.value !== null && r.value !== '',
  }))
  return Response.json({ settings })
}

export async function POST(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) return Response.json({ error: 'not signed in' }, { status: 401 })

  let body: { key?: unknown; value?: unknown }
  try {
    body = (await req.json()) as typeof body
  } catch {
    return Response.json({ error: 'body is not JSON' }, { status: 400 })
  }
  const key = typeof body.key === 'string' ? body.key : ''
  const value = typeof body.value === 'string' ? body.value : null
  if (key === '') return Response.json({ error: 'key is required' }, { status: 400 })

  await db.execute(sql`
    INSERT INTO sim.user_setting (user_id, key, value, is_secret)
    VALUES (${userId}, ${key}, ${value}, ${SECRET_KEYS.has(key)})
    ON CONFLICT (user_id, key) DO UPDATE
      SET value = EXCLUDED.value, is_secret = EXCLUDED.is_secret, updated_at = now()`)

  return Response.json({ ok: true, key, configured: value !== null && value !== '' })
}

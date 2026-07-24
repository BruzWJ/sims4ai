/**
 * Per-user settings, including the provider credential.
 *
 * This exists because without it a Sim can never make a model call: `providerCredential()`
 * reads `user_setting`, and until this route nothing anywhere wrote that row. A user could
 * configure a model, press Start, and every decision would fail for want of a key.
 *
 * Human-authenticated (better-auth session), NOT the mod's API key: this is control-plane
 * surface, and the mod has no business writing credentials.
 */
import { sql } from 'drizzle-orm'
import { z } from 'zod'

import { db } from '../../../../../../packages/db/index'
import { getSessionUser } from '../../../../lib/better-auth'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const providerCredentialSchema = z.strictObject({
  key: z.literal('OPENROUTER_API_KEY'),
  value: z.string().min(1).refine((value) => value === value.trim()),
})

export async function GET(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) return Response.json({ error: 'not signed in' }, { status: 401 })

  const rows = await db.execute(sql`
    SELECT key FROM user_setting
    WHERE user_id = ${userId}
      AND key = 'OPENROUTER_API_KEY'
      AND value IS NOT NULL`)
  // A credential is reported only as present. Its value never crosses this response boundary.
  const settings = (rows as unknown as { key: string }[]).map((row) => ({
    key: row.key,
    configured: true as const,
  }))
  return Response.json({ settings })
}

export async function POST(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) return Response.json({ error: 'not signed in' }, { status: 401 })

  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return Response.json({ error: 'body is not JSON' }, { status: 400 })
  }
  const parsed = providerCredentialSchema.safeParse(raw)
  if (!parsed.success) {
    return Response.json({ error: 'invalid provider credential' }, { status: 400 })
  }
  const { key, value } = parsed.data

  // One purpose per table: `user_setting` holds the value and nothing about it. There is no
  // `is_secret` flag because every row here is one, and no `updated_at` because nothing reads it.
  await db.execute(sql`
    INSERT INTO user_setting (user_id, key, value)
    VALUES (${userId}, ${key}, ${value})
    ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value`)

  return Response.json({ key, configured: true })
}

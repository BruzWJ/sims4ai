import { resolveTenant, type Tenant } from './auth'

const authError = {
  error: { code: 'AUTH_KEY_MISMATCH', message: 'invalid or missing API key' },
}

export function modJson(
  body: unknown,
  status: number,
  provider: string | null = null,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(provider === null ? {} : { 'X-Sims4AI-Provider': provider }),
    },
  })
}

export async function authenticateModRequest(req: Request): Promise<Tenant | Response> {
  return await resolveTenant(req) ?? modJson(authError, 401)
}

export async function readModJsonRequest(req: Request): Promise<Response | {
  tenant: Tenant
  rawText: string
  body: unknown
}> {
  const tenant = await authenticateModRequest(req)
  if (tenant instanceof Response) return tenant
  try {
    const rawText = await req.text()
    return { tenant, rawText, body: JSON.parse(rawText) as unknown }
  } catch {
    return modJson({ error: { code: 'INVALID_JSON', message: 'body is not JSON' } }, 400)
  }
}

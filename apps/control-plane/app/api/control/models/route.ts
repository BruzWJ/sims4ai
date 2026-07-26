/** OpenRouter's account-filtered model catalog for the per-Sim model picker. */
import { db } from '../../../../../../packages/db/index'
import { providerCredential } from '../../../../lib/auth'
import { getSessionUser } from '../../../../lib/better-auth'
import { fail, notSignedIn } from '../../../../lib/control-api'
import {
  fetchOpenRouterModels,
  OpenRouterCatalogError,
  type OpenRouterCatalogErrorCode,
} from '../../../../lib/openrouter-models'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

// The catalog is per-account and short-lived; a shared cache must never hold one tenant's
// answer, and a stale refusal must never outlive the key that fixed it.
const responseHeaders = { 'cache-control': 'private, no-store' }

const catalogFail = (
  status: number, code: string, message: string, hint: string,
): Response => fail(status, code, message, { hint, headers: responseHeaders })

export async function GET(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) return notSignedIn(responseHeaders)

  const apiKey = (await providerCredential(db, { userId }))?.trim() ?? ''
  if (apiKey === '') {
    return catalogFail(
      409, 'OPENROUTER_NOT_CONFIGURED',
      'Configure an OpenRouter API key first.', 'Save one in Settings, then retry.',
    )
  }

  try {
    return Response.json(
      { models: await fetchOpenRouterModels(apiKey) }, { headers: responseHeaders },
    )
  } catch (error) {
    const code = error instanceof OpenRouterCatalogError ? error.code : 'UNAVAILABLE'
    console.error('[models] OpenRouter catalog failed', code)
    return catalogError(code)
  }
}

function catalogError(code: OpenRouterCatalogErrorCode): Response {
  if (code === 'KEY_REJECTED') {
    return catalogFail(
      502, 'OPENROUTER_KEY_REJECTED',
      'OpenRouter rejected the saved API key.', 'Replace it in Settings, then retry.',
    )
  }
  if (code === 'TIMEOUT') {
    return catalogFail(
      504, 'OPENROUTER_TIMEOUT',
      'OpenRouter took too long to return its model catalog.', 'Retry in a moment.',
    )
  }
  return catalogFail(
    502, 'OPENROUTER_CATALOG_UNAVAILABLE',
    'Could not load the OpenRouter model catalog.', 'Retry in a moment.',
  )
}

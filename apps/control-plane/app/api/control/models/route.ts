/** OpenRouter's account-filtered model catalog for the per-Sim model picker. */
import { db } from '../../../../../../packages/db/index'
import { providerCredential } from '../../../../lib/auth'
import { getSessionUser } from '../../../../lib/better-auth'
import {
  fetchOpenRouterModels,
  OpenRouterCatalogError,
  type OpenRouterCatalogErrorCode,
} from '../../../../lib/openrouter-models'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const responseHeaders = { 'cache-control': 'private, no-store' }

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: responseHeaders })

export async function GET(req: Request): Promise<Response> {
  const userId = await getSessionUser(req)
  if (userId === null) {
    return json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in first.' } }, 401)
  }

  const apiKey = (await providerCredential(db, { userId }))?.trim() ?? ''
  if (apiKey === '') {
    return json(
      {
        error: {
          code: 'OPENROUTER_NOT_CONFIGURED',
          message: 'Configure an OpenRouter API key first.',
          hint: 'Save one in Settings, then retry.',
        },
      },
      409,
    )
  }

  try {
    return json({ models: await fetchOpenRouterModels(apiKey) })
  } catch (error) {
    const code = error instanceof OpenRouterCatalogError ? error.code : 'UNAVAILABLE'
    console.error('[models] OpenRouter catalog failed', code)
    return catalogError(code)
  }
}

function catalogError(code: OpenRouterCatalogErrorCode): Response {
  if (code === 'KEY_REJECTED') {
    return json(
      {
        error: {
          code: 'OPENROUTER_KEY_REJECTED',
          message: 'OpenRouter rejected the saved API key.',
          hint: 'Replace it in Settings, then retry.',
        },
      },
      502,
    )
  }
  if (code === 'TIMEOUT') {
    return json(
      {
        error: {
          code: 'OPENROUTER_TIMEOUT',
          message: 'OpenRouter took too long to return its model catalog.',
          hint: 'Retry in a moment.',
        },
      },
      504,
    )
  }

  return json(
    {
      error: {
        code: 'OPENROUTER_CATALOG_UNAVAILABLE',
        message: 'Could not load the OpenRouter model catalog.',
        hint: 'Retry in a moment.',
      },
    },
    502,
  )
}

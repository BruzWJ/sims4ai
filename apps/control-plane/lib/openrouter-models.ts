/** The small, browser-safe slice of OpenRouter's model catalog used by the picker. */
export interface OpenRouterModelOption {
  id: string
  name: string
}

export type OpenRouterCatalogErrorCode =
  | 'KEY_REJECTED'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'INVALID_RESPONSE'

export class OpenRouterCatalogError extends Error {
  constructor(readonly code: OpenRouterCatalogErrorCode) {
    super(code)
    this.name = 'OpenRouterCatalogError'
  }
}

interface CatalogOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

const CATALOG_URL = 'https://openrouter.ai/api/v1/models/user'
const DEFAULT_TIMEOUT_MS = 10_000

/**
 * Fetch the catalog through the account's key so OpenRouter applies its provider, privacy and
 * guardrail settings. The key is used only in this server-side request and never appears in the
 * returned DTO or in an error message.
 */
export async function fetchOpenRouterModels(
  apiKey: string,
  options: CatalogOptions = {},
): Promise<OpenRouterModelOption[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS)

  try {
    const response = await (options.fetchImpl ?? fetch)(CATALOG_URL, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      cache: 'no-store',
      signal: controller.signal,
    })

    if (response.status === 401 || response.status === 403) {
      throw new OpenRouterCatalogError('KEY_REJECTED')
    }
    if (!response.ok) throw new OpenRouterCatalogError('UNAVAILABLE')

    let body: unknown
    try {
      body = await response.json()
    } catch {
      throw new OpenRouterCatalogError(
        controller.signal.aborted ? 'TIMEOUT' : 'INVALID_RESPONSE',
      )
    }

    return parseOpenRouterModels(body)
  } catch (error) {
    if (error instanceof OpenRouterCatalogError) throw error
    throw new OpenRouterCatalogError(controller.signal.aborted ? 'TIMEOUT' : 'UNAVAILABLE')
  } finally {
    clearTimeout(timer)
  }
}

/** Validate and normalize the untrusted upstream response before it crosses into the browser. */
export function parseOpenRouterModels(body: unknown): OpenRouterModelOption[] {
  const root = asRecord(body)
  if (root === null || !Array.isArray(root['data'])) {
    throw new OpenRouterCatalogError('INVALID_RESPONSE')
  }

  const models = new Map<string, OpenRouterModelOption>()
  for (const value of root['data']) {
    const model = asRecord(value)
    if (model === null) continue

    const id = text(model['id'])
    if (id === null || models.has(id)) continue

    const architecture = asRecord(model['architecture'])
    const supportedParameters = stringList(model['supported_parameters'])
    const inputModalities = stringList(architecture?.['input_modalities'])
    const outputModalities = stringList(architecture?.['output_modalities'])

    // Sim decisions rely on text prompts, text replies and tool calls. Hiding incompatible models
    // prevents a selection that looks valid here but fails on the first ordinary game event.
    if (
      !supportedParameters.includes('tools') ||
      !inputModalities.includes('text') ||
      !outputModalities.includes('text')
    ) {
      continue
    }

    models.set(id, {
      id,
      name: text(model['name']) ?? id,
    })
  }

  return [...models.values()].sort(
    (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
  )
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map(text).filter((item): item is string => item !== null))]
}

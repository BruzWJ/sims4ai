import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  providerCredential: vi.fn(),
  fetchOpenRouterModels: vi.fn(),
}))

vi.mock('../better-auth', () => ({ getSessionUser: mocks.getSessionUser }))
vi.mock('../auth', () => ({ providerCredential: mocks.providerCredential }))
vi.mock('../../../../packages/db/index', () => ({ db: {} }))
vi.mock('../openrouter-models', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../openrouter-models')>()
  return { ...actual, fetchOpenRouterModels: mocks.fetchOpenRouterModels }
})

import { GET } from '../../app/api/control/models/route'
import { OpenRouterCatalogError } from '../openrouter-models'

const request = () => new Request('http://localhost/api/control/models')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSessionUser.mockResolvedValue('user-1')
  mocks.providerCredential.mockResolvedValue('server-secret')
  mocks.fetchOpenRouterModels.mockResolvedValue([
    {
      id: 'openai/gpt',
      name: 'GPT',
    },
  ])
})

describe('GET /api/control/models', () => {
  it('requires the human session and never attempts a credential lookup anonymously', async () => {
    mocks.getSessionUser.mockResolvedValue(null)
    const response = await GET(request())

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(mocks.providerCredential).not.toHaveBeenCalled()
  })

  it('explains when the account has no OpenRouter key', async () => {
    mocks.providerCredential.mockResolvedValue(null)
    const response = await GET(request())

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'OPENROUTER_NOT_CONFIGURED' },
    })
    expect(mocks.fetchOpenRouterModels).not.toHaveBeenCalled()
  })

  it('returns only the catalog DTO and keeps the response private', async () => {
    const response = await GET(request())

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(mocks.fetchOpenRouterModels).toHaveBeenCalledWith('server-secret')
    expect(JSON.stringify(await response.json())).not.toContain('server-secret')
  })

  it.each([
    ['KEY_REJECTED', 502, 'OPENROUTER_KEY_REJECTED'],
    ['TIMEOUT', 504, 'OPENROUTER_TIMEOUT'],
    ['INVALID_RESPONSE', 502, 'OPENROUTER_CATALOG_UNAVAILABLE'],
  ] as const)('maps %s to a safe response', async (code, status, publicCode) => {
    mocks.fetchOpenRouterModels.mockRejectedValue(new OpenRouterCatalogError(code))
    const response = await GET(request())

    expect(response.status).toBe(status)
    await expect(response.json()).resolves.toMatchObject({ error: { code: publicCode } })
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  execute: vi.fn(),
}))

vi.mock('../better-auth', () => ({ getSessionUser: mocks.getSessionUser }))
vi.mock('../../../../packages/db/index', () => ({ db: { execute: mocks.execute } }))

import { GET, POST } from '../../app/api/control/settings/route'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSessionUser.mockResolvedValue('user-1')
  mocks.execute.mockResolvedValue([])
})

describe('/api/control/settings provider credentials', () => {
  it('reports only credential presence and never echoes its value', async () => {
    mocks.execute.mockResolvedValue([
      { key: 'OPENROUTER_API_KEY' },
    ])

    const response = await GET(new Request('http://localhost/api/control/settings'))

    expect(response.status).toBe(200)
    const body = await response.json() as { settings: unknown[] }
    expect(body.settings).toEqual([{
      key: 'OPENROUTER_API_KEY', configured: true,
    }])
    expect(JSON.stringify(body)).not.toContain('server-secret')
  })

  it.each([
    { key: 'ATTACKER_KEY', value: 'leak-me' },
    { key: 'OPENROUTER_API_KEY', value: '' },
    { key: 'OPENROUTER_API_KEY', value: '   ' },
    { key: 'OPENROUTER_API_KEY', value: ' server-secret ' },
    { key: 'OPENROUTER_API_KEY', value: 'server-secret', isSecret: true },
  ])('rejects every noncanonical credential request before touching the database', async (body) => {
    const response = await POST(new Request('http://localhost/api/control/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))

    expect(response.status).toBe(400)
    expect(mocks.execute).not.toHaveBeenCalled()
  })

  it('accepts the one supported provider credential without returning its value', async () => {
    const response = await POST(new Request('http://localhost/api/control/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'OPENROUTER_API_KEY', value: 'server-secret' }),
    }))

    expect(response.status).toBe(200)
    expect(mocks.execute).toHaveBeenCalledOnce()
    expect(await response.json()).toEqual({ key: 'OPENROUTER_API_KEY', configured: true })
  })
})

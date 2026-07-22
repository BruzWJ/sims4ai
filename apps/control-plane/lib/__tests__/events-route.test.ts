import { beforeEach, describe, expect, it, vi } from 'vitest'

import { GAME_EVENT } from './game-event.fixture'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  defaultPorts: vi.fn(),
  claimIngressRequest: vi.fn(),
  finishIngress: vi.fn(),
  failIngress: vi.fn(),
  ingressClaimError: vi.fn(),
  responseFromIngress: vi.fn(),
}))

vi.mock('../auth', () => ({ resolveTenant: mocks.resolveTenant }))
vi.mock('../decide', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../decide')>()
  return { ...actual, defaultPorts: mocks.defaultPorts }
})
vi.mock('../runtime', () => ({ getRecorder: () => ({ enabled: false }) }))
vi.mock('../ingress', () => ({
  claimIngressRequest: mocks.claimIngressRequest,
  finishIngress: mocks.finishIngress,
  failIngress: mocks.failIngress,
  ingressClaimError: mocks.ingressClaimError,
  responseFromIngress: mocks.responseFromIngress,
}))

import { POST } from '../../app/api/v1/events/route'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveTenant.mockResolvedValue({ userId: 'user-1' })
  mocks.defaultPorts.mockReturnValue({
    verifyOwnership: async () => ({ ok: true }),
    getSim: async () => null,
  })
  mocks.claimIngressRequest.mockResolvedValue({
    kind: 'claimed',
    claim: {
      kind: 'event', userId: 'user-1', playerId: 'player-00000000000000000000000000000001', simId: '1',
      requestId: '00000000-0000-4000-8000-000000000401', requestHash: 'hash', token: 'token', receivedAt: 1,
    },
  })
  mocks.finishIngress.mockImplementation(async (_db, _claim, result) =>
    Response.json(result.body, { status: result.status }))
  mocks.responseFromIngress.mockImplementation((response) => new Response(response.responseText, {
    status: response.status,
    headers: {
      'content-type': 'application/json',
      ...(response.provider === null ? {} : { 'X-Sims4AI-Provider': response.provider }),
    },
  }))
})

describe('POST /v1/events current mod contract', () => {
  it('accepts the exact current payload', async () => {
    const response = await POST(new Request('http://localhost/api/v1/events', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body: JSON.stringify(GAME_EVENT),
    }))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      request_id: '00000000-0000-4000-8000-000000000401',
      decision: 'noop',
      tool_calls: [],
    })
  })

  it('returns the exact committed response on retry without entering decision finalization', async () => {
    const responseText = '{"request_id":"00000000-0000-4000-8000-000000000401", "decision":"act", "tool_calls":[]}'
    mocks.claimIngressRequest.mockResolvedValue({
      kind: 'replay', response: { responseText, status: 200, provider: 'openrouter' },
    })

    const response = await POST(new Request('http://localhost/api/v1/events', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body: JSON.stringify(GAME_EVENT),
    }))

    expect(await response.text()).toBe(responseText)
    expect(response.headers.get('X-Sims4AI-Provider')).toBe('openrouter')
    expect(mocks.finishIngress).not.toHaveBeenCalled()
  })

  it.each([
    { player_id: ' player-00000000000000000000000000000001', sim_id: '1' },
    { player_id: 'player-00000000000000000000000000000001', sim_id: '1 ' },
    { player_id: '0', sim_id: '1' },
    { player_id: 'player-00000000000000000000000000000001', sim_id: '0' },
    { player_id: 1, sim_id: '1' },
  ])('rejects a noncanonical identity before claiming ingress: %o', async (scope) => {
    const response = await POST(new Request('http://localhost/api/v1/events', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body: JSON.stringify({ ...GAME_EVENT, scope }),
    }))

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_EVENT' } })
    expect(mocks.claimIngressRequest).not.toHaveBeenCalled()
  })
})

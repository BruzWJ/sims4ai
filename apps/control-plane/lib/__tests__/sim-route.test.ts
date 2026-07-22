import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  verifyOwnership: vi.fn(),
  getSim: vi.fn(),
  configureSim: vi.fn(),
  setSimStatus: vi.fn(),
}))

vi.mock('../better-auth', () => ({ getSessionUser: mocks.getSessionUser }))
vi.mock('../auth', () => ({ verifyOwnership: mocks.verifyOwnership }))
vi.mock('../control', () => ({
  getSim: mocks.getSim,
  configureSim: mocks.configureSim,
  setSimStatus: mocks.setSimStatus,
}))
vi.mock('../../../../packages/db/index', () => ({ db: { kind: 'test-db' } }))

import { PATCH, POST } from '../../app/api/control/sims/[playerId]/[simId]/route'

const scope = { playerId: 'player-1', simId: 'sim-1' }
const context = () => ({ params: Promise.resolve(scope) })
const current = {
  userId: 'user-1',
  ...scope,
  status: 'paused',
  model: 'model-a',
}

const request = (method: 'PATCH' | 'POST', body: unknown) => new Request(
  'http://localhost/api/control/sims/player-1/sim-1',
  {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  },
)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSessionUser.mockResolvedValue('user-1')
  mocks.verifyOwnership.mockResolvedValue({ ok: true })
  mocks.getSim.mockResolvedValue(current)
  mocks.configureSim.mockResolvedValue(current)
  mocks.setSimStatus.mockResolvedValue({ ...current, status: 'enabled' })
})

describe('/api/control/sims/[playerId]/[simId] exact method contracts', () => {
  it('PATCH preserves canonical fields and surfaces storage conflicts', async () => {
    const response = await PATCH(request('PATCH', {
      model: 'model-b',
      provider: 'openrouter',
      budgetUsd: '12.5000',
    }), context())

    expect(response.status).toBe(200)
    expect(mocks.configureSim).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      scope,
      { model: 'model-b', provider: 'openrouter', budgetUsd: '12.5000' },
    )
    mocks.configureSim.mockResolvedValue(null)
    const conflict = await PATCH(request('PATCH', { model: null, budgetUsd: '9' }), context())
    expect(conflict.status).toBe(409)
    await expect(conflict.json()).resolves.toEqual({
      error: 'stop the Sim before removing its model',
    })
    expect(mocks.configureSim).toHaveBeenCalledWith(
      expect.anything(), 'user-1', scope, { model: null, budgetUsd: '9' },
    )
  })

  it.each([
    { budgetUsd: 12.5 },
    { budgetUsd: '' },
    { budgetUsd: ' 12.5 ' },
    { model: ' model-b ' },
    {},
  ])('PATCH rejects noncanonical configuration instead of coercing it', async (body) => {
    const response = await PATCH(request('PATCH', body), context())

    expect(response.status).toBe(400)
    expect(mocks.configureSim).not.toHaveBeenCalled()
    expect(mocks.setSimStatus).not.toHaveBeenCalled()
  })

  it.each([
    { model: 'model-b' },
    { budgetUsd: '5.0000' },
    { action: 'start', model: 'model-b' },
    {},
  ])('POST rejects configuration and mixed bodies instead of routing them through PATCH', async (body) => {
    const response = await POST(request('POST', body), context())

    expect(response.status).toBe(400)
    expect(mocks.configureSim).not.toHaveBeenCalled()
    expect(mocks.setSimStatus).not.toHaveBeenCalled()
  })

  it('POST accepts only run control and changes status through the authenticated scope', async () => {
    const response = await POST(request('POST', { action: 'start' }), context())

    expect(response.status).toBe(200)
    expect(mocks.setSimStatus).toHaveBeenCalledWith(
      expect.anything(), 'user-1', scope, 'enabled',
    )
    expect(mocks.configureSim).not.toHaveBeenCalled()
  })
})

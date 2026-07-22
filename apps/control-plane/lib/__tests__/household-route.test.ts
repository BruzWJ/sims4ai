import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  claimOwnership: vi.fn(),
  registerSim: vi.fn(),
  transaction: vi.fn(),
}))

vi.mock('../auth', () => ({
  resolveTenant: mocks.resolveTenant,
  claimOwnership: mocks.claimOwnership,
}))
vi.mock('../control', () => ({ registerSim: mocks.registerSim }))
vi.mock('../../../../packages/db/index', () => ({
  db: { transaction: mocks.transaction },
}))

import { POST } from '../../app/api/v1/household/route'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveTenant.mockResolvedValue({ userId: 'owner-1' })
  mocks.claimOwnership.mockResolvedValue({ ok: true })
  mocks.registerSim.mockResolvedValue({ status: 'unconfigured', model: null })
  mocks.transaction.mockImplementation(async (run: (tx: object) => Promise<unknown>) => run({}))
})

const validBody = {
  player_id: 'player-00000000000000000000000000000001',
  household_id: '42',
  household_name: 'Goth',
  sims: [{ sim_id: '1', sim_name: 'Bella' }],
}

const request = (body: unknown = validBody) => new Request('http://localhost/api/v1/household', {
  method: 'POST',
  headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('POST /v1/household identity boundary', () => {
  it.each(['', '   ', '0', ' 0 ', 123])(
    'rejects reserved player identity %j before any ownership or config mutation',
    async (playerId) => {
      const response = await POST(request({ ...validBody, player_id: playerId }))

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
      expect(mocks.claimOwnership).not.toHaveBeenCalled()
      expect(mocks.transaction).not.toHaveBeenCalled()
      expect(mocks.registerSim).not.toHaveBeenCalled()
    },
  )

  it.each([
    { ...validBody, sims: [{ sim_id: 123, sim_name: 'Bella' }] },
    { ...validBody, sims: [{ sim_id: '1' }] },
    { ...validBody, sims: [] },
    { ...validBody, sims: [validBody.sims[0], validBody.sims[0]] },
    { ...validBody, sims: Array.from({ length: 65 }, (_, i) => ({ sim_id: `sim-${i}`, sim_name: null })) },
    { ...validBody, household_id: 'house-1' },
    { ...validBody, household_id: '0' },
    { ...validBody, household_id: 42 },
    { ...validBody, ignored: true },
  ])('rejects malformed rosters instead of coercing, skipping, or truncating them', async (body) => {
    const response = await POST(request(body))

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(mocks.claimOwnership).not.toHaveBeenCalled()
    expect(mocks.transaction).not.toHaveBeenCalled()
    expect(mocks.registerSim).not.toHaveBeenCalled()
  })

  it('uses the exact canonical identity and returns status as the sole configuration state', async () => {
    const response = await POST(request())

    expect(response.status).toBe(200)
    expect(mocks.claimOwnership).toHaveBeenCalledWith(expect.anything(), { userId: 'owner-1' }, 'player-00000000000000000000000000000001')
    expect(mocks.registerSim).toHaveBeenCalledWith(
      expect.anything(),
      'owner-1',
      { playerId: 'player-00000000000000000000000000000001', simId: '1' },
      { simName: 'Bella', householdId: '42', householdName: 'Goth' },
    )
    expect(await response.json()).toEqual({
      player_id: 'player-00000000000000000000000000000001',
      sims: [{ sim_id: '1', status: 'unconfigured' }],
    })
  })
})

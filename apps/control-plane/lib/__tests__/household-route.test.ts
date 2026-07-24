import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  claimOwnership: vi.fn(),
  registerCaptureSession: vi.fn(),
  registerSim: vi.fn(),
  transaction: vi.fn(),
}))

vi.mock('../auth', () => ({
  resolveTenant: mocks.resolveTenant,
  claimOwnership: mocks.claimOwnership,
}))
vi.mock('../control', () => ({
  InactiveCaptureSessionError: class InactiveCaptureSessionError extends Error {},
  registerCaptureSession: mocks.registerCaptureSession,
  registerSim: mocks.registerSim,
}))
vi.mock('../../../../packages/db/index', () => ({
  db: { transaction: mocks.transaction },
}))

import { POST } from '../../app/api/v1/household/route'
import { InactiveCaptureSessionError } from '../control'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveTenant.mockResolvedValue({ userId: 'owner-1' })
  mocks.claimOwnership.mockResolvedValue({ ok: true })
  mocks.registerCaptureSession.mockResolvedValue(undefined)
  mocks.registerSim.mockResolvedValue({ status: 'unconfigured', controlEpoch: 0 })
  mocks.transaction.mockImplementation(async (run: (tx: object) => Promise<unknown>) => run({}))
})

const validBody = {
  capture_session_id: '00000000-0000-4000-8000-000000000501',
  player_id: 'player-00000000000000000000000000000001',
  household_id: '42',
  household_name: 'Goth',
  sims: [{ sim_id: '1', sim_name: 'Bella' }],
}

const request = (body: unknown = validBody) => new Request('http://localhost/v1/household', {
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
    // Household is NOT NULL end to end: a null or absent household is a malformed request, never a
    // Sim without one — the mod refuses to publish a roster whose household it could not read.
    { ...validBody, household_id: null },
    { ...validBody, household_name: null },
    { ...validBody, capture_session_id: 'session-1' },
    { ...validBody, capture_session_id: 501 },
    { ...validBody, ignored: true },
  ])('rejects malformed rosters instead of coercing, skipping, or truncating them', async (body) => {
    const response = await POST(request(body))

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(mocks.claimOwnership).not.toHaveBeenCalled()
    expect(mocks.transaction).not.toHaveBeenCalled()
    expect(mocks.registerCaptureSession).not.toHaveBeenCalled()
    expect(mocks.registerSim).not.toHaveBeenCalled()
  })

  it('returns the exact identity, status, and control epoch established by roster sync', async () => {
    const response = await POST(request())

    expect(response.status).toBe(200)
    expect(mocks.claimOwnership).toHaveBeenCalledWith(expect.anything(), { userId: 'owner-1' }, 'player-00000000000000000000000000000001')
    expect(mocks.registerCaptureSession).toHaveBeenCalledWith(
      expect.anything(),
      'owner-1',
      'player-00000000000000000000000000000001',
      '00000000-0000-4000-8000-000000000501',
    )
    expect(mocks.registerSim).toHaveBeenCalledWith(
      expect.anything(),
      'owner-1',
      { playerId: 'player-00000000000000000000000000000001', simId: '1' },
      { simName: 'Bella', householdId: '42', householdName: 'Goth' },
    )
    expect(await response.json()).toEqual({
      capture_session_id: '00000000-0000-4000-8000-000000000501',
      player_id: 'player-00000000000000000000000000000001',
      sims: [{ sim_id: '1', status: 'unconfigured', control_epoch: 0 }],
    })
  })

  it('does not reactivate a superseded capture session', async () => {
    mocks.registerCaptureSession.mockRejectedValue(new InactiveCaptureSessionError())

    const response = await POST(request())

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: { code: 'CAPTURE_SESSION_REVOKED' },
    })
    expect(mocks.transaction).not.toHaveBeenCalled()
    expect(mocks.registerSim).not.toHaveBeenCalled()
  })
})

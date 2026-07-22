import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  verifyOwnership: vi.fn(),
  providerCredential: vi.fn(),
  getSim: vi.fn(),
  execute: vi.fn(),
  llmCallsLastHour: vi.fn(),
  decisionsThisSession: vi.fn(),
}))

vi.mock('../auth', () => ({
  resolveTenant: mocks.resolveTenant,
  verifyOwnership: mocks.verifyOwnership,
  providerCredential: mocks.providerCredential,
}))
vi.mock('../control', () => ({ getSim: mocks.getSim }))
vi.mock('../runtime', () => ({
  getRecorder: () => ({ stats: () => ({
    queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
    running: true, startError: null,
  }) }),
}))
vi.mock('../../../../packages/db/index', () => ({
  db: { execute: mocks.execute },
  llmCallsLastHour: mocks.llmCallsLastHour,
  decisionsThisSession: mocks.decisionsThisSession,
  scopeKey: (scope: readonly [string, string]) => `${scope[0]}\u001F${scope[1]}`,
}))

import { GET } from '../../app/api/v1/status/route'

const sim = (status: 'unconfigured' | 'paused' | 'enabled', model: string | null = 'model-a') => ({
  userId: 'user-1',
  playerId: 'player-00000000000000000000000000000001',
  simId: '1',
  status,
  provider: 'openrouter',
  model,
  maxLlmCallsPerHour: 40,
  params: {},
})

async function status(query = 'player_id=player-00000000000000000000000000000001&sim_id=1') {
  const response = await GET(new Request(
    `http://localhost/v1/status?${query}`,
    { headers: { 'x-api-key': 'valid' } },
  ))
  return { response, body: await response.json() as Record<string, unknown> }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveTenant.mockResolvedValue({ userId: 'user-1' })
  mocks.verifyOwnership.mockResolvedValue({ ok: true })
  mocks.providerCredential.mockResolvedValue('tenant-secret')
  mocks.getSim.mockResolvedValue(sim('unconfigured', null))
  mocks.execute.mockResolvedValue([])
  mocks.llmCallsLastHour.mockResolvedValue(0)
  mocks.decisionsThisSession.mockResolvedValue(0)
})

describe('GET /v1/status fixed-wire projection', () => {
  it('uses exact scope identities without rewriting them', async () => {
    await status()
    expect(mocks.verifyOwnership).toHaveBeenCalledWith(
      expect.anything(), { userId: 'user-1' }, 'player-00000000000000000000000000000001',
    )
    expect(mocks.getSim).toHaveBeenCalledWith(
      expect.anything(), 'user-1', { playerId: 'player-00000000000000000000000000000001', simId: '1' },
    )
  })

  it.each([
    '',
    'player_id=&sim_id=1',
    'player_id=%20%20&sim_id=1',
    'player_id=player-00000000000000000000000000000001&sim_id=',
    'player_id=player-00000000000000000000000000000001&sim_id=%20',
    'player_id=%200%20&sim_id=1',
    'player_id=player-00000000000000000000000000000001&sim_id=%200%20',
    'player_id=0&sim_id=1',
    'player_id=player-00000000000000000000000000000001&sim_id=0',
    'player_id=%20player-00000000000000000000000000000001%20&sim_id=1',
    'player_id=player-00000000000000000000000000000001&sim_id=%201%20',
    'player_id=player-00000000000000000000000000000001&player_id=other&sim_id=1',
  ])('rejects a noncanonical scope before ownership lookup: %s', async (query) => {
    vi.clearAllMocks()
    mocks.resolveTenant.mockResolvedValue({ userId: 'user-1' })
    const { response, body } = await status(query)
    expect(response.status).toBe(400)
    expect(body).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(mocks.verifyOwnership).not.toHaveBeenCalled()
    expect(mocks.getSim).not.toHaveBeenCalled()
  })

  it('reports the canonical unconfigured status, provider chain, and recorder health only', async () => {
    const { response, body } = await status()
    expect(response.status).toBe(200)
    expect(body).toEqual({
      chain: [],
      live: {
        status: 'unconfigured',
        model: null,
        max_llm_calls_per_hour: 40,
        scope: { decisions_this_session: 0, llm_calls_last_hour: 0 },
      },
      recording: {
        queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
        running: true, startError: null,
      },
    })
  })

  it('returns an explicit error when the scoped Sim is not registered', async () => {
    mocks.getSim.mockResolvedValue(null)
    const { response, body } = await status()
    expect(response.status).toBe(404)
    expect(body).toEqual({
      error: { code: 'SIM_NOT_REGISTERED', message: 'this Sim is not registered' },
    })
  })

  it.each(['paused', 'enabled'] as const)('projects %s through the canonical status field', async (value) => {
    mocks.getSim.mockResolvedValue(sim(value))
    const { body } = await status()
    expect(body).not.toHaveProperty('autonomy')
    expect(body).not.toHaveProperty('memory_provider')
    expect(body['live']).toEqual({
      status: value,
      model: 'model-a',
      max_llm_calls_per_hour: 40,
      scope: { decisions_this_session: 0, llm_calls_last_hour: 0 },
    })
    expect(body['chain']).toEqual([{
      name: 'openrouter',
      healthy: false,
      last_error: 'provider has not produced a measured outcome for the current configuration',
      observed_at: null,
    }])
  })

  it('reports measured provider success with its timestamp', async () => {
    mocks.getSim.mockResolvedValue(sim('enabled'))
    mocks.execute.mockResolvedValue([{
      outcome: 'ok', error: null, observed_at: Date.parse('2026-01-02T03:04:05Z') / 1000,
    }])
    const { body } = await status()
    expect(body['chain']).toEqual([{
      name: 'openrouter',
      healthy: true,
      last_error: null,
      observed_at: '2026-01-02T03:04:05.000Z',
    }])
  })

  it('reports the latest measured provider failure rather than healthy-by-configuration', async () => {
    mocks.getSim.mockResolvedValue(sim('enabled'))
    mocks.execute.mockResolvedValue([{
      outcome: 'error', error: 'upstream timeout',
      observed_at: Date.parse('2026-01-02T03:04:05Z') / 1000,
    }])
    const { body } = await status()
    expect(body['chain']).toEqual([expect.objectContaining({
      healthy: false,
      last_error: 'upstream timeout',
    })])
  })

  it('keeps an in-flight physical attempt non-green without inventing a timeout', async () => {
    mocks.getSim.mockResolvedValue(sim('enabled'))
    mocks.execute.mockResolvedValue([{
      outcome: 'pending', error: null,
      observed_at: Date.parse('2026-01-02T03:04:05Z') / 1000,
    }])
    const { body } = await status()
    expect(body['chain']).toEqual([expect.objectContaining({
      healthy: false,
      last_error: 'provider attempt pending',
      observed_at: '2026-01-02T03:04:05.000Z',
    })])
  })

  it('is non-green without querying attempt state when the current credential is absent', async () => {
    mocks.getSim.mockResolvedValue(sim('enabled'))
    mocks.providerCredential.mockResolvedValue(null)
    const { body } = await status()
    expect(body['chain']).toEqual([{
      name: 'openrouter',
      healthy: false,
      last_error: 'provider credential unavailable',
      observed_at: null,
    }])
    expect(mocks.execute).not.toHaveBeenCalled()
  })
})

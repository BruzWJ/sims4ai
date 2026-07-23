import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  verifyOwnership: vi.fn(),
  getSim: vi.fn(),
  execute: vi.fn(),
  llmCallsLastHour: vi.fn(),
  decisionsThisSession: vi.fn(),
}))

vi.mock('../auth', () => ({
  resolveTenant: mocks.resolveTenant,
  verifyOwnership: mocks.verifyOwnership,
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
  scopeKey: ([playerId, simId]: [string, string]) => `${playerId}\u001F${simId}`,
}))

import { GET } from '../../app/api/v1/status/route'
import { resolveConfig, runIdentityFor } from '../decide'

const sim = (status: 'unconfigured' | 'paused' | 'enabled', model: string | null = 'model-a') => ({
  userId: 'user-1',
  playerId: 'player-00000000000000000000000000000001',
  simId: '1',
  status,
  provider: 'openrouter',
  model,
  controlEpoch: 7,
  maxLlmCallsPerHour: 40,
  params: {},
})
const runDigest = (value = sim('enabled')) =>
  runIdentityFor(value as never, resolveConfig(value as never)).configDigest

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
    'player_id=player-00000000000000000000000000000001&sim_id=0',
    'player_id=player-00000000000000000000000000000001&player_id=other&sim_id=1',
  ])('rejects a noncanonical scope before ownership lookup: %s', async (query) => {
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
        control_epoch: 7,
        model: null,
        max_llm_calls_per_hour: 40,
        scope: { decisions_this_session: 0, llm_calls_last_hour: 0 },
      },
      recording: {
        queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
        running: true, startError: null,
      },
    })
    expect(mocks.execute).not.toHaveBeenCalled()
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
    expect(body['live']).toEqual({
      status: value,
      control_epoch: 7,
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
      provider: 'openrouter', requested_model: 'model-a', run_config_digest: runDigest(),
      outcome: 'ok', error: null,
      ts: 1_767_323_044, completed_at: 1_767_323_045,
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
      provider: 'openrouter', requested_model: 'model-a', run_config_digest: runDigest(),
      outcome: 'error', error: 'upstream timeout',
      ts: 1_767_323_044, completed_at: 1_767_323_045,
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
      provider: 'openrouter', requested_model: 'model-a', run_config_digest: runDigest(),
      outcome: 'pending', error: null,
      ts: 1_767_323_045, completed_at: null,
    }])
    const { body } = await status()
    expect(body['chain']).toEqual([expect.objectContaining({
      healthy: false,
      last_error: 'provider attempt pending',
      observed_at: '2026-01-02T03:04:05.000Z',
    })])
  })

  it('does not report an attempt from a previous model as current evidence', async () => {
    mocks.getSim.mockResolvedValue(sim('enabled'))
    mocks.execute.mockResolvedValue([{
      provider: 'openrouter', requested_model: 'model-b', run_config_digest: runDigest(),
      outcome: 'ok', error: null,
      ts: 1_767_323_045, completed_at: 1_767_323_046,
    }])
    const { body } = await status()
    expect(body['chain']).toEqual([{
      name: 'openrouter',
      healthy: false,
      last_error: 'provider has not produced a measured outcome for the current configuration',
      observed_at: null,
    }])
  })

  it('does not report provider evidence from a previous run configuration', async () => {
    mocks.getSim.mockResolvedValue(sim('enabled'))
    mocks.execute.mockResolvedValue([{
      provider: 'openrouter', requested_model: 'model-a',
      run_config_digest: 'f'.repeat(64), outcome: 'ok', error: null,
      ts: 1_767_323_045, completed_at: 1_767_323_046,
    }])
    const { body } = await status()
    expect(body['chain']).toEqual([{
      name: 'openrouter',
      healthy: false,
      last_error: 'provider has not produced a measured outcome for the current configuration',
      observed_at: null,
    }])
  })
})

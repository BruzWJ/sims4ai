/**
 * `/v1/status` — the fixed wire projection the mod polls.
 *
 * Two properties worth a suite: the scope identities cross the boundary EXACTLY as presented, and
 * the provider chain reports evidence only about the configuration the Sim is living right now.
 * An attempt against a model the human has since changed away from would otherwise show a green
 * light for a model that has never answered.
 */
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
// Partial: `runIdentityFor` calls the real `configDigest`, and the digest is exactly what this
// route compares against — stubbing it would make the comparison meaningless.
vi.mock('../../../../packages/db/index', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../packages/db/index')>(),
  db: { execute: mocks.execute },
  llmCallsLastHour: mocks.llmCallsLastHour,
  decisionsThisSession: mocks.decisionsThisSession,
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

/** One physical attempt, as the route's join over `llm_call` and `run` returns it. */
const attempt = (over: Record<string, unknown> = {}) => ({
  provider: 'openrouter',
  requested_model: 'model-a',
  run_config_digest: runDigest(),
  outcome: 'ok',
  error: null,
  started_at: new Date('2026-01-02T03:04:04.000Z'),
  completed_at: new Date('2026-01-02T03:04:05.000Z'),
  ...over,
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

  it('reports the canonical unconfigured status and an empty chain, and nothing else', async () => {
    const { response, body } = await status()
    expect(response.status).toBe(200)
    // No `recording` block: recording is synchronous inside the turn's own transaction, so there
    // is no queue depth to report and nothing that could disagree with the numbers below.
    expect(body).toEqual({
      chain: [],
      live: {
        status: 'unconfigured',
        control_epoch: 7,
        model: null,
        max_llm_calls_per_hour: 40,
        scope: { decisions_this_session: 0, llm_calls_last_hour: 0 },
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
    mocks.execute.mockResolvedValue([attempt()])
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
    mocks.execute.mockResolvedValue([attempt({ outcome: 'error', error: 'upstream timeout' })])
    const { body } = await status()
    expect(body['chain']).toEqual([expect.objectContaining({
      healthy: false,
      last_error: 'upstream timeout',
    })])
  })

  it('keeps an in-flight physical attempt non-green without inventing a timeout', async () => {
    mocks.getSim.mockResolvedValue(sim('enabled'))
    mocks.execute.mockResolvedValue([attempt({
      outcome: 'pending',
      started_at: new Date('2026-01-02T03:04:05.000Z'),
      completed_at: null,
    })])
    const { body } = await status()
    expect(body['chain']).toEqual([expect.objectContaining({
      healthy: false,
      last_error: 'provider attempt pending',
      observed_at: '2026-01-02T03:04:05.000Z',
    })])
  })

  it('does not report an attempt from a previous model as current evidence', async () => {
    mocks.getSim.mockResolvedValue(sim('enabled'))
    mocks.execute.mockResolvedValue([attempt({ requested_model: 'model-b' })])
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
    mocks.execute.mockResolvedValue([attempt({ run_config_digest: 'f'.repeat(64) })])
    const { body } = await status()
    expect(body['chain']).toEqual([{
      name: 'openrouter',
      healthy: false,
      last_error: 'provider has not produced a measured outcome for the current configuration',
      observed_at: null,
    }])
  })
})

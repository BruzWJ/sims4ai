import { beforeEach, describe, expect, it, vi } from 'vitest'

import { GAME_EVENT } from './game-event.fixture'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  defaultPorts: vi.fn(),
  decideEvent: vi.fn(),
  claimIngressRequest: vi.fn(),
  finishIngress: vi.fn(),
  failIngress: vi.fn(),
  ingressClaimError: vi.fn(),
  responseFromIngress: vi.fn(),
}))

vi.mock('../auth', () => ({ resolveTenant: mocks.resolveTenant }))
vi.mock('../decide', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../decide')>()
  return {
    ...actual,
    defaultPorts: mocks.defaultPorts,
    decideEvent: mocks.decideEvent,
  }
})
vi.mock('../runtime', () => ({ getRecorder: () => ({}) }))
vi.mock('../../../../packages/db/index', () => ({ db: {} }))
vi.mock('../ingress', () => ({
  claimIngressRequest: mocks.claimIngressRequest,
  finishIngress: mocks.finishIngress,
  failIngress: mocks.failIngress,
  ingressClaimError: mocks.ingressClaimError,
  responseFromIngress: mocks.responseFromIngress,
}))

import { POST } from '../../app/api/v1/chat/route'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveTenant.mockResolvedValue({ userId: 'user-1' })
  mocks.defaultPorts.mockReturnValue({})
  mocks.decideEvent.mockResolvedValue({ status: 200, provider: 'drive', body: { decision: 'noop' } })
  mocks.claimIngressRequest.mockResolvedValue({
    kind: 'claimed',
    claim: {
      kind: 'chat', userId: 'user-1', playerId: 'player-00000000000000000000000000000001', simId: '1',
      requestId: '00000000-0000-4000-8000-000000000402', requestHash: 'hash', token: 'token', receivedAt: 123,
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

describe('POST /v1/chat', () => {
  it('passes the real live state through the same decision gates', async () => {
    const context = {
      on_lot: false,
      is_idle: false,
      current_action: 'Cooking',
      world: {
        day: 3, sim_time: '19:45', abs_ticks: 123456, game_speed: 3,
        weather: 'sunny',
      },
    }
    const response = await POST(new Request('http://localhost/api/v1/chat', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body: JSON.stringify({
        request_id: '00000000-0000-4000-8000-000000000402',
        ts: 1726543210.25,
        scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
        player_message: 'call your friend',
        sim_context: context,
        available_actions: [{ id: 'a1', label: 'Call Friend' }],
        available_actions_health: { status: 'ready', reasons: [] },
        mod_health: GAME_EVENT.mod_health,
      }),
    }))

    expect(response.status).toBe(200)
    expect(mocks.decideEvent).toHaveBeenCalledOnce()
    expect(mocks.decideEvent.mock.calls[0]?.[0]).toMatchObject({
      event_id: '00000000-0000-4000-8000-000000000402',
      type: 'intrusive_thought',
      ts: 1726543210.25,
      on_lot: false,
      game_speed: 3,
      urgent: false,
      game_time: { sim_day: 3, sim_hour: 19, abs_ticks: 123456 },
      payload: { message: 'call your friend' },
      sim_context: context,
      available_actions_health: { status: 'ready', reasons: [] },
      mod_health: { zone_generation: 1, healthy: true },
    })
  })

  it('replays the exact committed chat response without generating a second turn', async () => {
    const responseText = '{"request_id":"00000000-0000-4000-8000-000000000402", "reply":"I remember.", "tool_calls":[]}'
    mocks.claimIngressRequest.mockResolvedValue({
      kind: 'replay', response: { responseText, status: 200, provider: 'openrouter' },
    })
    const body = JSON.stringify({
      request_id: '00000000-0000-4000-8000-000000000402',
      ts: 1726543210.25,
      scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
      player_message: 'hello again',
      sim_context: {
        is_idle: true,
        on_lot: true,
        world: { day: 3, sim_time: '19:45', abs_ticks: 123456, game_speed: 1 },
      },
      available_actions: [],
      available_actions_health: { status: 'ready', reasons: [] },
      mod_health: GAME_EVENT.mod_health,
    })

    const response = await POST(new Request('http://localhost/api/v1/chat', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body,
    }))

    expect(await response.text()).toBe(responseText)
    expect(response.headers.get('X-Sims4AI-Provider')).toBe('openrouter')
    expect(mocks.decideEvent).not.toHaveBeenCalled()
    expect(mocks.finishIngress).not.toHaveBeenCalled()
  })

  it('preserves explicit null clocks when live game time is unavailable', async () => {
    const context = {
      is_idle: true,
      on_lot: true,
      world: { day: null, sim_time: null, abs_ticks: null, game_speed: 1 },
    }
    const response = await POST(new Request('http://localhost/api/v1/chat', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body: JSON.stringify({
        request_id: '00000000-0000-4000-8000-000000000402',
        ts: 1726543210.25,
        scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
        player_message: 'wait here',
        sim_context: context,
        available_actions: [],
        available_actions_health: { status: 'ready', reasons: [] },
        mod_health: GAME_EVENT.mod_health,
      }),
    }))

    expect(response.status).toBe(200)
    expect(mocks.decideEvent.mock.calls[0]?.[0]).toMatchObject({
      game_time: { sim_day: null, sim_hour: null, abs_ticks: null },
      game_speed: 1,
      urgent: false,
      sim_context: context,
    })
  })

  it.each([
    { day: '13', sim_time: '09:00', abs_ticks: 42, game_speed: 1 },
    { day: 7, sim_time: '09:00', abs_ticks: 42, game_speed: 1 },
    { day: 3, sim_time: '24:00', abs_ticks: 42, game_speed: 1 },
    { day: 3, sim_time: '09:00', abs_ticks: -1, game_speed: 1 },
    { day: 3, sim_time: '09:00', abs_ticks: 42, game_speed: null },
  ])('rejects a noncanonical world clock before claiming ingress: %o', async (world) => {
    const response = await POST(new Request('http://localhost/api/v1/chat', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body: JSON.stringify({
        request_id: '00000000-0000-4000-8000-000000000402',
        ts: 1726543210.25,
        scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
        player_message: 'hello',
        sim_context: { is_idle: true, on_lot: true, world },
        available_actions: [],
        available_actions_health: { status: 'ready', reasons: [] },
        mod_health: GAME_EVENT.mod_health,
      }),
    }))

    expect(response.status).toBe(400)
    expect(mocks.claimIngressRequest).not.toHaveBeenCalled()
    expect(mocks.decideEvent).not.toHaveBeenCalled()
  })

  it.each([
    'chat-1',
    ' 00000000-0000-4000-8000-000000000402',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase(),
    402,
  ])('rejects a noncanonical request identity before claiming ingress: %j', async (requestId) => {
    const response = await POST(new Request('http://localhost/api/v1/chat', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body: JSON.stringify({
        request_id: requestId,
        ts: 1726543210.25,
        scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
        player_message: 'hello',
        sim_context: {
          is_idle: true, on_lot: true,
          world: { day: 3, sim_time: '09:00', abs_ticks: 42, game_speed: 1 },
        },
        available_actions: [],
        available_actions_health: { status: 'ready', reasons: [] },
        mod_health: GAME_EVENT.mod_health,
      }),
    }))

    expect(response.status).toBe(400)
    expect(mocks.claimIngressRequest).not.toHaveBeenCalled()
  })

  it.each([
    { player_id: ' player-00000000000000000000000000000001', sim_id: '1' },
    { player_id: 'player-00000000000000000000000000000001', sim_id: '1 ' },
    { player_id: '0', sim_id: '1' },
    { player_id: 'player-00000000000000000000000000000001', sim_id: '0' },
    { player_id: 1, sim_id: '1' },
  ])('rejects a noncanonical identity before claiming ingress: %o', async (scope) => {
    const response = await POST(new Request('http://localhost/api/v1/chat', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body: JSON.stringify({
        request_id: '00000000-0000-4000-8000-000000000402',
        ts: 1726543210.25,
        scope,
        player_message: 'hello',
        sim_context: {
          is_idle: true, on_lot: true,
          world: { day: 3, sim_time: '09:00', abs_ticks: 42, game_speed: 1 },
        },
        available_actions: [],
        available_actions_health: { status: 'ready', reasons: [] },
        mod_health: GAME_EVENT.mod_health,
      }),
    }))

    expect(response.status).toBe(400)
    expect(mocks.claimIngressRequest).not.toHaveBeenCalled()
    expect(mocks.decideEvent).not.toHaveBeenCalled()
  })

  it.each([undefined, '1726543210', Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects a non-finite capture timestamp before claiming ingress: %j',
    async (ts) => {
      const response = await POST(new Request('http://localhost/api/v1/chat', {
        method: 'POST',
        headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
        body: JSON.stringify({
          request_id: '00000000-0000-4000-8000-000000000402',
          ...(ts === undefined ? {} : { ts }),
          scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
          player_message: 'hello',
          sim_context: {
            is_idle: true, on_lot: true,
            world: { day: 3, sim_time: '09:00', abs_ticks: 42, game_speed: 1 },
          },
          available_actions: [],
          available_actions_health: { status: 'ready', reasons: [] },
          mod_health: GAME_EVENT.mod_health,
        }),
      }))

      expect(response.status).toBe(400)
      expect(mocks.claimIngressRequest).not.toHaveBeenCalled()
    },
  )
})

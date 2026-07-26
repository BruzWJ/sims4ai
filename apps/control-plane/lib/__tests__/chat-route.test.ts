import { beforeEach, describe, expect, it, vi } from 'vitest'

import { EAT, GAME_EVENT, availableActions } from './game-event.fixture'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  defaultPorts: vi.fn(),
  decideEvent: vi.fn(),
  handleIngressRequest: vi.fn(),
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
vi.mock('../../../../packages/db/index', () => ({ db: {} }))
vi.mock('../ingress', () => ({
  handleIngressRequest: mocks.handleIngressRequest,
}))

import { POST } from '../../app/api/v1/chat/route'

const chatBody = (over: Record<string, unknown> = {}) => ({
  request_id: '00000000-0000-4000-8000-000000000402',
  ts: 1726543210.25,
  scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
  control_epoch: 0,
  capture_session_id: GAME_EVENT.capture_session_id,
  capture_sequence: GAME_EVENT.capture_sequence,
  player_message: 'hello',
  sim_context: GAME_EVENT.sim_context,
  available_actions: availableActions([]),
  mod_health: GAME_EVENT.mod_health,
  ...over,
})

const liveContext = (over: Record<string, unknown> = {}) => {
  const world =
    typeof over['world'] === 'object' && over['world'] !== null
      ? (over['world'] as Record<string, unknown>)
      : {}
  return {
    ...GAME_EVENT.sim_context,
    ...over,
    world: { ...GAME_EVENT.sim_context.world, ...world },
  }
}

const postChat = (body: unknown) =>
  POST(
    new Request('http://localhost/v1/chat', {
      method: 'POST',
      headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveTenant.mockResolvedValue({ userId: 'user-1' })
  mocks.defaultPorts.mockReturnValue({})
  mocks.decideEvent.mockResolvedValue({
    status: 200,
    provider: 'drive',
    body: { decision: 'noop' },
  })
  // One argument: the turn records itself synchronously, so nothing hands a recorder down.
  mocks.handleIngressRequest.mockImplementation(async (_db, _request, handle) => {
    const result = await handle({
      kind: 'chat',
      userId: 'user-1',
      playerId: 'player-00000000000000000000000000000001',
      simId: '1',
      requestId: '00000000-0000-4000-8000-000000000402',
      requestHash: 'hash',
      captureSessionId: GAME_EVENT.capture_session_id,
      captureSequence: GAME_EVENT.capture_sequence,
      controlEpoch: 0,
      token: 'token',
    })
    return Response.json(result.body, { status: result.status })
  })
})

describe('POST /v1/chat', () => {
  it('rejects a capture sequence outside signed 64-bit storage before ingress', async () => {
    const response = await postChat(chatBody({
      capture_sequence: '9223372036854775808',
    }))

    expect(response.status).toBe(400)
    expect(mocks.handleIngressRequest).not.toHaveBeenCalled()
  })

  it('rejects malformed runtime health before claiming ingress', async () => {
    const response = await postChat(chatBody({ mod_health: { healthy: true } }))

    expect(response.status).toBe(400)
    expect(mocks.handleIngressRequest).not.toHaveBeenCalled()
    expect(mocks.decideEvent).not.toHaveBeenCalled()
  })

  it('passes the real live state through the same decision gates', async () => {
    const context = liveContext({
      on_lot: false,
      is_idle: false,
      current_action: 'Cooking',
      weather: 'sunny',
      world: {
        day: 3,
        sim_time: '19:45',
        abs_ticks: 123456,
        game_speed: 3,
      },
    })
    const actions = availableActions([{
      ...EAT,
      id: 'a'.repeat(64),
      label: 'Call Friend',
    }])
    const response = await postChat(
      chatBody({
        player_message: 'call your friend',
        sim_context: context,
        available_actions: actions,
      }),
    )

    expect(response.status).toBe(200)
    expect(mocks.decideEvent).toHaveBeenCalledOnce()
    expect(mocks.decideEvent.mock.calls[0]?.[0]).toMatchObject({
      event_id: '00000000-0000-4000-8000-000000000402',
      type: 'intrusive_thought',
      scope: chatBody().scope,
      control_epoch: 0,
      capture_session_id: GAME_EVENT.capture_session_id,
      capture_sequence: GAME_EVENT.capture_sequence,
      ts: 1726543210.25,
      urgent: false,
      payload: { message: 'call your friend' },
      sim_context: context,
      available_actions: actions,
      mod_health: { zone_generation: 1, healthy: true },
    })
    expect(mocks.handleIngressRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        captureSessionId: GAME_EVENT.capture_session_id,
        captureSequence: GAME_EVENT.capture_sequence,
      }),
      expect.any(Function),
      // The intrusive thought is paced by the same pre-claim tempo gate as every raw event.
      expect.any(Function),
    )
  })

  it('preserves explicit null clocks in the canonical live context', async () => {
    const context = liveContext({
      is_idle: true,
      on_lot: true,
      world: { day: null, sim_time: null, abs_ticks: null, game_speed: 1 },
    })
    const response = await postChat(
      chatBody({
        player_message: 'wait here',
        sim_context: context,
      }),
    )

    expect(response.status).toBe(200)
    expect(mocks.decideEvent.mock.calls[0]?.[0]).toMatchObject({
      urgent: false,
      sim_context: context,
    })
  })

  it('rejects a chat for a different live Sim before claiming ingress', async () => {
    const response = await postChat(
      chatBody({
        sim_context: liveContext({ sim_id: '2' }),
      }),
    )

    expect(response.status).toBe(400)
    expect(mocks.handleIngressRequest).not.toHaveBeenCalled()
    expect(mocks.decideEvent).not.toHaveBeenCalled()
  })
})

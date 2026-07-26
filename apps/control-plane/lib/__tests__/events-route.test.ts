import { beforeEach, describe, expect, it, vi } from 'vitest'

import { GAME_EVENT, availableActions, gameEvent } from './game-event.fixture'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  defaultPorts: vi.fn(),
  tempoRefusal: vi.fn(),
  handleIngressRequest: vi.fn(),
}))

vi.mock('../auth', () => ({ resolveTenant: mocks.resolveTenant }))
vi.mock('../decide', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../decide')>()
  return { ...actual, defaultPorts: mocks.defaultPorts, tempoRefusal: mocks.tempoRefusal }
})
vi.mock('../ingress', () => ({
  handleIngressRequest: mocks.handleIngressRequest,
}))

import { POST } from '../../app/api/v1/events/route'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveTenant.mockResolvedValue({ userId: 'user-1' })
  mocks.defaultPorts.mockReturnValue({
    getSim: async () => null,
  })
  // The handler takes ONE argument now: recording is synchronous inside the turn's own
  // transaction, so there is no recorder to hand down the ingress path.
  mocks.handleIngressRequest.mockImplementation(async (_db, _request, handle) => {
    const result = await handle({
      kind: 'event',
      userId: 'user-1',
      playerId: 'player-00000000000000000000000000000001',
      simId: '1',
      requestId: '00000000-0000-4000-8000-000000000401',
      requestHash: 'hash',
      captureSessionId: GAME_EVENT.capture_session_id,
      captureSequence: GAME_EVENT.capture_sequence,
      controlEpoch: GAME_EVENT.control_epoch,
      token: 'token',
    })
    return Response.json(result.body, { status: result.status })
  })
})

describe('POST /v1/events current mod contract', () => {
  it('accepts the exact current payload', async () => {
    const response = await POST(
      new Request('http://localhost/v1/events', {
        method: 'POST',
        headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
        body: JSON.stringify(GAME_EVENT),
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      request_id: '00000000-0000-4000-8000-000000000401',
      decision: 'noop',
      tool_calls: [],
    })
    expect(mocks.handleIngressRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: 'event',
        tenant: { userId: 'user-1' },
        requestId: GAME_EVENT.event_id,
        playerId: GAME_EVENT.scope.player_id,
        simId: GAME_EVENT.scope.sim_id,
        controlEpoch: GAME_EVENT.control_epoch,
        captureSessionId: GAME_EVENT.capture_session_id,
        captureSequence: GAME_EVENT.capture_sequence,
      }),
      expect.any(Function),
      expect.any(Function),
    )
  })

  it('hands ingress the pre-claim tempo gate over the same admitted event', async () => {
    // §6 gate 4 runs as the ingress refusal hook, over the exact parsed event and tenant, so a
    // throttled world event is answered before anything can claim the Sim's admitted execution.
    const refusal = {
      status: 200,
      provider: 'drive',
      body: {
        request_id: GAME_EVENT.event_id, reply: '', provider: 'drive',
        tool_calls: [], decision: 'noop',
      },
    }
    mocks.tempoRefusal.mockResolvedValue(refusal)
    const body = gameEvent({ type: 'mood_changed' })
    await POST(
      new Request('http://localhost/v1/events', {
        method: 'POST',
        headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )

    const refuse = mocks.handleIngressRequest.mock.calls[0]?.[3] as () => Promise<unknown>
    await expect(refuse()).resolves.toBe(refusal)
    expect(mocks.tempoRefusal).toHaveBeenCalledWith(
      expect.objectContaining({ event_id: body.event_id, type: 'mood_changed' }),
      { userId: 'user-1' },
      expect.anything(),
    )
  })

  it('refuses a scopeless event as malformed rather than as something a Sim lived', async () => {
    // There is no `no_sim` outcome and no second envelope: an event with no Sim fails the one
    // strict schema and is refused 400 before any gate. ARCHITECTURE.md §8.
    const response = await POST(
      new Request('http://localhost/v1/events', {
        method: 'POST',
        headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
        body: JSON.stringify(gameEvent({
          scope: { ...GAME_EVENT.scope, sim_id: '0' },
          sim_context: { ...GAME_EVENT.sim_context, sim_id: '0' },
          available_actions: availableActions([]),
        })),
      }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_EVENT' } })
    expect(mocks.defaultPorts).not.toHaveBeenCalled()
    expect(mocks.handleIngressRequest).not.toHaveBeenCalled()
  })

  it('rejects a malformed event before claiming ingress', async () => {
    const response = await POST(
      new Request('http://localhost/v1/events', {
        method: 'POST',
        headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
        body: JSON.stringify({
          ...GAME_EVENT,
          scope: { ...GAME_EVENT.scope, player_id: '0' },
        }),
      }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_EVENT' },
    })
    expect(mocks.handleIngressRequest).not.toHaveBeenCalled()
  })

  it('rejects a capture sequence outside signed 64-bit storage before ingress', async () => {
    const response = await POST(
      new Request('http://localhost/v1/events', {
        method: 'POST',
        headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
        body: JSON.stringify(gameEvent({ capture_sequence: '9223372036854775808' })),
      }),
    )

    expect(response.status).toBe(400)
    expect(mocks.handleIngressRequest).not.toHaveBeenCalled()
  })
})

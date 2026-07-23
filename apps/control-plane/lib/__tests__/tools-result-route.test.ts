import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  resumeTurn: vi.fn(),
  defaultResumePorts: vi.fn(),
}))

vi.mock('../auth', () => ({ resolveTenant: mocks.resolveTenant }))
vi.mock('../agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent')>()),
  resumeTurn: mocks.resumeTurn,
  defaultResumePorts: mocks.defaultResumePorts,
}))
vi.mock('../runtime', () => ({ getRecorder: () => ({ enabled: false }) }))

import { POST } from '../../app/api/v1/tools/result/route'

const DISPATCH_ID = '00000000-0000-4000-8000-000000000001'
const validBody = {
  request_id: '00000000-0000-4000-8000-000000000403',
  control_epoch: 7,
  results: {
    [DISPATCH_ID]: { status: 'acted' },
  },
  idle_state: null,
}

const request = (body: unknown = validBody) => new Request('http://localhost/v1/tools/result', {
  method: 'POST',
  headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveTenant.mockResolvedValue({ userId: 'user-1' })
  mocks.defaultResumePorts.mockReturnValue({})
  mocks.resumeTurn.mockResolvedValue({
    kind: 'settled',
    outcome: {
      request_id: '00000000-0000-4000-8000-000000000403',
      reply: '',
      provider: 'drive',
      tool_calls: [],
      decision: 'noop',
    },
  })
})

describe('POST /v1/tools/result crash contract', () => {
  it('returns only the settled canonical response', async () => {
    const response = await POST(request())

    expect(response.status).toBe(200)
    expect(response.headers.get('X-Sims4AI-Provider')).toBe('drive')
    expect(await response.json()).toEqual({
      request_id: '00000000-0000-4000-8000-000000000403',
      reply: '',
      provider: 'drive',
      tool_calls: [],
      decision: 'noop',
    })
    expect(mocks.resumeTurn).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000403',
      {
        control_epoch: 7,
        results: {
          [DISPATCH_ID]: { status: 'acted' },
        },
        idle_state: null,
      },
      expect.anything(),
    )
  })

  it.each([
    {},
    { ...validBody, results: {} },
    { ...validBody, results: { 'tool-1': { status: 'acted' } } },
    { ...validBody, results: { [DISPATCH_ID]: 'acted' } },
    { ...validBody, request_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase() },
    { ...validBody, ignored: true },
  ])('rejects a malformed result envelope instead of defaulting or coercing it', async (body) => {
    const response = await POST(request(body))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_REQUEST', message: 'invalid tool result envelope' },
    })
    expect(mocks.resumeTurn).not.toHaveBeenCalled()
  })

  it('keeps a concurrently claimed result retryable and non-ACKing', async () => {
    mocks.resumeTurn.mockResolvedValue({ kind: 'busy' })
    const response = await POST(request())

    expect(await response.json()).toEqual({
      error: {
        code: 'RESULT_BUSY',
        message: 'another worker is settling this result',
        request_id: '00000000-0000-4000-8000-000000000403',
        retryable: true,
      },
    })
  })

  it('reports mismatched result ids as non-retryable', async () => {
    mocks.resumeTurn.mockResolvedValue({
      kind: 'incomplete', expected: ['dispatch-a'], received: ['dispatch-b'],
    })
    const response = await POST(request())

    expect(await response.json()).toEqual({
      error: {
        code: 'RESULT_INCOMPLETE',
        message: 'result dispatch ids do not match the parked turn',
        request_id: '00000000-0000-4000-8000-000000000403',
        retryable: false,
        expected_dispatch_ids: ['dispatch-a'],
        received_dispatch_ids: ['dispatch-b'],
      },
    })
  })

  it('reports a result that does not match its pending tool contract', async () => {
    mocks.resumeTurn.mockResolvedValue({
      kind: 'invalid', dispatchId: DISPATCH_ID, toolName: 'act',
    })
    const response = await POST(request())

    expect(await response.json()).toEqual({
      error: {
        code: 'RESULT_INVALID',
        message: 'tool result does not match the current contract',
        request_id: '00000000-0000-4000-8000-000000000403',
        retryable: false,
        dispatch_id: DISPATCH_ID,
        tool_name: 'act',
      },
    })
  })

  it('reports an absent parked turn as non-retryable', async () => {
    mocks.resumeTurn.mockResolvedValue({ kind: 'absent' })
    const response = await POST(request())

    expect(await response.json()).toEqual({
      error: {
        code: 'RESULT_ABSENT',
        message: 'no parked turn exists for this request',
        request_id: '00000000-0000-4000-8000-000000000403',
        retryable: false,
      },
    })
  })

  it('returns a non-ACK HTTP-200 error envelope when claim or settlement crashes', async () => {
    mocks.resumeTurn.mockRejectedValue(new Error('settlement unconfirmed'))
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      error: {
        code: 'RESULT_PROCESSING_ERROR',
        message: 'settlement unconfirmed',
      },
    })
  })

  it('keeps foreign ownership as an unchanged 403', async () => {
    mocks.resumeTurn.mockResolvedValue({ kind: 'forbidden' })
    const response = await POST(request())
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: { code: 'NOT_YOUR_SIM', message: 'this dispatch belongs to another account' },
    })
  })
})

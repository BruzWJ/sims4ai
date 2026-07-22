import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveTenant: vi.fn(),
  parkedOwner: vi.fn(),
  resumeTurn: vi.fn(),
  defaultResumePorts: vi.fn(),
}))

vi.mock('../auth', () => ({ resolveTenant: mocks.resolveTenant }))
vi.mock('../agent', () => ({
  parkedOwner: mocks.parkedOwner,
  resumeTurn: mocks.resumeTurn,
  defaultResumePorts: mocks.defaultResumePorts,
}))
vi.mock('../runtime', () => ({ getRecorder: () => ({ enabled: false }) }))

import { POST } from '../../app/api/v1/tools/result/route'

const DISPATCH_ID = '00000000-0000-4000-8000-000000000001'
const validBody = {
  request_id: '00000000-0000-4000-8000-000000000403',
  results: {
    [DISPATCH_ID]: { status: 'acted', action_id: 'eat', label: 'Eat Leftovers' },
  },
}

const request = (body: unknown = validBody) => new Request('http://localhost/api/v1/tools/result', {
  method: 'POST',
  headers: { 'x-api-key': 'valid', 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveTenant.mockResolvedValue({ userId: 'user-1' })
  mocks.parkedOwner.mockResolvedValue('user-1')
  mocks.defaultResumePorts.mockReturnValue({})
  mocks.resumeTurn.mockResolvedValue({
    kind: 'settled',
    outcome: {
      reply: '',
      provider: 'drive',
      toolCalls: [],
      decision: 'noop',
      settlementReceipt: {
        receiptId: '00000000-0000-4000-8000-000000000002',
        requestId: '00000000-0000-4000-8000-000000000403',
        resultFingerprint: 'a'.repeat(64),
        dispatchIds: [DISPATCH_ID],
      },
    },
  })
})

describe('POST /v1/tools/result crash contract', () => {
  it('ACKs only a settled result and exposes its durable receipt on the wire', async () => {
    const response = await POST(request())

    expect(response.status).toBe(200)
    expect(response.headers.get('X-Sims4AI-Provider')).toBe('drive')
    expect(await response.json()).toEqual({
      request_id: '00000000-0000-4000-8000-000000000403',
      reply: '',
      provider: 'drive',
      tool_calls: [],
      decision: 'noop',
      settlement_receipt: {
        receipt_id: '00000000-0000-4000-8000-000000000002',
        request_id: '00000000-0000-4000-8000-000000000403',
        result_fingerprint: 'a'.repeat(64),
        dispatch_ids: [DISPATCH_ID],
      },
    })
    expect(mocks.resumeTurn).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000403',
      { [DISPATCH_ID]: { status: 'acted', action_id: 'eat', label: 'Eat Leftovers' } },
      expect.anything(),
    )
  })

  it.each([
    { request_id: '00000000-0000-4000-8000-000000000403' },
    { request_id: '00000000-0000-4000-8000-000000000403', results: {} },
    { request_id: '00000000-0000-4000-8000-000000000403', results: { 'tool-1': { status: 'acted' } } },
    { request_id: '00000000-0000-4000-8000-000000000403', results: { [DISPATCH_ID]: 'acted' } },
    { request_id: ' 00000000-0000-4000-8000-000000000403 ', results: { [DISPATCH_ID]: { status: 'acted' } } },
    { request_id: 'request-1', results: { [DISPATCH_ID]: { status: 'acted' } } },
    { request_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase(), results: { [DISPATCH_ID]: { status: 'acted' } } },
    { ...validBody, ignored: true },
  ])('rejects a malformed result envelope instead of defaulting or coercing it', async (body) => {
    const response = await POST(request(body))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_REQUEST', message: 'invalid tool result envelope' },
    })
    expect(mocks.parkedOwner).not.toHaveBeenCalled()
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

  it('reports mismatched result ids without manufacturing a settlement receipt', async () => {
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

  it('reports an absent parked turn without manufacturing a settlement receipt', async () => {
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

  it('returns a non-ACK HTTP-200 error envelope when owner lookup crashes', async () => {
    mocks.parkedOwner.mockRejectedValue(new Error('owner lookup failed'))
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      error: {
        code: 'RESULT_PROCESSING_ERROR',
        message: 'owner lookup failed',
        request_id: '00000000-0000-4000-8000-000000000403',
        retryable: true,
      },
    })
    expect(mocks.resumeTurn).not.toHaveBeenCalled()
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
    mocks.parkedOwner.mockResolvedValue('other-user')
    const response = await POST(request())
    expect(response.status).toBe(403)
    expect(mocks.resumeTurn).not.toHaveBeenCalled()
  })
})

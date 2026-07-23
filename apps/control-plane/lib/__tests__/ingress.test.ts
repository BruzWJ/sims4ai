import { createHash } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Db, IngressClaim } from '../../../../packages/db/index'
import type { DecideResult } from '../decide'
import { NullRecorder } from '../recording/writer'

const mocks = vi.hoisted(() => ({
  claimIngress: vi.fn(),
  completeIngress: vi.fn(),
  releaseIngressClaim: vi.fn(),
  getRecorder: vi.fn(),
  verifyOwnership: vi.fn(),
}))

vi.mock('../../../../packages/db/index', () => ({
  claimIngress: mocks.claimIngress,
  completeIngress: mocks.completeIngress,
  releaseIngressClaim: mocks.releaseIngressClaim,
}))
vi.mock('../runtime', () => ({ getRecorder: mocks.getRecorder }))
vi.mock('../auth', () => ({ verifyOwnership: mocks.verifyOwnership }))

import { handleIngressRequest } from '../ingress'
import { BufferedRecorder } from '../recording/buffered'

const db = {} as Db
const rawText = '{"event":true}'
const captureSessionId = '00000000-0000-4000-8000-000000000501'
const identity = {
  kind: 'event' as const,
  userId: 'user-1',
  playerId: 'player-00000000000000000000000000000001',
  simId: '1',
  requestId: '00000000-0000-4000-8000-000000000401',
  captureSessionId,
  captureSequence: '3',
  controlEpoch: 3,
}
const request = {
  kind: identity.kind,
  tenant: { userId: identity.userId },
  playerId: identity.playerId,
  simId: identity.simId,
  requestId: identity.requestId,
  captureSessionId: identity.captureSessionId,
  captureSequence: identity.captureSequence,
  controlEpoch: identity.controlEpoch,
  rawText,
}
const claim: IngressClaim = {
  ...identity,
  requestHash: createHash('sha256').update(rawText).digest('hex'),
  token: 'token',
}
const success: DecideResult = {
  status: 200,
  provider: 'drive',
  body: {
    request_id: request.requestId,
    reply: '',
    provider: 'drive',
    tool_calls: [],
    decision: 'noop',
  },
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.getRecorder.mockReturnValue(new NullRecorder())
  mocks.verifyOwnership.mockResolvedValue({ ok: true })
  mocks.claimIngress.mockResolvedValue({ kind: 'claimed', claim })
  mocks.completeIngress.mockResolvedValue(true)
  mocks.releaseIngressClaim.mockResolvedValue(undefined)
})

afterEach(() => vi.restoreAllMocks())

describe('handleIngressRequest', () => {
  it.each(['event', 'chat'] as const)(
    'rejects a non-owner %s before ingress or recording exists',
    async (kind) => {
      mocks.verifyOwnership.mockResolvedValue({ ok: false, reason: 'owned_by_another_tenant' })
      const handle = vi.fn()

      const response = await handleIngressRequest(db, { ...request, kind }, handle)

      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({
        error: {
          code: 'NOT_YOUR_SIM',
          message: 'this player belongs to another account',
        },
      })
      expect(mocks.claimIngress).not.toHaveBeenCalled()
      expect(mocks.getRecorder).not.toHaveBeenCalled()
      expect(handle).not.toHaveBeenCalled()
      expect(mocks.completeIngress).not.toHaveBeenCalled()
      expect(mocks.releaseIngressClaim).not.toHaveBeenCalled()
    },
  )

  it('keeps an unavailable ownership lookup outside ingress and recording', async () => {
    mocks.verifyOwnership.mockRejectedValue(new Error('ownership database unavailable'))

    const response = await handleIngressRequest(db, request, vi.fn())

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      error: { code: 'OWNERSHIP_UNAVAILABLE', retryable: true },
    })
    expect(mocks.claimIngress).not.toHaveBeenCalled()
    expect(mocks.getRecorder).not.toHaveBeenCalled()
  })

  it('claims the exact bytes, runs one buffered decision, settles it, and then flushes', async () => {
    const flush = vi.spyOn(BufferedRecorder.prototype, 'flush')
    const handle = vi.fn(async (_claim, recorder) => {
      expect(recorder).toBeInstanceOf(BufferedRecorder)
      return success
    })

    const response = await handleIngressRequest(db, request, handle)

    expect(mocks.claimIngress).toHaveBeenCalledWith(db, {
      ...identity,
      requestHash: claim.requestHash,
    })
    expect(handle).toHaveBeenCalledWith(claim, expect.any(BufferedRecorder))
    expect(mocks.completeIngress).toHaveBeenCalledWith(db, claim, {
      responseText: JSON.stringify(success.body),
      status: 200,
      provider: 'drive',
    })
    expect(flush).toHaveBeenCalledOnce()
    expect(await response.json()).toEqual(success.body)
    expect(response.headers.get('X-Sims4AI-Provider')).toBe('drive')
  })

  it('replays committed bytes without entering the decision lifecycle', async () => {
    const responseText = '{"request_id":"same bytes", "decision":"act"}'
    mocks.claimIngress.mockResolvedValue({
      kind: 'replay',
      response: { responseText, status: 200, provider: 'openrouter' },
    })
    const handle = vi.fn()

    const response = await handleIngressRequest(db, request, handle)

    expect(await response.text()).toBe(responseText)
    expect(response.headers.get('X-Sims4AI-Provider')).toBe('openrouter')
    expect(handle).not.toHaveBeenCalled()
    expect(mocks.completeIngress).not.toHaveBeenCalled()
  })

  it('suppresses stale positive response bytes with a terminal no-tool response', async () => {
    const flush = vi.spyOn(BufferedRecorder.prototype, 'flush')
    mocks.completeIngress.mockResolvedValue(false)

    const response = await handleIngressRequest(db, request, vi.fn(async () => success))

    expect(await response.json()).toEqual({
      request_id: request.requestId,
      reply: '',
      provider: 'drive',
      tool_calls: [],
      decision: 'noop',
    })
    expect(mocks.releaseIngressClaim).toHaveBeenCalledWith(db, claim)
    expect(flush).not.toHaveBeenCalled()
  })

  it.each(['revoked', 'superseded'] as const)(
    'terminates a %s capture without entering the decision lifecycle',
    async (kind) => {
      mocks.claimIngress.mockResolvedValue({ kind })
      const handle = vi.fn()

      const response = await handleIngressRequest(db, request, handle)

      expect(await response.json()).toEqual({
        request_id: request.requestId,
        reply: '',
        provider: 'drive',
        tool_calls: [],
        decision: 'noop',
      })
      expect(handle).not.toHaveBeenCalled()
      expect(mocks.completeIngress).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['claim failure', new Error('database offline'), 'INGRESS_UNAVAILABLE', true],
    ['busy claim', { kind: 'busy' }, 'REQUEST_BUSY', true],
    ['conflicting identity', { kind: 'conflict' }, 'INGRESS_IDENTITY_REUSED', false],
  ])('returns the canonical response for %s', async (_case, outcome, code, retryable) => {
    if (outcome instanceof Error) mocks.claimIngress.mockRejectedValue(outcome)
    else mocks.claimIngress.mockResolvedValue(outcome)

    const response = await handleIngressRequest(db, request, vi.fn())

    expect(await response.json()).toMatchObject({
      error: { code, request_id: request.requestId, retryable },
    })
    expect(response.status).toBe(200)
  })

  it.each([
    ['a failed decision', async () => { throw new Error('decision failed') }],
    ['a retryable decision', async () => ({
      status: 200,
      provider: null,
      body: { error: { code: 'RETRY', message: 'retry', retryable: true } },
    })],
  ])('releases the claim after %s', async (_case, handle) => {
    const response = await handleIngressRequest(db, request, handle)

    expect(mocks.releaseIngressClaim).toHaveBeenCalledWith(db, claim)
    expect(mocks.completeIngress).not.toHaveBeenCalled()
    expect(await response.json()).toMatchObject({ error: expect.any(Object) })
  })
})

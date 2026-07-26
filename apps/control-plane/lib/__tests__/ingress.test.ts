import { createHash } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Db, IngressClaim } from '../../../../packages/db/index'
import type { DecideResult } from '../decide'

const mocks = vi.hoisted(() => ({
  claimIngress: vi.fn(),
  completeIngress: vi.fn(),
  releaseIngressClaim: vi.fn(),
  verifyOwnership: vi.fn(),
}))

vi.mock('../../../../packages/db/index', () => ({
  claimIngress: mocks.claimIngress,
  completeIngress: mocks.completeIngress,
  releaseIngressClaim: mocks.releaseIngressClaim,
}))
vi.mock('../auth', () => ({ verifyOwnership: mocks.verifyOwnership }))

import { handleIngressRequest } from '../ingress'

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
  mocks.verifyOwnership.mockResolvedValue({ ok: true })
  mocks.claimIngress.mockResolvedValue({ kind: 'claimed', claim })
  mocks.completeIngress.mockResolvedValue(true)
  mocks.releaseIngressClaim.mockResolvedValue(undefined)
})

afterEach(() => vi.restoreAllMocks())

describe('handleIngressRequest', () => {
  it.each(['event', 'chat'] as const)(
    'rejects a non-owner %s before any ingress state exists',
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
      expect(handle).not.toHaveBeenCalled()
      expect(mocks.completeIngress).not.toHaveBeenCalled()
      expect(mocks.releaseIngressClaim).not.toHaveBeenCalled()
    },
  )

  it('keeps an unavailable ownership lookup outside ingress entirely', async () => {
    mocks.verifyOwnership.mockRejectedValue(new Error('ownership database unavailable'))

    const response = await handleIngressRequest(db, request, vi.fn())

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      error: { code: 'OWNERSHIP_UNAVAILABLE', retryable: true },
    })
    expect(mocks.claimIngress).not.toHaveBeenCalled()
  })

  it('refuses without claiming when the pre-claim gate fires', async () => {
    // §6 gate 4: the admitted request is what a parked act chain resumes on, so a tempo-refused
    // world event must not supersede it — no claim, no receipt, no admission move at all.
    const handle = vi.fn()
    const response = await handleIngressRequest(db, request, handle, async () => success)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(success.body)
    expect(response.headers.get('X-Sims4AI-Provider')).toBe('drive')
    expect(mocks.claimIngress).not.toHaveBeenCalled()
    expect(handle).not.toHaveBeenCalled()
    expect(mocks.completeIngress).not.toHaveBeenCalled()
    expect(mocks.releaseIngressClaim).not.toHaveBeenCalled()
  })

  it('claims and decides normally when the pre-claim gate passes', async () => {
    const handle = vi.fn(async () => success)
    const refuse = vi.fn(async () => null)

    const response = await handleIngressRequest(db, request, handle, refuse)

    expect(refuse).toHaveBeenCalledOnce()
    expect(mocks.claimIngress).toHaveBeenCalledOnce()
    expect(handle).toHaveBeenCalledWith(claim)
    expect(await response.json()).toEqual(success.body)
  })

  it('runs the pre-claim gate only for an owner, and keeps its crash outside ingress', async () => {
    mocks.verifyOwnership.mockResolvedValue({ ok: false, reason: 'owned_by_another_tenant' })
    const refuse = vi.fn(async () => null)
    expect((await handleIngressRequest(db, request, vi.fn(), refuse)).status).toBe(403)
    expect(refuse).not.toHaveBeenCalled()

    mocks.verifyOwnership.mockResolvedValue({ ok: true })
    const response = await handleIngressRequest(db, request, vi.fn(), async () => {
      throw new Error('tempo clock unavailable')
    })
    expect(await response.json()).toMatchObject({
      error: { code: 'INGRESS_UNAVAILABLE', retryable: true },
    })
    expect(mocks.claimIngress).not.toHaveBeenCalled()
  })

  it('claims the exact bytes, runs one decision, and settles it', async () => {
    const handle = vi.fn(async () => success)

    const response = await handleIngressRequest(db, request, handle)

    expect(mocks.claimIngress).toHaveBeenCalledWith(db, {
      ...identity,
      requestHash: claim.requestHash,
    })
    // The claim is the whole handler contract now: the turn records itself, inside its own
    // transaction, so there is nothing else to hand down.
    expect(handle).toHaveBeenCalledWith(claim)
    // This settlement is the BACKSTOP — a turn that recorded something already settled its own
    // receipt atomically with the record, and `completeIngress` is idempotent for those.
    expect(mocks.completeIngress).toHaveBeenCalledWith(db, claim, {
      responseText: JSON.stringify(success.body),
      status: 200,
      provider: 'drive',
    })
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

import { createHash } from 'node:crypto'

import {
  claimIngress,
  completeIngress,
  releaseIngressClaim,
  type Db,
  type IngressClaim,
  type IngressClaimResult,
  type IngressRequestIdentity,
  type IngressResponse,
} from '../../../packages/db/index'
import type { DecideResult } from './decide'
import { verifyOwnership, type Tenant } from './auth'
import { createWireResponse } from './dispatch'

interface IngressRequest extends Omit<IngressRequestIdentity, 'requestHash' | 'userId'> {
  tenant: Tenant
  rawText: string
}

type IngressHandler = (claim: IngressClaim) => Promise<DecideResult>

/**
 * A refusal that must not consume the Sim's admitted execution — ARCHITECTURE §6 gate 4. It runs
 * after ownership and before the claim, because the admitted request is what a parked act chain
 * resumes on: refusing without claiming keeps that chain current, and leaves no receipt for an
 * event the Sim never saw.
 */
type IngressRefusal = () => Promise<DecideResult | null>

/** Own the complete durable ingress lifecycle around one already-validated request. */
export async function handleIngressRequest(
  db: Db,
  request: IngressRequest,
  handle: IngressHandler,
  refuse?: IngressRefusal,
): Promise<Response> {
  let owned
  try {
    owned = await verifyOwnership(db, request.tenant, request.playerId)
  } catch (error) {
    return technicalError('OWNERSHIP_UNAVAILABLE', request.requestId, error)
  }
  if (!owned.ok) {
    return ingressResponse({
      responseText: JSON.stringify({
        error: {
          code: 'NOT_YOUR_SIM',
          message: 'this player belongs to another account',
        },
      }),
      status: 403,
      provider: null,
    })
  }

  if (refuse !== undefined) {
    let refusal: DecideResult | null
    try {
      refusal = await refuse()
    } catch (error) {
      return technicalError('INGRESS_UNAVAILABLE', request.requestId, error)
    }
    if (refusal !== null) {
      return ingressResponse({
        responseText: JSON.stringify(refusal.body),
        status: refusal.status,
        provider: refusal.provider,
      })
    }
  }

  const { rawText, tenant, ...identity } = request
  let ingress: IngressClaimResult
  try {
    ingress = await claimIngress(db, {
      ...identity,
      userId: tenant.userId,
      requestHash: createHash('sha256').update(rawText).digest('hex'),
    })
  } catch (error) {
    return technicalError('INGRESS_UNAVAILABLE', request.requestId, error)
  }

  if (ingress.kind === 'replay') return ingressResponse(ingress.response)
  if (ingress.kind === 'revoked' || ingress.kind === 'superseded') {
    return ingressResponse({
      responseText: JSON.stringify(createWireResponse(request.requestId, 'noop')),
      status: 200,
      provider: 'drive',
    })
  }
  if (ingress.kind !== 'claimed') return claimError(ingress.kind, request.requestId)

  let result: DecideResult
  try {
    result = await handle(ingress.claim)
  } catch (error) {
    return failIngress(db, ingress.claim, error)
  }
  return finishIngress(db, ingress.claim, result)
}

function ingressResponse(response: IngressResponse): Response {
  return new Response(response.responseText, {
    status: response.status,
    headers: {
      'content-type': 'application/json',
      ...(response.provider === null ? {} : { 'X-Sims4AI-Provider': response.provider }),
    },
  })
}

function claimError(
  kind: Exclude<
    IngressClaimResult['kind'],
    'claimed' | 'replay' | 'revoked' | 'superseded'
  >,
  requestId: string,
): Response {
  const busy = kind === 'busy'
  return ingressResponse({
    responseText: JSON.stringify({
      error: {
        code: busy ? 'REQUEST_BUSY' : 'INGRESS_IDENTITY_REUSED',
        message: busy
          ? 'another worker is processing this request'
          : 'request id or capture position was reused by another immutable request',
        request_id: requestId,
        retryable: busy,
      },
    }),
    status: 200,
    provider: null,
  })
}

/**
 * The receipt is normally settled inside the turn's own transaction, atomically with the record
 * of what the Sim did. This is the backstop for the paths that record nothing at all.
 */
async function finishIngress(
  db: Db,
  claim: IngressClaim,
  result: DecideResult,
): Promise<Response> {
  const retryable = 'error' in result.body && result.body.error.retryable === true
  if (retryable) {
    await releaseIngressClaim(db, claim)
    return ingressResponse({
      responseText: JSON.stringify(result.body),
      status: result.status,
      provider: result.provider,
    })
  }
  const response = {
    responseText: JSON.stringify(result.body),
    status: result.status,
    provider: result.provider,
  }
  try {
    if (!(await completeIngress(db, claim, response))) {
      try {
        await releaseIngressClaim(db, claim)
      } catch {
        // Supersession already prevents replay or mutation; status/session collection owns the row.
      }
      return ingressResponse({
        responseText: JSON.stringify(createWireResponse(claim.requestId, 'noop')),
        status: 200,
        provider: 'drive',
      })
    }
  } catch (error) {
    try {
      await releaseIngressClaim(db, claim)
    } catch {
      // Preserve the settlement error. A later execution-epoch transition revokes this token.
    }
    return technicalError('INGRESS_PROCESSING_ERROR', claim.requestId, error)
  }
  return ingressResponse(response)
}

async function failIngress(db: Db, claim: IngressClaim, error: unknown): Promise<Response> {
  try {
    await releaseIngressClaim(db, claim)
  } catch {
    // A later execution-epoch transition revokes a token that could not be released.
  }
  return technicalError('INGRESS_PROCESSING_ERROR', claim.requestId, error)
}

function technicalError(
  code: 'OWNERSHIP_UNAVAILABLE' | 'INGRESS_UNAVAILABLE' | 'INGRESS_PROCESSING_ERROR',
  requestId: string,
  error: unknown,
): Response {
  return ingressResponse({
    responseText: JSON.stringify({
      error: {
        code,
        message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        request_id: requestId,
        retryable: true,
      },
    }),
    status: 200,
    provider: null,
  })
}

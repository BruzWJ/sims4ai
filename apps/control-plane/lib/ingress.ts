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
import { BufferedRecorder } from './recording/buffered'
import { getRecorder } from './runtime'

interface IngressRequest extends Omit<IngressRequestIdentity, 'requestHash' | 'userId'> {
  tenant: Tenant
  rawText: string
}

type IngressHandler = (claim: IngressClaim, recorder: BufferedRecorder) => Promise<DecideResult>

/** Own the complete durable ingress lifecycle around one already-validated request. */
export async function handleIngressRequest(
  db: Db,
  request: IngressRequest,
  handle: IngressHandler,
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

  const recorder = new BufferedRecorder(getRecorder())
  let result: DecideResult
  try {
    result = await handle(ingress.claim, recorder)
  } catch (error) {
    return failIngress(db, ingress.claim, error)
  }
  return finishIngress(db, ingress.claim, result, recorder)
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

async function finishIngress(
  db: Db,
  claim: IngressClaim,
  result: DecideResult,
  recorder: BufferedRecorder,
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
  recorder.flush()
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

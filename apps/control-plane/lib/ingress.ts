import { createHash } from 'node:crypto'

import {
  claimIngress,
  completeIngress,
  releaseIngressClaim,
  type Db,
  type IngressClaim,
  type IngressClaimResult,
  type IngressResponse,
} from '../../../packages/db/index'
import type { DecideResult } from './decide'
import { BufferedRecorder } from './recording/buffered'

export function responseFromIngress(response: IngressResponse): Response {
  return new Response(response.responseText, {
    status: response.status,
    headers: {
      'content-type': 'application/json',
      ...(response.provider === null ? {} : { 'X-Sims4AI-Provider': response.provider }),
    },
  })
}

export async function claimIngressRequest(
  db: Db,
  kind: 'event' | 'chat',
  userId: string,
  requestId: string,
  playerId: string,
  simId: string,
  rawText: string,
): Promise<IngressClaimResult> {
  return claimIngress(db, {
    kind,
    userId,
    playerId,
    simId,
    requestId,
    requestHash: createHash('sha256').update(rawText).digest('hex'),
  })
}

export function ingressClaimError(
  kind: Exclude<IngressClaimResult['kind'], 'claimed' | 'replay'>,
  requestId: string,
): Response {
  const busy = kind === 'busy'
  return responseFromIngress({
    responseText: JSON.stringify({
      error: {
        code: busy ? 'REQUEST_BUSY' : 'REQUEST_ID_REUSED',
        message: busy
          ? 'another worker is processing this request'
          : 'request id was reused with different request bytes',
        request_id: requestId,
        retryable: busy,
      },
    }),
    status: 200,
    provider: null,
  })
}

export async function finishIngress(
  db: Db,
  claim: IngressClaim,
  result: DecideResult,
  recorder: BufferedRecorder,
): Promise<Response> {
  const retryable = 'error' in result.body && result.body.error.retryable === true
  if (retryable) {
    recorder.clear()
    await releaseIngressClaim(db, claim)
    return responseFromIngress({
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
    if (!await completeIngress(db, claim, response)) {
      throw new Error('ingress response settlement was not acknowledged')
    }
  } catch (error) {
    recorder.clear()
    try {
      await releaseIngressClaim(db, claim)
    } catch {
      // Preserve the settlement error. A stale claim remains reclaimable by its TTL.
    }
    return ingressTechnicalError(claim.requestId, error)
  }
  recorder.flush()
  return responseFromIngress(response)
}

export async function failIngress(
  db: Db,
  claim: IngressClaim,
  recorder: BufferedRecorder,
  error: unknown,
): Promise<Response> {
  recorder.clear()
  try {
    await releaseIngressClaim(db, claim)
  } catch {
    // The stale claim TTL is the final recovery path.
  }
  return ingressTechnicalError(claim.requestId, error)
}

function ingressTechnicalError(requestId: string, error: unknown): Response {
  return responseFromIngress({
    responseText: JSON.stringify({
      error: {
        code: 'INGRESS_PROCESSING_ERROR',
        message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        request_id: requestId,
        retryable: true,
      },
    }),
    status: 200,
    provider: null,
  })
}

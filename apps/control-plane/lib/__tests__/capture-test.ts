import { createHash, randomUUID } from 'node:crypto'

import {
  claimIngress,
  type Db,
  type ExecutionFence,
  type Scope,
} from '../../../../packages/db/index'
import { registerCaptureSession } from '../control'

/** Establish one exact admitted request for storage-level tests that bypass the HTTP boundary. */
export async function admittedFence(
  db: Db,
  userId: string,
  scope: Scope,
  controlEpoch: number,
  options: {
    captureSessionId?: string
    captureSequence?: string
    requestId?: string
  } = {},
): Promise<ExecutionFence> {
  const captureSessionId = options.captureSessionId ?? randomUUID()
  const captureSequence = options.captureSequence ?? '1'
  const requestId = options.requestId ?? randomUUID()
  await registerCaptureSession(db, userId, scope[0], captureSessionId)
  const admission = await claimIngress(db, {
    kind: 'event',
    userId,
    playerId: scope[0],
    simId: scope[1],
    controlEpoch,
    captureSessionId,
    captureSequence,
    requestId,
    requestHash: createHash('sha256').update(requestId).digest('hex'),
  })
  if (admission.kind !== 'claimed') {
    throw new Error(`test capture was not admitted: ${admission.kind}`)
  }
  return {
    scope,
    controlEpoch,
    captureSessionId,
    captureSequence,
    requestId,
  }
}

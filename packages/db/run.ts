/**
 * Run identity: what makes one Sim's life comparable to another's.
 *
 * A run is `(sim, model, config_digest)` — one Sim lived under one immutable configuration. The
 * digest is everything behavioural EXCEPT the model name, so a model switch opens a new run while
 * an unrelated restart does not. `ledger.ts` resolves the row; this file only computes the key.
 */
import { createHash } from 'node:crypto'

import { stableStringify } from './encoding'

/** What makes a run distinct: the model, and everything else that changes behaviour. */
export interface RunIdentity {
  provider: string | null
  model: string
  params: Record<string, unknown>
  codeVersion: string | null
  configDigest: string
}

export type RunMeta = Omit<RunIdentity, 'configDigest'>

/** Everything behavioural except the model name, reduced to a stable comparison key. */
export function configDigest(meta: RunMeta): string {
  const canonical = stableStringify({
    params: meta.params,
    codeVersion: meta.codeVersion ?? '',
    provider: meta.provider ?? '',
  })
  if (canonical === null) throw new TypeError('run configuration is not serializable')
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/** The identity a Sim's current configuration resolves to, digest included. */
export function runIdentity(meta: RunMeta): RunIdentity {
  return { ...meta, configDigest: configDigest(meta) }
}

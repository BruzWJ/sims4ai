import { createHash } from 'node:crypto'

import { stableStringify } from './models'

export interface RunMeta {
  label?: string | null | undefined
  provider?: string | null | undefined
  model?: string | null | undefined
  params?: Record<string, unknown> | null | undefined
  codeVersion?: string | null | undefined
}

/** Everything behavioural except the model name, reduced to a stable comparison key. */
export function configDigest(meta: RunMeta): string {
  const canonical = stableStringify({
    params: meta.params ?? {},
    codeVersion: meta.codeVersion ?? '',
    provider: meta.provider ?? '',
  })
  return createHash('sha256').update(canonical ?? '', 'utf8').digest('hex').slice(0, 16)
}

/**
 * The one call into `/api/control/sims/[playerId]/[simId]` — PATCH to configure, POST to start or
 * stop. Shared by the configure dialog and the start/stop buttons so both surface the server's
 * refusals the same way.
 */
import { asRecord } from '../../lib/json'
import type { SimSettings } from './settings'

type Scope = Pick<SimSettings, 'playerId' | 'simId'>

/**
 * Ids are arbitrary strings from the game — encode them, or a Sim whose id contains a slash
 * addresses a different route entirely.
 */
export async function mutate(sim: Scope, method: 'PATCH' | 'POST', body: unknown): Promise<void> {
  const url = `/api/control/sims/${encodeURIComponent(sim.playerId)}/${encodeURIComponent(sim.simId)}`
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.ok) return

  // The server's refusals are written to be read by a person ("Pick a model before starting this
  // Sim."), so surface them rather than a status code. One envelope, read one way — see
  // lib/control-api.ts.
  const refusal = asRecord(await res.json().catch(() => null))
  const error = asRecord(refusal?.error)
  const message = typeof error?.message === 'string'
    ? error.message
    : `request failed (${res.status})`
  throw new Error(message)
}

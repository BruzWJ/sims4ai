/**
 * Process-lifetime singletons shared by the mod-facing routes.
 *
 * These live here rather than in a route module because **both** `/v1/events` and
 * `/v1/tools/result` must see the SAME instances. An `act` is dispatched on one request and
 * reported by the game on a later one (E3); the correlation between them is held in
 * `TraceIndex`, so two routes each owning a private index would mean every action outcome was
 * unattributable — you would know what the Sim tried and never whether it worked.
 *
 * Built lazily, not at module scope: Next evaluates route modules during the build, where there
 * is no database to connect to and no reason to start a background writer.
 */
import { db } from '../../../packages/db/index'
import { createRecorder, TraceIndex, type Recorder } from './recording/index'

let recorder: Recorder | null = null
let startFailureLogged: Promise<void> | null = null

/** Correlates a deferred tool result back to the decision that dispatched it (E3). */
export const traceIndex = new TraceIndex()

/** Store prompt layers and raw responses — the replay inputs (D7). On unless switched off. */
export const recordPrompts = process.env.SIMS4AI_RECORD_PROMPTS !== '0'

/**
 * The shared recorder.
 *
 * `start()` is deliberately NOT awaited by callers (B1/B2). It performs
 * `INSERT INTO research.session`, so awaiting it on the request path would route every decision
 * through a write to a research-only table — and a lock on that table (a migration, a
 * `VACUUM FULL`) would hang every event while the `sim.*` ledger sat perfectly available. A
 * stall confined to recording must cost records, never decisions.
 */
export function getRecorder(): Recorder {
  if (recorder === null) {
    recorder = createRecorder(db, {
      codeVersion: process.env.SIMS4AI_CODE_VERSION ?? null,
    })
    startFailureLogged = recorder.start().catch((e: unknown) => {
      // Logged AND surfaced through stats() -> /v1/status. A recorder that never started is
      // indistinguishable from a healthy one otherwise: decisions keep working, and the
      // research record — the entire point of the system — is silently empty.
      console.error('[simai] recorder failed to start; decisions continue unrecorded', e)
    })
    void startFailureLogged
  }
  return recorder
}

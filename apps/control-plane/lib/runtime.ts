/**
 * Process-lifetime singletons shared by the mod-facing routes.
 *
 * Built lazily, not at module scope: Next evaluates route modules during the build, where there
 * is no database to connect to and no reason to start a background writer.
 */
import { db } from '../../../packages/db/index'
import { createRecorder } from './recording/index'
import type { Recorder } from './recording/writer'

let recorder: Recorder | null = null
let startFailureLogged: Promise<void> | null = null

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
      console.error('[sims4ai] recorder failed to start; decisions continue unrecorded', e)
    })
    void startFailureLogged
  }
  return recorder
}

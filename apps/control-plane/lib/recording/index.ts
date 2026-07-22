/**
 * The research record: every event, decision, model call and tool result, persisted so a run can
 * be analysed — or replayed against a different model — long after the game is closed.
 *
 * Recording is **off unless a database is configured**, and is built so that it can never change
 * what the Sim does: `Recorder.emit` is synchronous, non-blocking and non-raising, and all real
 * work happens on a background writer task. See docs/ARCHITECTURE.md §7-§8.
 *
 * Typical wiring:
 *
 * ```ts
 * const recorder = createRecorder(db, { codeVersion })
 * await recorder.start()                       // once, at startup
 *
 * const trace = new DecisionTrace(recorder, body, { sessionId })
 * trace.begin()                                // after pre-record gates, before recorded gates
 * // …gates, menu, model call…
 * trace.decision('act', { usedLlm: true })     // D2 — exactly once, however it ends
 * ```
 */
export {
  blobByteLength,
  blobOf,
  decisionRecord,
  eventRecord,
  jsonBlobOf,
  jsonSafe,
  llmCallRecord,
  llmCallRecordFromMeta,
  observationRecord,
  runtimeHealthRecord,
  promptLayerBlobsOf,
  stableStringify,
  toolCallRecord,
  uuidv7,
  type DecisionRecordInit,
  type DecisionOutcome,
  type DecisionRecord,
  type EventRecordInit,
  type EventRecord,
  type Fact,
  type LlmCallFromMetaInit,
  type LlmCallRecordInit,
  type LlmCallRecord,
  type ObservationRecordInit,
  type ObservationRecord,
  type PromptLayerManifestEntry,
  type ResearchRecord,
  type RuntimeHealthRecordInit,
  type RuntimeHealthRecord,
  type SimClock,
  type TextBlob,
  type ToolCallRecordInit,
  type ToolCallRecord,
} from './models'

export {
  PostgresSink,
  type PostgresSinkOptions,
  type RecordSink,
} from './sink'
export { configDigest, type RunMeta } from './run'

export {
  NullRecorder,
  QueueRecorder,
  type QueueRecorderOptions,
  type Recorder,
  type WriterStats,
} from './writer'

export {
  DecisionTrace,
  type DecisionTraceOptions,
  type TraceBody,
  type TraceGameTime,
  type TraceRuntimeHealth,
  type TraceSimContext,
  type TraceWorld,
} from './trace'

import type { Db } from '../../../../packages/db/index'

import { PostgresSink } from './sink'
import type { RunMeta } from './run'
import { NullRecorder, QueueRecorder, type QueueRecorderOptions, type Recorder } from './writer'

/**
 * Build the recorder over the app's shared database connection.
 *
 * Constructed eagerly, before any request: this must not open connections or touch the database —
 * `Recorder.start()` does that. Pass `db: null` (no database configured) and recording is inert,
 * which is the default-safe posture the rest of the system assumes.
 *
 * The process metadata labels the writer session only. Every configured fact carries its own
 * immutable per-Sim run identity; there is no process-global fallback for model attribution.
 */
export function createRecorder(
  db: Db | null | undefined,
  sessionMeta: RunMeta = {},
  options: QueueRecorderOptions = {},
): Recorder {
  if (db === null || db === undefined) return new NullRecorder()
  return new QueueRecorder(new PostgresSink(db, { sessionMeta }), options)
}

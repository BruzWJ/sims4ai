/**
 * The research record: every event, decision, model call and tool result, persisted so a run can
 * be analysed — or replayed against a different model — long after the game is closed.
 *
 * Recording is **off unless a database is configured**, and is built so that it can never change
 * what the Sim does: `Recorder.emit` is synchronous, non-blocking and non-raising, and all real
 * work happens on a background writer task. See docs/PORTING.md §A, §B, §C, §D, §E.
 *
 * Typical wiring:
 *
 * ```ts
 * const recorder = createRecorder(db, { provider, model, codeVersion, params })
 * await recorder.start()                       // once, at startup
 *
 * const trace = new DecisionTrace(recorder, body, { sessionId })
 * trace.begin()                                // D1 — BEFORE any gate
 * // …gates, menu, model call…
 * trace.decision('act', { usedLlm: true })     // D2 — exactly once, however it ends
 * ```
 */
export {
  asBool,
  asFloat,
  asInt,
  asRecord,
  asString,
  blobByteLength,
  blobOf,
  costString,
  decisionRecord,
  EMPTY_CLOCK,
  EMPTY_USAGE,
  eventRecord,
  jsonBlobOf,
  jsonSafe,
  llmCallRecord,
  llmCallRecordFromMeta,
  observationRecord,
  pick,
  simClockOf,
  stableStringify,
  toolCallRecord,
  usageOf,
  uuidv7,
  type CallMetaLike,
  type DecisionOutcome,
  type DecisionRecord,
  type EventRecord,
  type Fact,
  type LlmCallRecord,
  type ObservationRecord,
  type ResearchRecord,
  type SimClock,
  type TextBlob,
  type TokenUsage,
  type ToolCallRecord,
} from './models'

export {
  configDigest,
  PostgresSink,
  type PostgresSinkOptions,
  type RecordSink,
  type RunMeta,
} from './sink'

export {
  NullRecorder,
  QueueRecorder,
  type QueueRecorderOptions,
  type Recorder,
  type WriterStats,
} from './writer'

export {
  DecisionTrace,
  recordLlmCallFor,
  recordToolResult,
  resultStatus,
  TraceIndex,
  type DecisionTraceOptions,
  type DeferredOptions,
  type DispatchedCall,
  type TraceBody,
} from './trace'

import type { Db } from '../../../../packages/db/index'

import { PostgresSink, type RunMeta } from './sink'
import { NullRecorder, QueueRecorder, type QueueRecorderOptions, type Recorder } from './writer'

/**
 * Build the recorder over the app's shared database connection.
 *
 * Constructed eagerly, before any request: this must not open connections or touch the database —
 * `Recorder.start()` does that. Pass `db: null` (no database configured) and recording is inert,
 * which is the default-safe posture the rest of the system assumes.
 *
 * `runMeta.model` must be the model as RESOLVED. Recording an unexpanded `${OPENROUTER_MODEL}`
 * collapses every model into a single run and quietly destroys the comparison (C6).
 */
export function createRecorder(
  db: Db | null | undefined,
  runMeta: RunMeta = {},
  options: QueueRecorderOptions = {},
): Recorder {
  if (db === null || db === undefined) return new NullRecorder()
  return new QueueRecorder(new PostgresSink(db, { runMeta }), options)
}

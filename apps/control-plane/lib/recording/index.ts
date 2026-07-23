import type { Db } from '../../../../packages/db/index'

import { PostgresSink } from './sink'
import type { RunMeta } from './run'
import { NullRecorder, QueueRecorder, type QueueRecorderOptions, type Recorder } from './writer'

/**
 * Build the process recorder without opening a connection; `Recorder.start()` owns that boundary.
 */
export function createRecorder(
  db: Db | null | undefined,
  sessionMeta: RunMeta = {},
  options: QueueRecorderOptions = {},
): Recorder {
  if (db === null || db === undefined) return new NullRecorder()
  return new QueueRecorder(new PostgresSink(db, { sessionMeta }), options)
}

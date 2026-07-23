import type { ResearchRecord } from '../recording/models'
import type { Recorder } from '../recording/writer'

export class MemoryRecorder implements Recorder {
  readonly records: ResearchRecord[] = []

  constructor(readonly enabled = true) {}

  emit(record: ResearchRecord): void {
    this.records.push(record)
  }

  stats() {
    return {
      queued: 0, written: 0, dropped: 0, failed: 0, pending: 0,
      running: false, startError: null,
    }
  }

  async start(): Promise<void> {}
  async close(): Promise<void> {}

  of<K extends ResearchRecord['kind']>(kind: K): Extract<ResearchRecord, { kind: K }>[] {
    return this.records.filter((record): record is Extract<ResearchRecord, { kind: K }> =>
      record.kind === kind)
  }
}

import type { ResearchRecord } from './models'
import type { Recorder, WriterStats } from './writer'

/** Hold settlement-dependent research facts until their synchronous operational commit. */
export class BufferedRecorder implements Recorder {
  readonly enabled: boolean
  private readonly records: ResearchRecord[] = []

  constructor(private readonly target: Recorder) {
    this.enabled = target.enabled
  }

  emit(record: ResearchRecord): void {
    try {
      if (!this.enabled) return
      // A provider response is already billable. It must survive a later operational failure so
      // lifetime spend still includes every call that actually answered.
      if (record.kind === 'llm_call') this.target.emit(record)
      else this.records.push(record)
    } catch {
      // Recording remains non-raising even if the target is hostile.
    }
  }

  flush(): void {
    const records = this.records.splice(0)
    for (const record of records) {
      try {
        this.target.emit(record)
      } catch {
        // Operational settlement already committed; telemetry cannot turn it into an HTTP error.
      }
    }
  }

  stats(): WriterStats { return this.target.stats() }
  async start(): Promise<void> {}
  async close(): Promise<void> {}
}

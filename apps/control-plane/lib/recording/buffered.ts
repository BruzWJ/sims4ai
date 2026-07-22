import type { ResearchRecord } from './models'
import type { Recorder, WriterStats } from './writer'

/** Hold research facts until their synchronous operational settlement commits. */
export class BufferedRecorder implements Recorder {
  readonly enabled: boolean
  private readonly records: ResearchRecord[] = []

  constructor(private readonly target: Recorder) {
    this.enabled = target.enabled
  }

  emit(record: ResearchRecord): void {
    try {
      if (this.enabled) this.records.push(record)
    } catch {
      // Recording remains non-raising even if an injected array implementation is hostile.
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

  clear(): void {
    this.records.length = 0
  }

  stats(): WriterStats { return this.target.stats() }
  async start(): Promise<void> {}
  async close(): Promise<void> {}
}

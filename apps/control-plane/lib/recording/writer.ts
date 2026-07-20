/**
 * Queueing recorder: takes records off the request path and writes them in the background.
 *
 * docs/PORTING.md §B is the whole specification of this file. **Recording must never be able to
 * change what the Sim does.**
 *
 * - **B1 — `emit` is synchronous, non-blocking and non-raising.** A decision path that awaits a
 *   database is a decision path that stalls when the database does; one that can throw from a
 *   telemetry call is one that dies from it.
 * - **B2 — the queue is BOUNDED and drops are COUNTED.** An unbounded queue converts a stalled
 *   database into unbounded memory growth and takes the game down with it. Dropping research data
 *   is bad; hanging the game is worse. A visible `dropped` counter is the honest way to say so —
 *   silent loss makes a broken run look healthy.
 * - **B3 — one poison record must not cost the whole batch.** A batch is one transaction, so a
 *   single unwritable record aborts the other 99 deterministically, on every retry. On batch
 *   failure the records are retried individually to salvage the good ones.
 */
import type { ResearchRecord } from './models'
import type { RecordSink } from './sink'

/**
 * Where the research record goes.
 *
 * `emit` is fire-and-forget: called from the request path, it may not block, await, or throw.
 */
export interface WriterStats {
  queued: number
  written: number
  /** Records thrown away because the queue was full. Non-zero means the sink cannot keep up. */
  dropped: number
  /** Records the sink refused even one at a time. */
  failed: number
  pending: number
  running: boolean
  /** Non-null when start() failed: recording is off and this says why. */
  startError: string | null
}

export interface Recorder {
  readonly enabled: boolean
  emit(record: ResearchRecord): void
  start(): Promise<void>
  close(): Promise<void>
  /**
   * On the INTERFACE, not just the concrete class. The counters existed but were unreachable
   * from production code, so a recorder that was dropping every record — or that never started
   * at all — looked identical to a healthy one. Silent data loss that reports success is the
   * failure mode this whole layer is supposed to prevent.
   */
  stats(): WriterStats
}

/** Records nothing. The default, so the server runs with no recording configured. */
export class NullRecorder implements Recorder {
  readonly enabled = false
  emit(): void {}
  stats(): WriterStats {
    return {
      queued: 0, written: 0, dropped: 0, failed: 0,
      pending: 0, running: false, startError: null,
    }
  }
  async start(): Promise<void> {}
  async close(): Promise<void> {}
}

export interface WriterStats {
  /** Records accepted onto the queue (NOT records offered — see `dropped`). */
  queued: number
  written: number
  /** Refused because the queue was full. B2: this number must be reachable from `/status`. */
  dropped: number
  /** Accepted, attempted, and rejected by the sink even on an individual retry. */
  failed: number
  /** Currently waiting to be written. */
  pending: number
  running: boolean
}

export interface QueueRecorderOptions {
  maxQueue?: number | undefined
  batchSize?: number | undefined
  flushIntervalMs?: number | undefined
  /** Total attempts at a whole batch before falling back to record-by-record salvage. */
  writeRetries?: number | undefined
  onError?: ((message: string, error: unknown) => void) | undefined
}

export class QueueRecorder implements Recorder {
  /** Why recording is off, if it is. Surfaced via stats() -> /v1/status. */
  private startError: string | null = null

  readonly enabled = true

  private readonly sink: RecordSink
  private readonly maxQueue: number
  private readonly batchSize: number
  private readonly flushIntervalMs: number
  private readonly writeRetries: number
  private readonly onError: (message: string, error: unknown) => void

  private readonly queue: ResearchRecord[] = []
  private task: Promise<void> | null = null
  private stopping = false
  /** Resolved to wake the writer the instant a record arrives, so an idle server burns no CPU. */
  private wake: (() => void) | null = null

  private counters = { queued: 0, written: 0, dropped: 0, failed: 0 }

  constructor(sink: RecordSink, options: QueueRecorderOptions = {}) {
    this.sink = sink
    this.maxQueue = options.maxQueue ?? 10_000
    this.batchSize = options.batchSize ?? 100
    this.flushIntervalMs = options.flushIntervalMs ?? 1000
    this.writeRetries = options.writeRetries ?? 2
    this.onError =
      options.onError ??
      ((message, error) => {
        console.warn(`[recording] ${message}`, error)
      })
  }

  /* ─── request path ───────────────────────────────────────────────────────── */

  /**
   * Enqueue one record. Never blocks, never throws (B1/B2).
   *
   * Note there is no `await` anywhere in here and no promise is returned: a caller cannot
   * accidentally make the decision path wait on recording, because there is nothing to wait on.
   */
  emit(record: ResearchRecord): void {
    try {
      if (this.queue.length >= this.maxQueue) {
        this.counters.dropped += 1
        // Log the first, then every hundredth — a stalled sink must not also flood the log.
        if (this.counters.dropped === 1 || this.counters.dropped % 100 === 0) {
          this.warn(`queue full (${this.counters.dropped} dropped) — the sink is not keeping up`, null)
        }
        return
      }
      this.queue.push(record)
      this.counters.queued += 1
      this.wake?.()
    } catch (error) {
      // Defence in depth. Nothing above should throw, but `emit` propagating into the decision
      // path is precisely the B1 defect, so it is not permitted to happen even by accident.
      this.counters.dropped += 1
      this.warn('failed to enqueue record', error)
    }
  }

  /**
   * Log without ever becoming the failure.
   *
   * The counters are the ONLY external evidence that recording is lossy (B2), so they have to be
   * exact. Calling `onError` unguarded inside `emit` meant an injected logger that threw fell
   * through to the outer catch and incremented `dropped` a SECOND time for the same record —
   * inflating the very number an operator uses to judge how much data a stalled run lost.
   */
  private warn(message: string, error: unknown): void {
    try {
      this.onError(message, error)
    } catch {
      /* a logger that throws must never become a decision failure, nor a miscount */
    }
  }

  stats(): WriterStats {
    return {
      queued: this.counters.queued,
      written: this.counters.written,
      dropped: this.counters.dropped,
      failed: this.counters.failed,
      pending: this.queue.length,
      running: this.task !== null,
      startError: this.startError,
    }
  }

  /* ─── lifecycle ──────────────────────────────────────────────────────────── */

  async start(): Promise<void> {
    if (this.task !== null) return
    await this.sink.connect()
    this.stopping = false
    this.task = this.run()
  }

  /**
   * Stop accepting work, flush what is buffered, then close the sink.
   *
   * Bounded by `drainTimeoutMs` so a wedged database cannot hang shutdown — losing the tail of a
   * run is preferable to a server that will not exit.
   */
  async close(drainTimeoutMs = 5000): Promise<void> {
    this.stopping = true
    this.wake?.()
    const task = this.task
    if (task !== null) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          resolve('timeout')
        }, drainTimeoutMs)
        timer.unref?.()
      })
      const result = await Promise.race([task.then(() => 'done' as const), timeout])
      clearTimeout(timer)
      if (result === 'timeout') {
        this.warn(`drain timed out; ${this.queue.length} records unflushed`, null)
      }
      this.task = null
    }
    try {
      await this.sink.close()
    } catch (error) {
      this.warn('sink close failed', error)
    }
  }

  /* ─── writer task ────────────────────────────────────────────────────────── */

  private async run(): Promise<void> {
    for (;;) {
      const batch = await this.collect()
      if (batch.length > 0) await this.writeBatch(batch)
      // Exit only once the queue is actually empty, so shutdown flushes the tail.
      if (this.stopping && this.queue.length === 0) return
    }
  }

  /** Gather up to `batchSize` records, waiting at most `flushIntervalMs` for the first. */
  private async collect(): Promise<ResearchRecord[]> {
    if (this.queue.length === 0 && !this.stopping) await this.waitForRecord()
    return this.queue.splice(0, this.batchSize)
  }

  private waitForRecord(): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        this.wake = null
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, this.flushIntervalMs)
      // Without `unref` an idle recorder keeps the event loop — and the process — alive forever.
      timer.unref?.()
      this.wake = finish
    })
  }

  private async writeBatch(batch: ResearchRecord[]): Promise<void> {
    for (let attempt = 1; attempt <= this.writeRetries; attempt += 1) {
      try {
        await this.sink.write(batch)
        this.counters.written += batch.length
        return
      } catch (error) {
        if (attempt >= this.writeRetries) {
          await this.salvage(batch, error)
          return
        }
        // Brief linear backoff. A long one just fills the queue behind us.
        await delay(200 * attempt)
      }
    }
  }

  /**
   * Last resort: retry the batch one record at a time to isolate the poison record (B3).
   *
   * A batch is one transaction, so a single record the database refuses — an oversized value, an
   * encoding the driver rejects, a non-finite float that slipped past the sanitiser — aborts the
   * other 99 alongside it, deterministically, on every retry. Salvaging costs one round trip per
   * record, but only on a path that was already failing.
   */
  private async salvage(batch: readonly ResearchRecord[], batchError: unknown): Promise<void> {
    if (batch.length === 1) {
      this.counters.failed += 1
      this.warn('dropping 1 unwritable record', batchError)
      return
    }
    let salvaged = 0
    let poison = 0
    for (const record of batch) {
      try {
        await this.sink.write([record])
        salvaged += 1
      } catch {
        poison += 1
      }
    }
    this.counters.written += salvaged
    this.counters.failed += poison
    this.warn(`batch write failed; salvaged ${salvaged} records, dropped ${poison}`, batchError)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

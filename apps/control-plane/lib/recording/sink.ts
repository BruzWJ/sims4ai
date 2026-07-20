/**
 * Postgres sink for the research record.
 *
 * Runs ONLY on the writer task — never on the request path — so unlike everything else in this
 * folder it is allowed to block and allowed to throw. The writer needs it to throw: that is what
 * drives the retry-then-salvage path in `writer.ts` (B3).
 *
 * The two rules that matter here, both from docs/PORTING.md §C:
 *
 * - **C2 — dimensions resolve in their own COMMITTED transaction, before the facts.** Resolving
 *   `sim`/`run` inside the fact transaction and caching the ids there means a rolled-back batch
 *   undoes the dimension INSERTs while the in-process cache happily keeps the ids. Fact tables
 *   carry no FK on `sim_uid`, so every later row for that Sim is written as a silent orphan and
 *   joining facts to the model that produced them returns nothing — the run loses exactly the
 *   attribution this system exists to capture. Five reviewers found this independently; it is the
 *   single most-reported defect in the original. The same rule governs the blob seen-cache:
 *   remember a digest only once the transaction that stored the body has committed.
 * - **C3 — no foreign keys between fact tables.** `decision.event_uid` is a soft link. With real
 *   FKs one lost event batch cascades into rejecting every decision that referenced it, turning
 *   partial data loss into total loss.
 */
import { createHash } from 'node:crypto'

import { sql } from 'drizzle-orm'

import type { Db } from '../../../../packages/db/index'
import {
  decision as decisionTable,
  gameEvent,
  llmCall as llmCallTable,
  observation as observationTable,
  session as sessionTable,
  textBlob,
  toolCall as toolCallTable,
} from '../../../../packages/db/index'

import {
  blobByteLength,
  jsonSafe,
  stableStringify,
  uuidv7,
  type ResearchRecord,
  type TextBlob,
} from './models'

/**
 * The storage half, separated from the queueing half.
 *
 * Sinks *may* block and *may* raise — they run on the writer task. Writing in batches is
 * expected; the queue hands over whatever has accumulated.
 */
export interface RecordSink {
  connect(): Promise<void>
  write(records: readonly ResearchRecord[]): Promise<void>
  close(): Promise<void>
}

/** What a recorded run is *of*. Changing any of it opens a new run — see {@link configDigest}. */
export interface RunMeta {
  label?: string | null | undefined
  provider?: string | null | undefined
  /** Must be the model as RESOLVED, never an unexpanded `${ENV_VAR}` — that collapses every model into one run. */
  model?: string | null | undefined
  params?: Record<string, unknown> | null | undefined
  codeVersion?: string | null | undefined
  sidecarVersion?: string | null | undefined
}

/**
 * Everything that could change the Sim's behaviour but is not the model itself (C6).
 *
 * A run is keyed by (sim, model, **config digest**). Keying on the model alone was not enough:
 * `params` and `codeVersion` were written only on the very first INSERT, so changing the act
 * threshold, the memory provider, or the code itself silently continued the *old* run under its
 * *old* recorded config — and every later comparison attributed the new behaviour to a
 * configuration that was no longer in effect. A config change now opens a new run, which is the
 * honest thing to compare.
 */
export function configDigest(meta: RunMeta): string {
  const canonical = stableStringify({
    params: meta.params ?? {},
    codeVersion: meta.codeVersion ?? '',
    provider: meta.provider ?? '',
  })
  return sha256Hex(canonical ?? '').slice(0, 16)
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

interface Dimension {
  simUid: string
  runId: string
}

export interface PostgresSinkOptions {
  runMeta?: RunMeta | undefined
  /** Bounded so a long-lived process cannot grow a digest set without limit. */
  blobCacheSize?: number | undefined
}

const SCOPE_SEP = '\u001F'
const scopeKey = (playerId: string, simId: string): string => `${playerId}${SCOPE_SEP}${simId}`

export class PostgresSink implements RecordSink {
  private readonly db: Db
  private readonly runMeta: RunMeta
  private readonly model: string
  private readonly digest: string
  private readonly blobCacheSize: number

  /** Populated ONLY after the dimension transaction commits — C2. */
  private readonly simUids = new Map<string, string>()
  private readonly runIds = new Map<string, string>()
  /** Insertion-ordered Map used as an LRU; populated ONLY after the fact transaction commits — C2. */
  private readonly seenBlobs = new Map<string, true>()

  sessionId: string | null = null

  constructor(db: Db, options: PostgresSinkOptions = {}) {
    // Shares the app's single pool deliberately. A second pool to the same server would double
    // the connection count for no benefit and can deadlock the writer against the request path
    // under saturation.
    this.db = db
    this.runMeta = options.runMeta ?? {}
    this.model = String(this.runMeta.model ?? '')
    this.digest = configDigest(this.runMeta)
    this.blobCacheSize = options.blobCacheSize ?? 4096
  }

  async connect(): Promise<void> {
    // One row per server PROCESS, so a behavioural break can be attributed to a restart rather
    // than to the model. Spans every Sim the process sees, so it is not keyed by sim — and the
    // guard keeps a retried startup from splitting one process across two session rows, which
    // would make exactly the restart signal this table exists for unreadable.
    if (this.sessionId !== null) return
    const sessionId = uuidv7()
    await this.db.insert(sessionTable).values({
      sessionId,
      sidecarVersion: String(this.runMeta.sidecarVersion ?? ''),
      codeVersion: String(this.runMeta.codeVersion ?? ''),
      meta: jsonSafe(this.runMeta),
    })
    this.sessionId = sessionId
  }

  async close(): Promise<void> {
    // The pool belongs to the app, not to us — closing it here would take the operational ledger
    // down with the recorder.
    if (this.sessionId === null) return
    await this.db.execute(sql`
      UPDATE research.session SET ended_at = now() WHERE session_id = ${this.sessionId}::uuid`)
  }

  /**
   * Write one batch: dimensions first in their own committed transaction, then the facts.
   *
   * Dimensions are idempotent upserts, so committing them separately is safe on retry — which is
   * what makes the C2 split affordable.
   */
  async write(records: readonly ResearchRecord[]): Promise<void> {
    if (records.length === 0) return

    const dims = await this.resolveDimensions(records)
    const blobs = this.collectBlobs(records)

    await this.db.transaction(async (tx) => {
      if (blobs.length > 0) {
        await tx
          .insert(textBlob)
          .values(
            blobs.map((b) => ({
              digest: b.digest,
              body: b.body,
              byteLen: blobByteLength(b),
              kind: b.kind,
            })),
          )
          .onConflictDoNothing()
      }

      // Grouped so each table takes one round trip instead of one per record. The batch is a
      // single transaction either way, so this changes latency, not atomicity.
      const events: EventRow[] = []
      const decisions: DecisionRow[] = []
      const calls: LlmCallRow[] = []
      const tools: ToolCallRow[] = []
      const observations: ObservationRow[] = []

      for (const record of records) {
        const dim = dims.get(scopeKey(record.playerId, record.simId))
        if (dim === undefined) continue // unresolvable scope; the batch still writes the rest
        const runId = record.runId ?? dim.runId
        const sessionId = record.sessionId ?? this.sessionId
        switch (record.kind) {
          case 'event':
            events.push(eventRow(record, dim.simUid, runId, sessionId))
            break
          case 'decision':
            decisions.push(decisionRow(record, dim.simUid, runId, sessionId))
            break
          case 'llm_call':
            calls.push(llmCallRow(record, dim.simUid, runId, sessionId))
            break
          case 'tool_call':
            tools.push(toolCallRow(record, dim.simUid, runId, sessionId))
            break
          case 'observation':
            observations.push(observationRow(record, dim.simUid, runId, sessionId))
            break
        }
      }

      // Events before decisions so a reader following the soft `event_uid` link inside one
      // committed batch never sees a dangling reference.
      if (events.length > 0) await tx.insert(gameEvent).values(events).onConflictDoNothing()
      if (observations.length > 0) {
        await tx.insert(observationTable).values(observations).onConflictDoNothing()
      }
      if (decisions.length > 0) {
        await tx.insert(decisionTable).values(decisions).onConflictDoNothing()
      }
      if (calls.length > 0) await tx.insert(llmCallTable).values(calls).onConflictDoNothing()
      if (tools.length > 0) await tx.insert(toolCallTable).values(tools).onConflictDoNothing()
    })

    // C2: only now. A rolled-back batch must not leave us believing bodies are stored that never
    // were — every later record referencing those digests would be written with a dangling FK.
    this.rememberBlobs(blobs)
  }

  /* ─── dimensions ─────────────────────────────────────────────────────────── */

  /**
   * Resolve every (player, sim) in the batch to (simUid, runId), COMMITTING before any fact is
   * written, and populating the caches only after that commit. This is C2.
   */
  private async resolveDimensions(
    records: readonly ResearchRecord[],
  ): Promise<Map<string, Dimension>> {
    // Identity is per RECORD (C6), so a batch spanning two Sims on two different models
    // resolves two distinct runs rather than collapsing onto one.
    interface Pending {
      scope: [string, string]
      model: string
      digest: string
      /** Did this come from a record that actually carried an identity, or from the fallback? */
      explicit: boolean
    }
    const scopes = new Map<string, Pending>()
    for (const r of records) {
      const key = scopeKey(r.playerId, r.simId)
      const { model, digest } = this.identityOf(r)
      const explicit = r.runMeta !== undefined
      const prior = scopes.get(key)
      // Last-write-wins was wrong: a batch mixes records that carry an identity (the decision
      // path) with records that do not (a deferred tool result resolved from the trace index).
      // If the identity-less one happened to be last, the whole scope resolved to the PROCESS
      // default — model '' — and that Sim's rows were attributed to the wrong run. So an
      // explicit identity always wins, and only the first explicit one counts.
      if (prior !== undefined && (prior.explicit || !explicit)) continue
      scopes.set(key, { scope: [r.playerId, r.simId], model, digest, explicit })
    }

    const out = new Map<string, Dimension>()
    const missing: [string, string][] = []
    const cached: [string, string][] = []
    const identities = new Map<string, { model: string; digest: string }>()
    for (const [key, pending] of scopes) {
      identities.set(key, { model: pending.model, digest: pending.digest })
      const simUid = this.simUids.get(key)
      const runId = simUid === undefined
        ? undefined
        : this.runIds.get(this.runKey(simUid, pending.model, pending.digest))
      if (simUid !== undefined && runId !== undefined) {
        out.set(key, { simUid, runId })
        cached.push(pending.scope)
      } else {
        missing.push(pending.scope)
      }
    }

    // `last_seen` is refreshed for the cached scopes too. The original returned early on a full
    // cache hit, so `last_seen` only ever recorded the FIRST sighting per process — which made a
    // Sim that had been live for eight hours look abandoned.
    await this.touchSeen(cached)

    if (missing.length === 0) return out

    // Sorted so every writer acquires the per-sim advisory locks in the SAME order. One
    // transaction resolves several Sims and holds each lock until commit, so two writers that
    // walked a batch in different orders would deadlock — Postgres would detect it and abort one,
    // which the salvage path survives, but at the cost of a whole batch on a household with more
    // than one active Sim. Ordering it away is free.
    missing.sort((a, b) => scopeKey(...a).localeCompare(scopeKey(...b)))

    const resolved = new Map<string, Dimension>()
    await this.db.transaction(async (tx) => {
      for (const [playerId, simId] of missing) {
        const key = scopeKey(playerId, simId)
        const id = identities.get(key) ?? { model: this.model, digest: this.digest }
        const simUid = await upsertSim(tx, playerId, simId)
        const runId = await this.resolveRun(tx, simUid, id.model, id.digest)
        resolved.set(key, { simUid, runId })
      }
    })

    // Committed — only now is it safe to remember these (C2).
    for (const [key, dim] of resolved) {
      const id = identities.get(key) ?? { model: this.model, digest: this.digest }
      this.simUids.set(key, dim.simUid)
      this.runIds.set(this.runKey(dim.simUid, id.model, id.digest), dim.runId)
      out.set(key, dim)
    }
    return out
  }

  /**
   * The run identity for one record — C6.
   *
   * Falls back to the process-wide RunMeta only when the record carries none (a Sim with no
   * model configured cannot act anyway). `codeVersion` always comes from the process: it
   * describes the server, not the Sim.
   */
  private identityOf(record: ResearchRecord): { model: string; digest: string } {
    const meta = record.runMeta
    if (meta === undefined) return { model: this.model, digest: this.digest }
    const merged: RunMeta = {
      provider: meta.provider ?? this.runMeta.provider ?? null,
      model: meta.model ?? this.runMeta.model ?? null,
      params: meta.params ?? this.runMeta.params ?? {},
      codeVersion: this.runMeta.codeVersion ?? null,
    }
    return { model: String(merged.model ?? ''), digest: configDigest(merged) }
  }

  private runKey(simUid: string, model: string, digest: string): string {
    // C6: the run identity is (sim, model, config digest), so the cache key must be too.
    return `${simUid}${SCOPE_SEP}${model}${SCOPE_SEP}${digest}`
  }

  private async touchSeen(scopes: readonly [string, string][]): Promise<void> {
    if (scopes.length === 0) return
    try {
      const pairs = scopes.map(([p, s]) => sql`(${p}, ${s})`)
      await this.db.execute(sql`
        UPDATE research.sim SET last_seen = now()
        WHERE (player_id, sim_id) IN (${sql.join(pairs, sql`, `)})`)
    } catch {
      // A stale timestamp is cosmetic. It must never fail a batch of real facts.
    }
  }

  /**
   * Resolve the open run for this Sim, opening one on first sight.
   *
   * Resolved HERE — on the writer task — rather than on the request path, because it costs a
   * round trip and the decision loop may never wait on the database.
   *
   * The Python original relied on a partial unique index (`... WHERE status = 'running'`) to make
   * this a single atomic upsert. That index is not in the Drizzle schema, and this module does not
   * own the schema, so atomicity comes from a transaction-scoped advisory lock instead: it is
   * released on commit, costs one statement, and — unlike the SELECT-then-INSERT it guards — is
   * safe across processes, which matters because two servers may share this database during the
   * port. Do NOT drop the lock and keep the read; that is the C1 defect wearing a different hat.
   */
  private async resolveRun(
    tx: Tx, simUid: string, model: string, digest: string,
  ): Promise<string> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.runKey(simUid, model, digest)}, 0))`)

    const existing = await tx.execute(sql`
      SELECT run_id FROM research.run
      WHERE sim_uid = ${simUid}::uuid
        AND coalesce(model, '') = ${model}
        AND config_digest = ${digest}
        AND status = 'running'
      ORDER BY started_at DESC
      LIMIT 1`)
    const found = (existing as unknown as { run_id: string }[])[0]
    if (found !== undefined) return String(found.run_id)

    const runId = uuidv7()
    const inserted = await tx.execute(sql`
      INSERT INTO research.run
        (run_id, sim_uid, label, provider, model, params, code_version, config_digest)
      VALUES (${runId}::uuid, ${simUid}::uuid, ${this.runMeta.label ?? null},
              ${this.runMeta.provider ?? null}, ${model},
              ${JSON.stringify(jsonSafe(this.runMeta.params ?? {}))}::jsonb,
              ${this.runMeta.codeVersion ?? null}, ${digest})
      RETURNING run_id`)
    const row = (inserted as unknown as { run_id: string }[])[0]
    return row === undefined ? runId : String(row.run_id)
  }

  /* ─── blobs ──────────────────────────────────────────────────────────────── */

  /** Pull every blob out of a batch, skipping digests already stored this process. */
  private collectBlobs(records: readonly ResearchRecord[]): TextBlob[] {
    const out = new Map<string, TextBlob>()
    for (const r of records) {
      for (const b of blobsOf(r)) {
        if (b !== null && !this.seenBlobs.has(b.digest) && !out.has(b.digest)) {
          out.set(b.digest, b)
        }
      }
    }
    return [...out.values()]
  }

  private rememberBlobs(blobs: readonly TextBlob[]): void {
    for (const b of blobs) {
      // Delete-then-set moves the key to the end: a Map iterates in insertion order, which is
      // what makes the eviction below LRU rather than arbitrary.
      this.seenBlobs.delete(b.digest)
      this.seenBlobs.set(b.digest, true)
    }
    while (this.seenBlobs.size > this.blobCacheSize) {
      const oldest = this.seenBlobs.keys().next()
      if (oldest.done === true) break
      this.seenBlobs.delete(oldest.value)
    }
  }
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

function blobsOf(r: ResearchRecord): (TextBlob | null)[] {
  switch (r.kind) {
    case 'event':
      return [r.actions]
    case 'decision':
      return [r.actionMenu]
    case 'llm_call':
      return [r.messages, r.responseText, r.reasoningText, ...r.promptLayers]
    case 'observation':
      return [r.sheet, r.context]
    default:
      return []
  }
}

async function upsertSim(tx: Tx, playerId: string, simId: string): Promise<string> {
  const rows = await tx.execute(sql`
    INSERT INTO research.sim (sim_uid, player_id, sim_id, last_seen)
    VALUES (${uuidv7()}::uuid, ${playerId}, ${simId}, now())
    ON CONFLICT (player_id, sim_id) DO UPDATE SET last_seen = now()
    RETURNING sim_uid`)
  const row = (rows as unknown as { sim_uid: string }[])[0]
  if (row === undefined) throw new Error(`failed to resolve research.sim for ${playerId}/${simId}`)
  return String(row.sim_uid)
}

/* ─── row mapping ──────────────────────────────────────────────────────────── */

type EventRow = typeof gameEvent.$inferInsert
type DecisionRow = typeof decisionTable.$inferInsert
type LlmCallRow = typeof llmCallTable.$inferInsert
type ToolCallRow = typeof toolCallTable.$inferInsert
type ObservationRow = typeof observationTable.$inferInsert

function eventRow(
  r: Extract<ResearchRecord, { kind: 'event' }>,
  simUid: string,
  runId: string | null,
  sessionId: string | null,
): EventRow {
  return {
    eventUid: r.eventUid,
    ts: r.ts,
    runId,
    sessionId,
    simUid,
    eventId: r.eventId,
    requestId: r.requestId,
    type: r.type,
    routine: r.routine,
    dedupeKey: r.dedupeKey,
    onLot: r.onLot,
    gameSpeed: r.gameSpeed,
    ...clockColumns(r.clock),
    payload: jsonSafe(r.payload), // B4
    actions: r.actions?.digest ?? null,
  }
}

function decisionRow(
  r: Extract<ResearchRecord, { kind: 'decision' }>,
  simUid: string,
  runId: string | null,
  sessionId: string | null,
): DecisionRow {
  return {
    decisionUid: r.decisionUid,
    ts: r.ts,
    runId,
    sessionId,
    simUid,
    eventUid: r.eventUid, // soft link, no FK — C3
    requestId: r.requestId,
    trigger: r.trigger,
    outcome: r.outcome,
    usedLlm: r.usedLlm,
    actionId: r.actionId,
    actionLabel: r.actionLabel,
    reason: r.reason,
    latencyMs: r.latencyMs,
    actionsOffered: r.actionsOffered,
    actionsBlocked: r.actionsBlocked,
    actionsRanked: r.actionsRanked,
    actionMenu: r.actionMenu?.digest ?? null,
    error: r.error,
    simDay: r.clock.simDay,
    simHour: r.clock.simHour,
    // The monotonic clock. It was already carried on `clock` and dropped here, so the only field
    // that can order a life or detect a reload never reached the table that needed it.
    absTicks: r.clock.absTicks,
    saveGen: r.clock.saveGen,
  }
}

function llmCallRow(
  r: Extract<ResearchRecord, { kind: 'llm_call' }>,
  simUid: string,
  runId: string | null,
  sessionId: string | null,
): LlmCallRow {
  return {
    callUid: r.callUid,
    ts: r.ts,
    runId,
    sessionId,
    simUid,
    decisionUid: r.decisionUid,
    provider: r.provider,
    model: r.model,
    generationId: r.generationId,
    finishReason: r.finishReason,
    attempt: r.attempt,
    latencyMs: r.latencyMs,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    totalTokens: r.totalTokens,
    reasoningTokens: r.reasoningTokens,
    cachedPromptTokens: r.cachedPromptTokens,
    // A1: a STRING all the way into the numeric column. Drizzle's `numeric` maps to string
    // precisely so no float ever touches money.
    costUsd: r.costUsd,
    outcome: r.outcome,
    error: r.error,
    // Only the layer manifest is inlined; the bodies live once in `text_blob`.
    promptLayers: r.promptLayers.map((b) => ({
      kind: b.kind,
      digest: b.digest,
      len: blobByteLength(b),
    })),
    messages: r.messages?.digest ?? null,
    responseText: r.responseText?.digest ?? null,
    reasoningText: r.reasoningText?.digest ?? null,
    rawUsage: r.rawUsage === null ? null : jsonSafe(r.rawUsage),
  }
}

function toolCallRow(
  r: Extract<ResearchRecord, { kind: 'tool_call' }>,
  simUid: string,
  runId: string | null,
  sessionId: string | null,
): ToolCallRow {
  return {
    toolUid: r.toolUid,
    ts: r.ts,
    runId,
    sessionId,
    simUid,
    decisionUid: r.decisionUid,
    requestId: r.requestId,
    toolCallId: r.toolCallId,
    name: r.name,
    args: jsonSafe(r.args),
    status: r.status,
    ok: r.ok,
    result: r.result === null ? null : jsonSafe(r.result),
    error: r.error,
    latencyMs: r.latencyMs,
  }
}

function observationRow(
  r: Extract<ResearchRecord, { kind: 'observation' }>,
  simUid: string,
  runId: string | null,
  sessionId: string | null,
): ObservationRow {
  return {
    obsUid: r.obsUid,
    ts: r.ts,
    runId,
    sessionId,
    simUid,
    eventUid: r.eventUid,
    simName: r.simName,
    age: r.age,
    mood: r.mood,
    moodIntensity: r.moodIntensity,
    needs: jsonSafe(r.needs),
    career: r.career === null ? null : jsonSafe(r.career),
    location: r.location,
    money: r.money,
    sheet: r.sheet?.digest ?? null,
    context: r.context?.digest ?? null,
    simDay: r.clock.simDay,
    simHour: r.clock.simHour,
    saveGen: r.clock.saveGen,
  }
}

/** Only `game_event` keeps `abs_ticks`; the rest carry the coarse clock. C4 either way. */
function clockColumns(clock: {
  simDay: number | null
  simHour: number | null
  absTicks: number | null
  saveGen: string
}): { simDay: number | null; simHour: number | null; absTicks: number | null; saveGen: string } {
  return {
    simDay: clock.simDay,
    simHour: clock.simHour,
    absTicks: clock.absTicks,
    saveGen: clock.saveGen,
  }
}

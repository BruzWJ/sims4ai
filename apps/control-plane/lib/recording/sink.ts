/**
 * Postgres sink for the research record.
 *
 * Runs ONLY on the writer task — never on the request path — so unlike everything else in this
 * folder it is allowed to block and allowed to throw. The writer needs it to throw: that is what
 * drives the retry-then-salvage path in `writer.ts` (B3).
 *
 * The two rules that matter here are the durability boundaries in docs/ARCHITECTURE.md §7:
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
import { sql } from 'drizzle-orm'

import type { Db } from '../../../../packages/db/index'
import {
  decision as decisionTable,
  gameEvent,
  llmCall as llmCallTable,
  observation as observationTable,
  runtimeHealth as runtimeHealthTable,
  scopeKey,
  session as sessionTable,
  textBlob,
  toolCall as toolCallTable,
} from '../../../../packages/db/index'

import {
  blobByteLength,
  jsonSafe,
  uuidv7,
  type ResearchRecord,
  type RunIdentity,
  type TextBlob,
} from './models'
import { configDigest, type RunMeta } from './run'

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

interface Dimension {
  simUid: string
  runId: string | null
}

interface ResolvedIdentity {
  model: string
  digest: string
  meta: RunIdentity
}

interface SimDimensionSpec {
  playerId: string
  simId: string
  simName: string | null
  simNameObservedAt: Date | null
}

export interface PostgresSinkOptions {
  sessionMeta?: RunMeta | undefined
  /** Bounded so a long-lived process cannot grow a digest set without limit. */
  blobCacheSize?: number | undefined
}

const SCOPE_SEP = '\u001F'
const dimensionKey = (
  playerId: string, simId: string, identity: RunIdentity | undefined,
): string => `${scopeKey([playerId, simId])}${SCOPE_SEP}${
  identity === undefined ? '' : `${identity.model}${SCOPE_SEP}${identity.configDigest}`
}`

export class PostgresSink implements RecordSink {
  private readonly db: Db
  private readonly sessionMeta: RunMeta
  private readonly blobCacheSize: number

  /** Insertion-ordered Map used as an LRU; populated ONLY after the fact transaction commits — C2. */
  private readonly seenBlobs = new Map<string, true>()

  sessionId: string | null = null

  constructor(db: Db, options: PostgresSinkOptions = {}) {
    // Shares the app's single pool deliberately. A second pool to the same server would double
    // the connection count for no benefit and can deadlock the writer against the request path
    // under saturation.
    this.db = db
    this.sessionMeta = options.sessionMeta ?? {}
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
      codeVersion: this.sessionMeta.codeVersion ?? null,
      meta: jsonSafe(this.sessionMeta),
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
      const health: RuntimeHealthRow[] = []

      for (const record of records) {
        const dim = dims.get(dimensionKey(record.playerId, record.simId, record.runIdentity))
        if (dim === undefined) throw new Error('research fact dimension was not resolved')
        const runId = dim.runId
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
          case 'runtime_health':
            health.push(runtimeHealthRow(record, dim.simUid, runId, sessionId))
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
      if (health.length > 0) {
        await tx.insert(runtimeHealthTable).values(health).onConflictDoNothing()
        const invalidRunIds = [
          ...new Set(
            health.flatMap((row) => (!row.healthy && row.runId !== null ? [row.runId] : [])),
          ),
        ]
        if (invalidRunIds.length > 0) {
          await tx.execute(sql`
            UPDATE research.run
            SET valid = false,
                invalid_reason = coalesce(invalid_reason, 'required_mod_runtime_unhealthy')
            WHERE run_id IN (${sql.join(invalidRunIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`)
        }
      }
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
    const scopes = new Map<string, SimDimensionSpec>()
    const runs = new Map<string, {
      playerId: string
      simId: string
      identity: RunIdentity
      startedAt: Date
    }>()
    for (const record of records) {
      const skey = scopeKey([record.playerId, record.simId])
      let spec = scopes.get(skey)
      if (spec === undefined) {
        spec = {
          playerId: record.playerId, simId: record.simId,
          simName: null, simNameObservedAt: null,
        }
        scopes.set(skey, spec)
      }
      const observedName = record.kind === 'observation'
        && record.simName !== null && record.simName.trim() !== ''
        ? record.simName
        : null
      if (observedName !== null
          && (spec.simNameObservedAt === null || record.ts > spec.simNameObservedAt)) {
        spec.simName = observedName
        spec.simNameObservedAt = record.ts
      }
      if (record.runIdentity !== undefined) {
        const key = dimensionKey(record.playerId, record.simId, record.runIdentity)
        const prior = runs.get(key)
        if (prior === undefined || record.ts < prior.startedAt) {
          runs.set(key, {
            playerId: record.playerId,
            simId: record.simId,
            identity: record.runIdentity,
            startedAt: record.ts,
          })
        }
      }
    }
    const out = new Map<string, Dimension>()
    const orderedScopes = [...scopes.entries()].sort(([a], [b]) => a.localeCompare(b))
    const resolvedSims = new Map<string, string>()
    await this.db.transaction(async (tx) => {
      // One lock per Sim serializes all model/config transitions, including A and B arriving from
      // different writers. Scope order prevents multi-Sim batches from deadlocking each other.
      for (const [skey, spec] of orderedScopes) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${skey}, 0))`)
        const simUid = await upsertSim(tx, spec)
        resolvedSims.set(skey, simUid)
      }

      for (const [key, spec] of [...runs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const simUid = resolvedSims.get(scopeKey([spec.playerId, spec.simId]))
        if (simUid === undefined) continue
        out.set(key, {
          simUid,
          runId: await this.resolveRun(tx, simUid, spec.identity, spec.startedAt),
        })
      }
      for (const [skey, spec] of scopes) {
        const simUid = resolvedSims.get(skey)
        if (simUid !== undefined) {
          out.set(dimensionKey(spec.playerId, spec.simId, undefined), {
            simUid,
            runId: null,
          })
        }
      }
    })

    return out
  }

  private identityOf(meta: RunIdentity): ResolvedIdentity {
    return { model: meta.model, digest: meta.configDigest, meta }
  }

  private async resolveRun(
    tx: Tx,
    simUid: string,
    runIdentity: RunIdentity,
    startedAt: Date,
  ): Promise<string> {
    const identity = this.identityOf(runIdentity)
    const { model, digest, meta } = identity
    if (model === '' || digest === '' || configDigest(meta) !== digest) {
      throw new Error('research fact has an invalid run identity')
    }
    const runId = uuidv7(startedAt.getTime())
    const rows = (await tx.execute(sql`
      INSERT INTO research.run
        (run_id, sim_uid, label, provider, model, params, code_version, config_digest,
         started_at, status)
      VALUES (${runId}::uuid, ${simUid}::uuid, ${this.sessionMeta.label ?? null},
              ${meta.provider ?? null}, ${model},
              ${JSON.stringify(jsonSafe(meta.params))}::jsonb,
              ${meta.codeVersion ?? null}, ${digest}, ${startedAt.toISOString()}::timestamptz,
              'running')
      ON CONFLICT (sim_uid, model, config_digest) WHERE status = 'running'
      DO UPDATE SET started_at = least(research.run.started_at, EXCLUDED.started_at)
      RETURNING run_id`)) as unknown as { run_id: string }[]
    const row = rows[0]
    if (row === undefined) throw new Error('failed to resolve research.run identity')
    return row.run_id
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
      return []
    case 'llm_call':
      return [
        r.promptLayers,
        ...r.promptLayerBodies,
        r.messages,
        r.rawResponse,
        r.responseText,
        r.reasoningText,
      ]
    case 'observation':
      return [r.sheet, r.context]
    default:
      return []
  }
}

async function upsertSim(tx: Tx, spec: SimDimensionSpec): Promise<string> {
  const rows = await tx.execute(sql`
    INSERT INTO research.sim
      (sim_uid, player_id, sim_id, sim_name, sim_name_observed_at, last_seen)
    VALUES (${uuidv7()}::uuid, ${spec.playerId}, ${spec.simId}, ${spec.simName},
      ${spec.simNameObservedAt?.toISOString() ?? null}::timestamptz, now())
    ON CONFLICT (player_id, sim_id) DO UPDATE SET
      last_seen = now(),
      sim_name = CASE
        WHEN research.sim.sim_name_observed_at IS NULL
          OR EXCLUDED.sim_name_observed_at > research.sim.sim_name_observed_at THEN EXCLUDED.sim_name
        ELSE research.sim.sim_name
      END,
      sim_name_observed_at = greatest(
        research.sim.sim_name_observed_at, EXCLUDED.sim_name_observed_at)
    RETURNING sim_uid`)
  const row = (rows as unknown as { sim_uid: string }[])[0]
  if (row === undefined)
    throw new Error(`failed to resolve research.sim for ${spec.playerId}/${spec.simId}`)
  return row.sim_uid
}

/* ─── row mapping ──────────────────────────────────────────────────────────── */

type EventRow = typeof gameEvent.$inferInsert
type DecisionRow = typeof decisionTable.$inferInsert
type LlmCallRow = typeof llmCallTable.$inferInsert
type ToolCallRow = typeof toolCallTable.$inferInsert
type ObservationRow = typeof observationTable.$inferInsert
type RuntimeHealthRow = typeof runtimeHealthTable.$inferInsert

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
    type: r.type,
    dedupeKey: r.dedupeKey,
    onLot: r.onLot,
    gameSpeed: r.gameSpeed,
    urgent: r.urgent,
    ...clockColumns(r.clock),
    payload: jsonSafe(r.payload), // B4
    actions: r.actions?.digest ?? null,
    actionsHealth: jsonSafe(r.actionsHealth),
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
    error: r.error,
    ...clockColumns(r.clock),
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
    promptLayers: r.promptLayers?.digest ?? null,
    messages: r.messages?.digest ?? null,
    rawResponse: r.rawResponse?.digest ?? null,
    responseText: r.responseText?.digest ?? null,
    reasoningText: r.reasoningText?.digest ?? null,
    rawUsage: r.rawUsage === null ? null : jsonSafe(r.rawUsage),
    ...clockColumns(r.clock),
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
    dispatchId: r.dispatchId,
    phase: r.phase,
    revision: r.revision,
    ts: r.ts,
    runId,
    sessionId,
    simUid,
    decisionUid: r.decisionUid,
    requestId: r.requestId,
    name: r.name,
    args: jsonSafe(r.args),
    status: r.status,
    result: r.result === null ? null : jsonSafe(r.result),
    error: r.error,
    latencyMs: r.latencyMs,
    ...clockColumns(r.clock),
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
    ...clockColumns(r.clock),
  }
}

function runtimeHealthRow(
  r: Extract<ResearchRecord, { kind: 'runtime_health' }>,
  simUid: string,
  runId: string | null,
  sessionId: string | null,
): RuntimeHealthRow {
  return {
    healthUid: r.healthUid,
    ts: r.ts,
    runId,
    sessionId,
    simUid,
    eventUid: r.eventUid,
    eventId: r.eventId,
    zoneGeneration: r.zoneGeneration,
    healthy: r.healthy,
    snapshot: jsonSafe(r.snapshot),
    ...clockColumns(r.clock),
  }
}

/** Project the complete current Sim clock onto every persisted research fact. */
function clockColumns(clock: {
  simDay: number | null
  simHour: number | null
  absTicks: number | null
}): { simDay: number | null; simHour: number | null; absTicks: number | null } {
  return {
    simDay: clock.simDay,
    simHour: clock.simHour,
    absTicks: clock.absTicks,
  }
}

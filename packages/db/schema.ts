/**
 * Drizzle schema — THE canonical definition of the database.
 *
 * This file owns the schema. `drizzle/` holds the generated migrations and they build the whole
 * thing from an empty database. There is no existing data or deployed instance to preserve.
 *
 * Three schemas, separated by criticality:
 *   sim.*      operational, synchronous, exact. Correctness primitives — dedupe, lease, latch.
 *              ALSO holds provider credentials, which is why the Arena UI's role is granted
 *              `research` only.
 *   research.* the experimental record. Append-only, written asynchronously in batches.
 *
 * See docs/ARCHITECTURE.md §7-§9 for the canonical storage, recording, and safety invariants.
 */
import { relations, sql } from 'drizzle-orm'
import {
  bigint, boolean, check, doublePrecision, index, integer, jsonb, numeric, pgSchema,
  primaryKey, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'

export const sim = pgSchema('sim')
export const research = pgSchema('research')

/* ─── sim.* — operational ─────────────────────────────────────────────────────
 * Timestamps here are Unix-epoch `double precision`, NOT timestamptz: the code compares them
 * against a wall-clock number and a TTL in seconds. Swapping in timestamptz silently changes
 * every comparison. (The control-plane tables below DO use timestamptz — they are read by
 * humans, not by TTL arithmetic.)
 */

export const dedupe = sim.table('dedupe', {
  scope: text('scope').notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  eventId: text('event_id'),
  claimedAt: doublePrecision('claimed_at').notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.scope, t.dedupeKey] }) }))

/** Technical request/response receipts for transport-safe event and chat replay. */
export const ingressReceipt = sim.table('ingress_receipt', {
  kind: text('kind').notNull(),
  userId: text('user_id').notNull(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  requestId: text('request_id').notNull(),
  requestHash: text('request_hash').notNull(),
  claimToken: uuid('claim_token'),
  receivedAt: doublePrecision('received_at').notNull(),
  claimedAt: doublePrecision('claimed_at').notNull(),
  responseJson: text('response_json'),
  httpStatus: integer('http_status'),
  provider: text('provider'),
  completedAt: doublePrecision('completed_at'),
}, (t) => ({
  pk: primaryKey({
    columns: [t.kind, t.userId, t.playerId, t.simId, t.requestId],
  }),
  responseShapeCheck: check('ingress_receipt_response_shape_check', sql`
    (${t.responseJson} IS NULL AND ${t.httpStatus} IS NULL AND ${t.completedAt} IS NULL)
    OR (${t.responseJson} IS NOT NULL AND ${t.httpStatus} IS NOT NULL
        AND ${t.completedAt} IS NOT NULL AND ${t.claimToken} IS NULL)`),
}))

/**
 * Every RESPONDED decision, durable and synchronous — the source of RECENT LIFE.
 *
 * This lives in `sim.*`, NOT `research.*`, precisely because the prompt depends on it: the agent's
 * whole current-week narrative is rebuilt from these rows every turn, and a batched writer that may
 * drop a row would punch a hole in the Sim's memory indistinguishable from real decay. `research.*`
 * still holds the raw event/decision record for analysis; this is the operational memory.
 *
 * One row per responded turn — an act, a thought, or a noop. `description` is the agent's own
 * first-person line (null for autopilot acts, which render as the bare `actionLabel`). `status` is
 * written back later, keyed by `eventId`, when the game reports the outcome. `causedBy` links a
 * consequence turn back to the action that produced it (the causal chain).
 */
export const decisionLog = sim.table('decision_log', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  scope: text('scope').notNull(),
  eventId: text('event_id'),
  /** Server-owned wire dispatch UUID; globally unique across Sims, lanes, requests, and hops. */
  dispatchId: uuid('dispatch_id'),
  /** Stable semantic source, e.g. a model turn, drive fallback, or witnessed engine autonomy. */
  source: text('source'),
  /** Event-scoped identity for operational entries that must survive request retries exactly once. */
  idempotencyKey: text('idempotency_key'),
  trigger: text('trigger'),
  actionHash: text('action_hash'),
  actionLabel: text('action_label'),
  description: text('description'),
  usedLlm: boolean('used_llm'),
  causedBy: text('caused_by'),
  status: text('status'),
  absTicks: bigint('abs_ticks', { mode: 'number' }),
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  ts: doublePrecision('ts').notNull(),
}, (t) => ({
  statusCheck: check('decision_log_status_check', sql`
    ${t.status} IS NULL OR ${t.status} IN ('acted', 'failed', 'gone', 'unavailable')`),
  scopeIdx: index('decision_log_scope_idx').on(t.scope, t.id.desc()),
  eventIdx: index('decision_log_event_idx').on(t.scope, t.eventId),
  dispatchUq: uniqueIndex('decision_log_dispatch_uq')
    .on(t.dispatchId)
    .where(sql`${t.dispatchId} IS NOT NULL`),
  idempotencyUq: uniqueIndex('decision_log_idempotency_uq')
    .on(t.scope, t.idempotencyKey)
    .where(sql`${t.idempotencyKey} IS NOT NULL`),
}))

export const lease = sim.table('lease', {
  scope: text('scope').primaryKey(),
  requestId: text('request_id').notNull(),
  expiresAt: doublePrecision('expires_at').notNull(),
})

/**
 * Rate counter ONLY — timestamps, no cost or outcome. Cost lives once in `research.llm_call`;
 * current physical-attempt outcome lives once in `sim.provider_attempt`. This table exists
 * separately because the per-hour gate must count every admitted attempt synchronously.
 */
export const llmCallCounter = sim.table('llm_call', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  scope: text('scope').notNull(),
  ts: doublePrecision('ts').notNull(),
}, (t) => ({
  scopeTsIdx: index('llm_call_scope_ts_idx').on(t.scope, t.ts),
}))

/**
 * Current synchronous provider evidence for one Sim scope.
 *
 * This is operational state, not research telemetry: status must remain truthful when the
 * asynchronous research writer is delayed or drops a batch. Replacing by scope makes a provider,
 * credential, endpoint, model, or run change immediately non-green until that exact configuration
 * completes a physical request.
 */
export const providerAttempt = sim.table('provider_attempt', {
  scope: text('scope').primaryKey(),
  attemptId: bigint('attempt_id', { mode: 'number' }).notNull(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  providerConfigDigest: text('provider_config_digest').notNull(),
  runConfigDigest: text('run_config_digest').notNull(),
  retryOrdinal: integer('retry_ordinal').notNull(),
  outcome: text('outcome').notNull(),
  error: text('error'),
  startedAt: doublePrecision('started_at').notNull(),
  completedAt: doublePrecision('completed_at'),
  updatedAt: doublePrecision('updated_at').notNull(),
}, (t) => ({
  attemptUq: uniqueIndex('provider_attempt_attempt_uq').on(t.attemptId),
  retryCheck: check('provider_attempt_retry_check', sql`${t.retryOrdinal} >= 1`),
  digestCheck: check('provider_attempt_digest_check', sql`
    ${t.providerConfigDigest} ~ '^[0-9a-f]{64}$'
    AND ${t.runConfigDigest} ~ '^[0-9a-f]{64}$'`),
  outcomeCheck: check('provider_attempt_outcome_check', sql`
    (${t.outcome} = 'pending' AND ${t.error} IS NULL AND ${t.completedAt} IS NULL)
    OR (${t.outcome} = 'ok' AND ${t.error} IS NULL AND ${t.completedAt} IS NOT NULL)
    OR (${t.outcome} = 'error' AND ${t.error} IS NOT NULL
        AND length(${t.error}) BETWEEN 1 AND 300 AND ${t.completedAt} IS NOT NULL)`),
}))

/**
 * Parked agent state for the tool round-trip: dispatched on one request, reported on a later one.
 *
 * A result handler claims the row without deleting it.  Settlement atomically replaces the active
 * state (for another hop) or completes it and appends an outcome receipt.  Receipts make a retry
 * after a lost HTTP response replay the response instead of dispatching the action a second time.
 */
export const pending = sim.table('pending', {
  requestId: text('request_id').primaryKey(),
  userId: text('user_id').notNull(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  stateJson: text('state_json'),
  receiptsJson: text('receipts_json').notNull().default('{}'),
  version: integer('version').notNull().default(0),
  claimToken: uuid('claim_token'),
  claimedAt: doublePrecision('claimed_at'),
  parkedAt: doublePrecision('parked_at').notNull(),
  completedAt: doublePrecision('completed_at'),
})

/* ─── auth.* — tenancy ─────────────────────────────────────────────────────────
 * better-auth owns `user`/`session`/`account`/`verification`; those tables are generated by its
 * CLI and are not redefined here. What IS here is the link from a tenant to their Sims and to
 * their provider credentials.
 *
 * SECURITY — the load-bearing rule of the whole multi-tenant design:
 *   Tenancy comes from the AUTHENTICATED API KEY, never from the request body.
 * The mod sends `player_id` in its payload, but that is user-controlled input: anyone holding a
 * valid key could name another tenant's player_id and read or write their Sim. The server must
 * resolve `userId` from the verified key and use THAT, treating the body's scope as untrusted.
 * See `resolveTenant()` in src/lib/auth.ts.
 */

export const authSchema = pgSchema('auth')

/** Per-user provider credentials. Never in `research`, which the Arena UI can read. */
export const userSetting = sim.table('user_setting', {
  userId: text('user_id').notNull(),
  key: text('key').notNull(),
  value: text('value'),
  isSecret: boolean('is_secret').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ pk: primaryKey({ columns: [t.userId, t.key] }) }))

/** First tenant to present a game install owns its player_id from then on. */
export const playerOwner = sim.table('player_owner', {
  playerId: text('player_id').primaryKey(),
  userId: text('user_id').notNull(),
  claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Latest generation-fenced in-game runtime health for the control plane. */
export const modHealth = sim.table('mod_health', {
  scope: text('scope').primaryKey(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  eventId: text('event_id').notNull(),
  zoneGeneration: integer('zone_generation'),
  healthy: boolean('healthy').notNull(),
  snapshot: jsonb('snapshot').notNull(),
  absTicks: bigint('abs_ticks', { mode: 'number' }),
  /** Mod capture time orders overlapping HTTP requests; arrival time cannot fence stale zones. */
  capturedAt: doublePrecision('captured_at').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ simIdx: uniqueIndex('mod_health_player_sim_uq').on(t.playerId, t.simId) }))

/* ─── sim.* — the control plane ────────────────────────────────────────────── */

/**
 * Per-Sim configuration, owned by the control-plane UI and read by the server on every event.
 *
 * Authenticated household sync registers each roster member as `unconfigured`; ordinary event and
 * chat traffic never creates control state. The Sim will not act until someone picks a model and
 * presses start. A newly observed household member must never silently start spending money.
 */
export const simConfig = sim.table('config', {
  /**
   * The owning tenant, resolved from the verified API key — NOT from the request body.
   */
  userId: text('user_id').notNull(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  simName: text('sim_name'),
  /**
   * The household this Sim lives in, as the game names it.
   *
   * Purely for grouping in the control plane: a player with several households otherwise gets one
   * flat list of names with no way to tell whose family is whose. It is NOT part of identity —
   * that stays `(player_id, sim_id)`, so a Sim keeps one continuous life when it moves house,
   * marries in, or is aged up out of one.
   *
   * Nullable because the game can have no active household while a zone is changing.
   */
  householdId: text('household_id'),
  householdName: text('household_name'),
  /** unconfigured → paused ⇄ enabled. Only `enabled` is lived by the model. */
  status: text('status').notNull().default('unconfigured'),
  provider: text('provider'),
  model: text('model'),
  maxLlmCallsPerHour: integer('max_llm_calls_per_hour'),
  /**
   * Minimum seconds between one response and the next. `null` means no pacing.
   *
   * The Sim's own tempo, and the only gate expressed in the Sim's terms rather than ours:
   * `max_llm_calls_per_hour` caps spend and `budget_usd` caps money, but neither stops a Sim
   * reacting to six things in the same second — which is what the world hook produces on a busy
   * lot, and which reads as a frantic person rather than a considered one.
   *
   * Per-Sim because tempo is part of what is being compared: a contemplative Sim and a twitchy
   * one are different lives, not different budgets.
   */
  minResponseIntervalS: integer('min_response_interval_s'),
  /** numeric, read as a string — never a float. See ARCHITECTURE.md §7. */
  budgetUsd: numeric('budget_usd', { precision: 12, scale: 4 }),
  params: jsonb('params').notNull().default({}),
  /**
   * The Sim's own understanding of itself — the "soul". WRITTEN BY THE AGENT, never a human: the
   * control plane displays it and the PATCH route refuses it. A soul a researcher wrote is not
   * evidence of anything a model did.
   *
   * It never restates what the game already supplies. Traits, aspiration, likes/dislikes, career
   * and skills all render live in the CHARACTER SHEET from `sim_context`; the soul is what the Sim
   * has CONCLUDED about those facts, which the game has no field for.
   */
  soul: text('soul'),
  memoryFlushIntervalDays: integer('memory_flush_interval_days').notNull().default(7),
  soulReflectionIntervalDays: integer('soul_reflection_interval_days').notNull().default(7),
  /** Monotonic exactly-once ordinals for the two independent scheduled turns. */
  memoryFlushPeriod: integer('memory_flush_period'),
  soulReflectionPeriod: integer('soul_reflection_period'),
  /**
   * Branch-local tick cutoffs. Unlike the forward-only ordinals, these rebase when a save reload
   * moves the game's clock backward, so replacement-timeline decisions remain visible and due.
   */
  memoryWindowStartTicks: bigint('memory_window_start_ticks', { mode: 'number' }),
  /** Highest decision_log.id already compressed into committed memory. */
  memoryCursorId: bigint('memory_cursor_id', { mode: 'number' }).notNull().default(0),
  soulReflectionAtTicks: bigint('soul_reflection_at_ticks', { mode: 'number' }),
  /** Last game tick observed by the scheduler; detects replacement-timeline rewinds. */
  scheduleObservedAtTicks: bigint('schedule_observed_at_ticks', { mode: 'number' }),
  /** Wall-clock capture order for rejecting late delivery before classifying a tick rewind. */
  scheduleCapturedAt: doublePrecision('schedule_captured_at'),
  /**
   * Highest memory-stage ordinal (0=infant … 6=elder) this Sim has been OBSERVED in — read from
   * the game's age, never computed from days. NULL = never seen. When the observed ordinal exceeds
   * this, the stage just left is summarised into a stage memory. See lib/life-stage.ts.
   */
  memoryStage: integer('memory_stage'),
  /**
   * abs_ticks at which the CURRENT memory_stage began, written by the SAME atomic statement that
   * moves memory_stage. NULL only while memory_stage is also NULL (never seen). Used to measure
   * the just-left stage's span at age-up (nowTicks − stageStartTicks) — which decides whether that
   * stage is long enough to be worth remembering. Measured, never read from the game's aging tuning
   * (that is player-configurable and gives the SCHEDULED length, not the length actually lived).
   */
  stageStartTicks: bigint('stage_start_ticks', { mode: 'number' }),
  firstSeen: timestamp('first_seen', { withTimezone: true }).notNull().defaultNow(),
  lastSeen: timestamp('last_seen', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.playerId, t.simId] }),
  statusCheck: check('config_status_check', sql`
    ${t.status} IN ('unconfigured', 'paused', 'enabled')`),
  enabledModelCheck: check('config_enabled_model_check', sql`
    ${t.status} <> 'enabled' OR ${t.model} IS NOT NULL`),
  memoryStageShapeCheck: check('config_memory_stage_shape_check', sql`
    (${t.memoryStage} IS NULL AND ${t.stageStartTicks} IS NULL)
    OR (${t.memoryStage} IS NOT NULL AND ${t.memoryStage} BETWEEN 0 AND 6
        AND ${t.stageStartTicks} IS NOT NULL)`),
  statusIdx: index('config_status_idx').on(t.status),
  userIdx: index('config_user_idx').on(t.userId),
}))

/**
 * Durable scheduled work for memory, soul, and life-stage transitions.
 *
 * `sim.config` contains only COMMITTED schedule boundaries.  A model call first reserves one row
 * here, then either commits its output and the corresponding config boundary in one transaction or
 * releases the same row for retry.  A crashed worker leaves a claim that becomes reclaimable after
 * `claim_expires_at`; the stable work id and window never change between attempts.
 */
export const scheduledWork = sim.table('scheduled_work', {
  workId: uuid('work_id').primaryKey().defaultRandom(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  /** memory | soul | stage. At most one pending job exists in each lane for a Sim. */
  lane: text('lane').notNull(),
  /** memory_period | soul_reflection | stage_transition. */
  kind: text('kind').notNull(),
  /** generate | await_memory | final_period | stage_summary. */
  phase: text('phase').notNull(),
  /** pending | completed | canceled. */
  state: text('state').notNull().default('pending'),
  /** Stable exact input window. Stage transitions also carry their observed transition tick. */
  windowStartTicks: bigint('window_start_ticks', { mode: 'number' }).notNull(),
  windowEndTicks: bigint('window_end_ticks', { mode: 'number' }).notNull(),
  /** RECENT LIFE cutoff captured with the reservation, independent of the lane's cadence window. */
  inputStartTicks: bigint('input_start_ticks', { mode: 'number' }).notNull(),
  /** Exact operational-journal window; ticks alone cannot partition rows sharing one game tick. */
  inputStartDecisionId: bigint('input_start_decision_id', { mode: 'number' }).notNull(),
  inputEndDecisionId: bigint('input_end_decision_id', { mode: 'number' }).notNull(),
  period: integer('period'),
  fromStage: integer('from_stage'),
  toStage: integer('to_stage'),
  stageStartedTicks: bigint('stage_started_ticks', { mode: 'number' }),
  transitionTicks: bigint('transition_ticks', { mode: 'number' }),
  /** Exact final-period sub-window when a stage transition requires one. */
  finalPeriodStartTicks: bigint('final_period_start_ticks', { mode: 'number' }),
  finalPeriodEndTicks: bigint('final_period_end_ticks', { mode: 'number' }),
  finalPeriodStartDecisionId: bigint('final_period_start_decision_id', { mode: 'number' }),
  finalPeriodEndDecisionId: bigint('final_period_end_decision_id', { mode: 'number' }),
  dependsOnWorkId: uuid('depends_on_work_id'),
  /** True only when this exact teen reflection's game write was reported as acted. */
  aspirationApplied: boolean('aspiration_applied').notNull().default(false),
  /** Exact soul text committed by this reflection; retained when a rewind cancels its timeline. */
  reflectedSoul: text('reflected_soul'),
  claimToken: uuid('claim_token'),
  claimOwner: text('claim_owner'),
  claimExpiresAt: doublePrecision('claim_expires_at'),
  attemptCount: integer('attempt_count').notNull().default(0),
  lastAttemptAt: doublePrecision('last_attempt_at'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  activeLaneUq: uniqueIndex('scheduled_work_active_lane_uq')
    .on(t.playerId, t.simId, t.lane)
    .where(sql`${t.state} = 'pending'`),
  claimExpiryIdx: index('scheduled_work_claim_expiry_idx')
    .on(t.state, t.claimExpiresAt),
  aspirationAppliedShapeCheck: check('scheduled_work_aspiration_applied_shape_check', sql`
    NOT ${t.aspirationApplied}
    OR (${t.lane} = 'soul' AND ${t.kind} = 'soul_reflection'
        AND ${t.dependsOnWorkId} IS NOT NULL)`),
  reflectedSoulOwnerCheck: check('scheduled_work_reflected_soul_owner_check', sql`
    ${t.reflectedSoul} IS NULL
    OR (${t.lane} = 'soul' AND ${t.kind} = 'soul_reflection'
        AND ${t.state} IN ('completed', 'canceled'))`),
  completedSoulResultCheck: check('scheduled_work_completed_soul_result_check', sql`
    NOT (${t.lane} = 'soul' AND ${t.kind} = 'soul_reflection' AND ${t.state} = 'completed')
    OR ${t.reflectedSoul} IS NOT NULL`),
}))

/**
 * The Sim's practical, time-sensitive memory — what it DID and what HAPPENED. Distinct from the
 * `soul` (personality/self-reflection, not time-sensitive), which lives on `config`.
 *
 * Two kinds, both model-written:
 *   'period' — one summary of a configurable memory window.
 *   'stage'  — one lossy summary of a whole life stage, written on age-up from (prior-stage
 *              memory + that stage's weekly memories). The compression IS the forgetting.
 *
 * A prompt carries the last two stages' stage-memories + the current stage's weekly-memories + the
 * current live window (rebuilt from `sim.decision_log`, never stored here). In `sim.*`,
 * not `research.*`: it is read on the hot path and must not be dropped by a batch.
 */
export const simMemory = sim.table('memory', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  /** 'period' | 'stage'. */
  kind: text('kind').notNull(),
  /** The collapsed memory-stage this row belongs to: infant|toddler|child|teen|youngadult|adult|elder. */
  stage: text('stage').notNull(),
  /** The model-written summary — the only content. */
  body: text('body').notNull(),
  /** Period rows: the claimed memory period. NULL for stage rows. */
  period: integer('period'),
  /** Monotonic clock at write time — orders rows within a stage and survives save reloads. */
  absTicks: bigint('abs_ticks', { mode: 'number' }).notNull(),
  /** Rewinds retire discarded-future compression without deleting research-relevant history. */
  valid: boolean('valid').notNull().default(true),
  invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  kindCheck: check('memory_kind_check', sql`${t.kind} IN ('period', 'stage')`),
  stageCheck: check('memory_stage_check', sql`
    ${t.stage} IN ('infant', 'toddler', 'child', 'teen', 'youngadult', 'adult', 'elder')`),
  ticksCheck: check('memory_abs_ticks_check', sql`${t.absTicks} >= 0`),
  shapeCheck: check('memory_shape_check', sql`
    (${t.kind} = 'period' AND ${t.period} IS NOT NULL AND ${t.period} > 0)
    OR (${t.kind} = 'stage' AND ${t.period} IS NULL)`),
  simIdx: index('memory_sim_idx').on(t.playerId, t.simId, t.kind),
  // Exactly-once weekly: the DB backstop so a save reload re-entering a summarised week cannot
  // append a duplicate weekly row.
  periodUq: uniqueIndex('memory_period_uq')
    .on(t.playerId, t.simId, t.period)
    .where(sql`${t.kind} = 'period'`),
}))

/* ─── research.* — the experimental record ─────────────────────────────────── */

export const researchSim = research.table('sim', {
  simUid: uuid('sim_uid').primaryKey(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  simName: text('sim_name'),
  simNameObservedAt: timestamp('sim_name_observed_at', { withTimezone: true }),
  firstSeen: timestamp('first_seen', { withTimezone: true }).notNull().defaultNow(),
  lastSeen: timestamp('last_seen', { withTimezone: true }),
}, (t) => ({ uq: uniqueIndex('sim_player_sim_uq').on(t.playerId, t.simId) }))

/**
 * A run is THE unit of comparison: one Sim lived under one immutable model configuration.
 * The asynchronous research writer resolves this dimension by identity; it is never a request-path
 * correctness primitive.
 */
export const run = research.table('run', {
  runId: uuid('run_id').primaryKey(),
  simUid: uuid('sim_uid').notNull().references(() => researchSim.simUid),
  label: text('label'),
  provider: text('provider'),
  model: text('model').notNull(),
  params: jsonb('params').notNull().default({}),
  codeVersion: text('code_version'),
  configDigest: text('config_digest').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  status: text('status').notNull().default('running'),
  valid: boolean('valid').notNull().default(true),
  invalidReason: text('invalid_reason'),
}, (t) => ({
  configDigestCheck: check('run_config_digest_check', sql`
    ${t.configDigest} ~ '^[0-9a-f]{64}$'`),
  simIdx: index('run_sim_idx').on(t.simUid, t.startedAt.desc()),
  openIdentity: uniqueIndex('run_open_identity_uq')
    .on(t.simUid, t.model, t.configDigest)
    .where(sql`${t.status} = 'running'`),
}))

/** One control-plane process — separates model behaviour from server restarts. */
export const session = research.table('session', {
  sessionId: uuid('session_id').primaryKey(),
  codeVersion: text('code_version'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  meta: jsonb('meta').notNull().default({}),
})

/** Content-addressed store for text that repeats (prompt layers, action menus, responses). */
export const textBlob = research.table('text_blob', {
  digest: text('digest').primaryKey(),
  body: text('body').notNull(),
  byteLen: integer('byte_len').notNull(),
  kind: text('kind'),
  firstSeen: timestamp('first_seen', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Every event that crosses the recording boundary: after ownership/status/tempo, before the
 * recorded world/dedupe/budget gates. Paused, throttled and busy-heartbeat events are absent.
 *
 * NOTE: no foreign keys to this table from the fact tables below. Batches can fail; a real FK
 * would cascade one lost event batch into rejecting every decision that referenced it, turning
 * partial data loss into total loss. See ARCHITECTURE.md §7.
 */
export const gameEvent = research.table('game_event', {
  eventUid: uuid('event_uid').primaryKey(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
  runId: uuid('run_id'),
  sessionId: uuid('session_id'),
  simUid: uuid('sim_uid').notNull(),
  eventId: text('event_id'),
  type: text('type').notNull(),
  dedupeKey: text('dedupe_key'),
  onLot: boolean('on_lot').notNull().default(true),
  gameSpeed: integer('game_speed').notNull().default(0),
  urgent: boolean('urgent').notNull(),
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  absTicks: bigint('abs_ticks', { mode: 'number' }),
  payload: jsonb('payload').notNull().default({}),
  actions: text('actions').references(() => textBlob.digest),
  actionsHealth: jsonb('actions_health').notNull().default({}),
}, (t) => ({
  clockCheck: check('game_event_clock_check', sql`
    (${t.simDay} IS NULL OR ${t.simDay} BETWEEN 0 AND 6)
    AND (${t.simHour} IS NULL OR ${t.simHour} BETWEEN 0 AND 23)
    AND (${t.absTicks} IS NULL OR ${t.absTicks} >= 0)`),
  simTsIdx: index('game_event_sim_ts_idx').on(t.simUid, t.ts.desc()),
  runIdx: index('game_event_run_idx').on(t.runId, t.ts.desc()),
  typeIdx: index('game_event_type_idx').on(t.type, t.ts.desc()),
}))

/** Append-only evidence of the in-game hook/state-bus/heartbeat runtime health. */
export const runtimeHealth = research.table('runtime_health', {
  healthUid: uuid('health_uid').primaryKey(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
  runId: uuid('run_id'),
  sessionId: uuid('session_id'),
  simUid: uuid('sim_uid').notNull(),
  eventUid: uuid('event_uid'),
  eventId: text('event_id').notNull(),
  zoneGeneration: integer('zone_generation'),
  healthy: boolean('healthy').notNull(),
  snapshot: jsonb('snapshot').notNull(),
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  absTicks: bigint('abs_ticks', { mode: 'number' }),
}, (t) => ({
  clockCheck: check('runtime_health_clock_check', sql`
    (${t.simDay} IS NULL OR ${t.simDay} BETWEEN 0 AND 6)
    AND (${t.simHour} IS NULL OR ${t.simHour} BETWEEN 0 AND 23)
    AND (${t.absTicks} IS NULL OR ${t.absTicks} >= 0)`),
  simTsIdx: index('runtime_health_sim_ts_idx').on(t.simUid, t.ts.desc()),
  runIdx: index('runtime_health_run_idx').on(t.runId, t.ts.desc()),
}))

/** One row per request outcome — gated ones included. See ARCHITECTURE.md §8. */
export const decision = research.table('decision', {
  decisionUid: uuid('decision_uid').primaryKey(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
  runId: uuid('run_id'),
  sessionId: uuid('session_id'),
  simUid: uuid('sim_uid').notNull(),
  eventUid: uuid('event_uid'),
  requestId: text('request_id'),
  trigger: text('trigger'),
  outcome: text('outcome').notNull(),
  usedLlm: boolean('used_llm').notNull().default(false),
  actionId: text('action_id'),
  actionLabel: text('action_label'),
  reason: text('reason'),
  latencyMs: doublePrecision('latency_ms').notNull().default(0),
  actionsOffered: integer('actions_offered').notNull().default(0),
  actionsBlocked: integer('actions_blocked').notNull().default(0),
  actionsRanked: integer('actions_ranked').notNull().default(0),
  error: text('error'),
  /**
   * DAY OF WEEK, 0=Sunday..6=Saturday — NOT a day counter. The game's `DateAndTime.day()` is
   * `absolute_seconds() / SECONDS_PER_DAY % DAYS_PER_WEEK`, so it WRAPS every 7 sim days
   * (verified against decompiled EA `simulation/date_and_time.py`, byte-identical 2014→2025).
   *
   * Never order or compare lives by this. A `sim_day < today` filter empties on Sunday (nothing is
   * less than 0) and discards the back half of the week on a Wednesday — which is exactly what it
   * did until this column was documented.
   */
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  /**
   * THE monotonic clock, and the only field that may order a Sim's life or detect a save reload.
   * `DateAndTime.absolute_ticks()` is the raw tick count EA itself persists into the save slot
   * (`clock.py`: `save_slot_data.gameplay_data.world_game_time`). 1 sim day = 2,160,000 ticks;
   * int64 holds ~4 trillion sim days.
   *
   * It goes BACKWARDS when a player loads an earlier save — that rewind is the reload signal, and
   * a reload landing on the same weekday is invisible to `sim_day`.
   */
  absTicks: bigint('abs_ticks', { mode: 'number' }),
}, (t) => ({
  clockCheck: check('decision_clock_check', sql`
    (${t.simDay} IS NULL OR ${t.simDay} BETWEEN 0 AND 6)
    AND (${t.simHour} IS NULL OR ${t.simHour} BETWEEN 0 AND 23)
    AND (${t.absTicks} IS NULL OR ${t.absTicks} >= 0)`),
  simTsIdx: index('decision_sim_ts_idx').on(t.simUid, t.ts.desc()),
  runIdx: index('decision_run_idx').on(t.runId, t.ts.desc()),
  outcomeIdx: index('decision_outcome_idx').on(t.outcome, t.ts.desc()),
  eventIdx: index('decision_event_idx').on(t.eventUid),
}))

/**
 * One model call: usage, cost and the raw response together, because they are only meaningful
 * as a pair. `costUsd` is numeric and MUST be read as a string — ARCHITECTURE.md §7/§8.
 * `reasoningTokens` ⊂ `completionTokens`; adding them double-charges — ARCHITECTURE.md §8.
 */
export const llmCall = research.table('llm_call', {
  callUid: uuid('call_uid').primaryKey(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
  runId: uuid('run_id'),
  sessionId: uuid('session_id'),
  simUid: uuid('sim_uid').notNull(),
  decisionUid: uuid('decision_uid'),
  provider: text('provider'),
  /** The model ACTUALLY served, which can differ from the one requested. */
  model: text('model'),
  generationId: text('generation_id'),
  finishReason: text('finish_reason'),
  attempt: integer('attempt').notNull().default(1),
  latencyMs: doublePrecision('latency_ms').notNull().default(0),
  promptTokens: integer('prompt_tokens').notNull().default(0),
  completionTokens: integer('completion_tokens').notNull().default(0),
  totalTokens: integer('total_tokens').notNull().default(0),
  reasoningTokens: integer('reasoning_tokens').notNull().default(0),
  cachedPromptTokens: integer('cached_prompt_tokens').notNull().default(0),
  costUsd: numeric('cost_usd'),
  outcome: text('outcome').notNull().default('ok'),
  error: text('error'),
  /** Exact generation inputs, content-addressed because the stable layers repeat heavily. */
  promptLayers: text('prompt_layers').references(() => textBlob.digest),
  messages: text('messages').references(() => textBlob.digest),
  rawResponse: text('raw_response').references(() => textBlob.digest),
  responseText: text('response_text').references(() => textBlob.digest),
  reasoningText: text('reasoning_text').references(() => textBlob.digest),
  rawUsage: jsonb('raw_usage'),
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  absTicks: bigint('abs_ticks', { mode: 'number' }),
}, (t) => ({
  clockCheck: check('llm_call_clock_check', sql`
    (${t.simDay} IS NULL OR ${t.simDay} BETWEEN 0 AND 6)
    AND (${t.simHour} IS NULL OR ${t.simHour} BETWEEN 0 AND 23)
    AND (${t.absTicks} IS NULL OR ${t.absTicks} >= 0)`),
  simTsIdx: index('llm_call_sim_ts_idx').on(t.simUid, t.ts.desc()),
  runIdx: index('llm_call_run_idx').on(t.runId, t.ts.desc()),
  modelIdx: index('llm_call_model_idx').on(t.model, t.ts.desc()),
  decisionIdx: index('llm_call_decision_idx').on(t.decisionUid),
}))

/**
 * Append-only phases of a server-owned dispatch. The wire UUID follows the parked turn through
 * result retries; phase/revision uniqueness makes those retries idempotent.
 * Result status is the mod's current vocabulary: acted | failed | gone | unavailable.
 */
export const toolCall = research.table('tool_call', {
  toolUid: uuid('tool_uid').primaryKey(),
  dispatchId: uuid('dispatch_id').notNull(),
  phase: text('phase').notNull(),
  revision: integer('revision').notNull().default(0),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
  runId: uuid('run_id'),
  sessionId: uuid('session_id'),
  simUid: uuid('sim_uid').notNull(),
  decisionUid: uuid('decision_uid'),
  requestId: text('request_id'),
  name: text('name').notNull(),
  args: jsonb('args').notNull().default({}),
  status: text('status').notNull(),
  result: jsonb('result'),
  error: text('error'),
  latencyMs: doublePrecision('latency_ms').notNull().default(0),
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  absTicks: bigint('abs_ticks', { mode: 'number' }),
}, (t) => ({
  clockCheck: check('tool_call_clock_check', sql`
    (${t.simDay} IS NULL OR ${t.simDay} BETWEEN 0 AND 6)
    AND (${t.simHour} IS NULL OR ${t.simHour} BETWEEN 0 AND 23)
    AND (${t.absTicks} IS NULL OR ${t.absTicks} >= 0)`),
  dispatchPhaseRevisionUq: uniqueIndex('tool_call_dispatch_phase_revision_uq')
    .on(t.dispatchId, t.phase, t.revision),
  simTsIdx: index('tool_call_sim_ts_idx').on(t.simUid, t.ts.desc()),
  requestIdx: index('tool_call_request_idx').on(t.requestId),
}))

export const observation = research.table('observation', {
  obsUid: uuid('obs_uid').primaryKey(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
  runId: uuid('run_id'),
  sessionId: uuid('session_id'),
  simUid: uuid('sim_uid').notNull(),
  eventUid: uuid('event_uid'),
  simName: text('sim_name'),
  age: text('age'),
  mood: text('mood'),
  moodIntensity: integer('mood_intensity'),
  /** Keys are lowercased to match the scoring key space and action commodities. */
  needs: jsonb('needs').notNull().default({}),
  career: jsonb('career'),
  location: text('location'),
  money: doublePrecision('money'),
  sheet: text('sheet').references(() => textBlob.digest),
  context: text('context').references(() => textBlob.digest),
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  absTicks: bigint('abs_ticks', { mode: 'number' }),
}, (t) => ({
  clockCheck: check('observation_clock_check', sql`
    (${t.simDay} IS NULL OR ${t.simDay} BETWEEN 0 AND 6)
    AND (${t.simHour} IS NULL OR ${t.simHour} BETWEEN 0 AND 23)
    AND (${t.absTicks} IS NULL OR ${t.absTicks} >= 0)`),
  simTsIdx: index('observation_sim_ts_idx').on(t.simUid, t.ts.desc()),
}))

export const runRelations = relations(run, ({ one }) => ({
  sim: one(researchSim, { fields: [run.simUid], references: [researchSim.simUid] }),
}))

/** Every way a request can end. Gated outcomes are first-class — ARCHITECTURE.md §8. */
export const DECISION_OUTCOMES = [
  // No 'disabled'/'unconfigured': a Sim that is not running is refused ABOVE the recorder, so
  // those events produce no row at all. See the not-running gate in lib/decide.ts.
  'act', 'drive', 'noop', 'deduped', 'off_lot', 'fast_forward',
  'no_lease', 'budget', 'loop_guard', 'no_actions', 'rejected_action', 'error',
  // The Sim spent a turn thinking about itself rather than acting. A first-class outcome because
  // it costs a model call and must be visible in the record as something other than a noop.
  'reflect',
] as const
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number]

/**
 * Three states, and only three.
 *
 * Configured-but-never-enabled and deliberately paused are one state: "set up, not being lived."
 * Splitting those names would make readers track a distinction that no gate or control honours.
 *
 * `unconfigured` is different: no model is chosen, so the Sim cannot be enabled.
 */
export const SIM_STATUSES = ['unconfigured', 'paused', 'enabled'] as const
export type SimStatus = (typeof SIM_STATUSES)[number]

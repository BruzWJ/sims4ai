/** Canonical disposable schema: synchronous `sim` state and append-only `research` evidence. */
import { relations, sql } from 'drizzle-orm'
import {
  bigint, boolean, check, doublePrecision, index, integer, jsonb, numeric, pgSchema,
  primaryKey, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'

export const sim = pgSchema('sim')
export const research = pgSchema('research')

/* Operational TTL timestamps are Unix-epoch double precision, not timestamptz. */

export const dedupe = sim.table('dedupe', {
  scope: text('scope').notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  eventId: text('event_id'),
  controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
  claimedAt: doublePrecision('claimed_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.scope, t.dedupeKey] }),
  controlEpochCheck: check('dedupe_control_epoch_check', sql`${t.controlEpoch} >= 0`),
}))

/** One active zone per player; inactive rows remain permanent causal tombstones. */
export const captureSession = sim.table('capture_session', {
  sessionId: uuid('session_id').primaryKey(),
  ordinal: bigint('ordinal', { mode: 'bigint' }).notNull().generatedAlwaysAsIdentity(),
  userId: text('user_id').notNull(),
  playerId: text('player_id').notNull(),
  active: boolean('active').notNull().default(false),
  registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ordinalUq: uniqueIndex('capture_session_ordinal_uq').on(t.ordinal),
  activePlayerUq: uniqueIndex('capture_session_active_player_uq')
    .on(t.playerId)
    .where(sql`${t.active}`),
}))

/** Technical request/response receipts for transport-safe event and chat replay. */
export const ingressReceipt = sim.table('ingress_receipt', {
  kind: text('kind').notNull(),
  userId: text('user_id').notNull(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  requestId: text('request_id').primaryKey(),
  requestHash: text('request_hash').notNull(),
  captureSessionId: uuid('capture_session_id').notNull()
    .references(() => captureSession.sessionId),
  captureSequence: bigint('capture_sequence', { mode: 'bigint' }).notNull(),
  controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
  claimToken: uuid('claim_token'),
  responseJson: text('response_json'),
  httpStatus: integer('http_status'),
  provider: text('provider'),
}, (t) => ({
  captureUq: uniqueIndex('ingress_receipt_capture_uq')
    .on(t.captureSessionId, t.captureSequence),
  captureSequenceCheck: check(
    'ingress_receipt_capture_sequence_check',
    sql`${t.captureSequence} > 0`,
  ),
  responseShapeCheck: check('ingress_receipt_response_shape_check', sql`
    (${t.responseJson} IS NULL AND ${t.httpStatus} IS NULL)
    OR (${t.responseJson} IS NOT NULL AND ${t.httpStatus} IS NOT NULL
        AND ${t.claimToken} IS NULL)`),
}))

/** Durable responded turns are the synchronous source of RECENT LIFE and later outcomes. */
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
  actionId: text('action_id'),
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
  controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
  expiresAt: doublePrecision('expires_at').notNull(),
})

/** Exact physical-attempt timestamps for the synchronous per-hour rate cap. */
export const operationalLlmCall = sim.table('llm_call', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  scope: text('scope').notNull(),
  ts: doublePrecision('ts').notNull(),
}, (t) => ({
  scopeTsIdx: index('llm_call_scope_ts_idx').on(t.scope, t.ts),
}))

/** Latest requested-provider attempt for status; served response facts stay in research.llm_call. */
export const providerAttempt = sim.table('provider_attempt', {
  scope: text('scope').primaryKey(),
  attemptId: bigint('attempt_id', { mode: 'number' }).notNull()
    .references(() => operationalLlmCall.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(),
  requestedModel: text('requested_model').notNull(),
  providerConfigDigest: text('provider_config_digest').notNull(),
  runConfigDigest: text('run_config_digest').notNull(),
  outcome: text('outcome').notNull().default('pending'),
  error: text('error'),
  ts: doublePrecision('ts').notNull(),
  completedAt: doublePrecision('completed_at'),
}, (t) => ({
  attemptUq: uniqueIndex('provider_attempt_attempt_uq').on(t.attemptId),
  digestCheck: check('provider_attempt_digest_check', sql`
    ${t.providerConfigDigest} ~ '^[0-9a-f]{64}$'
    AND ${t.runConfigDigest} ~ '^[0-9a-f]{64}$'`),
  outcomeCheck: check('provider_attempt_outcome_check', sql`
    (${t.outcome} = 'pending' AND ${t.error} IS NULL AND ${t.completedAt} IS NULL)
    OR (${t.outcome} = 'ok' AND ${t.error} IS NULL AND ${t.completedAt} IS NOT NULL)
    OR (${t.outcome} = 'error' AND ${t.error} IS NOT NULL
        AND length(${t.error}) BETWEEN 1 AND 300 AND ${t.completedAt} IS NOT NULL)`),
}))

/** Claimed parked turns plus receipts make cross-request tool settlement replay-safe. */
export const pending = sim.table('pending', {
  requestId: text('request_id').primaryKey(),
  userId: text('user_id').notNull(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
  captureSessionId: uuid('capture_session_id').notNull()
    .references(() => captureSession.sessionId),
  captureSequence: bigint('capture_sequence', { mode: 'bigint' }).notNull(),
  stateJson: text('state_json'),
  receiptsJson: text('receipts_json').notNull().default('{}'),
  version: integer('version').notNull().default(0),
  claimToken: uuid('claim_token'),
  claimedAt: doublePrecision('claimed_at'),
}, (t) => ({
  controlEpochCheck: check('pending_control_epoch_check', sql`${t.controlEpoch} >= 0`),
  captureSequenceCheck: check('pending_capture_sequence_check', sql`${t.captureSequence} > 0`),
  shapeCheck: check('pending_shape_check', sql`
    ${t.stateJson} IS NOT NULL
    OR (${t.claimToken} IS NULL AND ${t.claimedAt} IS NULL)`),
}))

/* better-auth owns its generated tables; authenticated userId, never payload scope, owns Sims. */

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
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ simIdx: uniqueIndex('mod_health_player_sim_uq').on(t.playerId, t.simId) }))

/* ─── sim.* — the control plane ────────────────────────────────────────────── */

/** Household sync creates inert per-Sim config; only explicit model selection and start enable it. */
export const simConfig = sim.table('config', {
  /** Owning tenant resolved from authentication, never the request body. */
  userId: text('user_id').notNull(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  simName: text('sim_name'),
  /** Optional UI grouping; household is never part of Sim identity. */
  householdId: text('household_id'),
  householdName: text('household_name'),
  /** unconfigured → paused ⇄ enabled. Only `enabled` is lived by the model. */
  status: text('status').notNull().default('unconfigured'),
  /** Every accepted start/stop creates a new execution epoch and revokes older durable work. */
  controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull().default(0),
  /** Current-epoch causal admission watermark; all three fields move and reset together. */
  admittedCaptureSessionId: uuid('admitted_capture_session_id')
    .references(() => captureSession.sessionId),
  admittedCaptureSequence: bigint('admitted_capture_sequence', { mode: 'bigint' }),
  admittedRequestId: text('admitted_request_id'),
  provider: text('provider'),
  model: text('model'),
  maxLlmCallsPerHour: integer('max_llm_calls_per_hour'),
  /** Per-Sim minimum seconds between responses; null disables tempo pacing. */
  minResponseIntervalS: integer('min_response_interval_s'),
  /** numeric, read as a string — never a float. See ARCHITECTURE.md §7. */
  budgetUsd: numeric('budget_usd', { precision: 12, scale: 4 }),
  params: jsonb('params').notNull().default({}),
  /** Agent-written self-understanding; human config cannot mutate it. */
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
  controlEpochCheck: check('config_control_epoch_check', sql`${t.controlEpoch} >= 0`),
  admissionShapeCheck: check('config_admission_shape_check', sql`
    (${t.admittedCaptureSessionId} IS NULL
      AND ${t.admittedCaptureSequence} IS NULL AND ${t.admittedRequestId} IS NULL)
    OR (${t.admittedCaptureSessionId} IS NOT NULL
      AND ${t.admittedCaptureSequence} > 0 AND ${t.admittedRequestId} IS NOT NULL)`),
  enabledModelCheck: check('config_enabled_model_check', sql`
    ${t.status} <> 'enabled' OR ${t.model} IS NOT NULL`),
  memoryStageShapeCheck: check('config_memory_stage_shape_check', sql`
    (${t.memoryStage} IS NULL AND ${t.stageStartTicks} IS NULL)
    OR (${t.memoryStage} IS NOT NULL AND ${t.memoryStage} BETWEEN 0 AND 6
        AND ${t.stageStartTicks} IS NOT NULL)`),
  statusIdx: index('config_status_idx').on(t.status),
  userIdx: index('config_user_idx').on(t.userId),
}))

/** Durable, reclaimable reservations for memory, soul, and stage work. */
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
  /** Epoch of this attempt only; the durable logical job itself remains epoch-neutral. */
  claimControlEpoch: bigint('claim_control_epoch', { mode: 'number' }),
  claimCaptureSessionId: uuid('claim_capture_session_id')
    .references(() => captureSession.sessionId),
  claimCaptureSequence: bigint('claim_capture_sequence', { mode: 'bigint' }),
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
  claimShapeCheck: check('scheduled_work_claim_shape_check', sql`
    (${t.claimToken} IS NULL AND ${t.claimOwner} IS NULL
        AND ${t.claimControlEpoch} IS NULL AND ${t.claimCaptureSessionId} IS NULL
        AND ${t.claimCaptureSequence} IS NULL AND ${t.claimExpiresAt} IS NULL)
    OR (${t.state} = 'pending' AND ${t.claimToken} IS NOT NULL AND ${t.claimOwner} IS NOT NULL
        AND ${t.claimControlEpoch} IS NOT NULL AND ${t.claimControlEpoch} >= 0
        AND ${t.claimCaptureSessionId} IS NOT NULL AND ${t.claimCaptureSequence} > 0
        AND ${t.claimExpiresAt} IS NOT NULL)`),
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

/** Model-written period and lossy stage memory, distinct from the timeless soul. */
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
  // Exactly-once period identity across retries and save reloads.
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

/** Recorded admitted events; fact tables avoid FKs so one dropped batch cannot cascade. */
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
  /** Weekday 0..6; never use this wrapping value to order a life. */
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  /** Persistent absolute game ticks; backward movement signals a save reload. */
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

/** One model call; cost stays decimal text and reasoning tokens are included in completion. */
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
  runIdx: index('tool_call_run_idx').on(t.runId, t.ts.desc()),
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
  'act', 'drive', 'noop', 'no_sim', 'deduped', 'off_lot', 'fast_forward',
  'no_lease', 'budget', 'loop_guard', 'no_actions', 'rejected_action',
  'error',
  // The Sim spent a turn thinking about itself rather than acting. A first-class outcome because
  // it costs a model call and must be visible in the record as something other than a noop.
  'reflect',
] as const
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number]

/** Unconfigured has no model; paused is configured but inert; enabled is lived. */
export const SIM_STATUSES = ['unconfigured', 'paused', 'enabled'] as const
export type SimStatus = (typeof SIM_STATUSES)[number]

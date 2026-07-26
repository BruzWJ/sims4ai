/**
 * The canonical schema: one PostgreSQL, one `public` schema, twenty tables, one write mode.
 *
 * Fifteen tables are ours and five are better-auth's (`auth-schema.ts`). Four rules hold
 * throughout and are the reason there is no schema split left to describe:
 *
 * - **Identity is the natural key.** A Sim is `(player_id, sim_id)` everywhere. There is no
 *   surrogate bridge, so every table can — and does — declare real foreign keys, and every one of
 *   them reaches `auth_user` by following them.
 * - **One write mode.** Every table is written in the same transaction as the operational
 *   statements of the same request, so the record can never disagree with what the Sim did.
 * - **One time type.** `timestamptz` for every instant, so a TTL is `now() - interval '…'`
 *   evaluated by Postgres rather than by whichever app process happened to compute it. The game's
 *   own clock is separate and is `abs_ticks`/`sim_day`/`sim_hour`, which move BACKWARD on a save
 *   reload and must never order anything.
 * - **One purpose per table**, written above each one.
 */
import { sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  bigint, boolean, check, doublePrecision, foreignKey, index, integer, jsonb, numeric,
  pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'

import { authUser } from './auth-schema'

/* ─── tenancy ──────────────────────────────────────────────────────────────── */

/** Per-tenant settings — in practice the single row holding that account's provider credential. */
export const userSetting = pgTable('user_setting', {
  userId: text('user_id').notNull().references(() => authUser.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  value: text('value'),
}, (t) => ({ pk: primaryKey({ columns: [t.userId, t.key] }) }))

/** Binds one game install's `player_id` permanently to the first tenant that presented it. */
export const player = pgTable('player', {
  playerId: text('player_id').primaryKey(),
  /**
   * RESTRICT, not CASCADE: retiring an account that still owns a game install is a deliberate act,
   * so its players must be released first.
   */
  userId: text('user_id').notNull().references(() => authUser.id, { onDelete: 'restrict' }),
}, (t) => ({
  // Exists solely so `sim` can carry a denormalized user_id that cannot diverge from this claim.
  ownerUq: unique('player_owner_uq').on(t.playerId, t.userId),
}))

/** One zone session per player, at most one active; inactive rows are permanent tombstones. */
export const captureSession = pgTable('capture_session', {
  sessionId: uuid('session_id').primaryKey(),
  /** Monotonic, so a stale session reads as superseded rather than merely conflicting. */
  ordinal: bigint('ordinal', { mode: 'bigint' }).notNull().generatedAlwaysAsIdentity(),
  playerId: text('player_id').notNull()
    .references(() => player.playerId, { onDelete: 'cascade' }),
  active: boolean('active').notNull().default(false),
}, (t) => ({
  ordinalUq: uniqueIndex('capture_session_ordinal_uq').on(t.ordinal),
  activePlayerUq: uniqueIndex('capture_session_active_player_uq')
    .on(t.playerId)
    .where(sql`${t.active}`),
}))

/**
 * The complete singleton state of one driven Sim: identity, tenancy, the run-control fence every
 * mutation checks, the human-chosen model/budget/tempo settings, and the memory/soul/stage clock.
 *
 * The two forward references below are the only ones in this file, and they are why there is no
 * cycle: a Sim exists long before the request receipt and the decision it will later point at.
 */
export const sim = pgTable('sim', {
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  /** The tenant, held provably equal to `player.user_id` by the composite foreign key below. */
  userId: text('user_id').notNull(),
  simName: text('sim_name'),
  /**
   * UI grouping, never part of Sim identity. NOT NULL because every Sim in The Sims 4 belongs to a
   * household: a null here would record a FAILED read as though it were a fact. The mod refuses to
   * publish a roster whose household it could not read (sim_context.household_identity), and the
   * upsert never writes a null — a genuine move to another household is a real UPDATE, not a blank.
   */
  householdId: text('household_id').notNull(),
  householdName: text('household_name').notNull(),
  /** unconfigured → paused ⇄ enabled. Only `enabled` is lived by the model. */
  status: text('status').notNull().default('unconfigured'),
  /** Every accepted start/stop creates a new execution epoch and revokes older durable work. */
  controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull().default(0),
  /** Current-epoch causal admission watermark; all three fields move and reset together. */
  admittedCaptureSessionId: uuid('admitted_capture_session_id')
    .references(() => captureSession.sessionId, { onDelete: 'set null' }),
  admittedCaptureSequence: bigint('admitted_capture_sequence', { mode: 'bigint' }),
  admittedRequestId: text('admitted_request_id')
    .references((): AnyPgColumn => modRequest.requestId, { onDelete: 'set null' }),
  provider: text('provider'),
  model: text('model'),
  maxLlmCallsPerHour: integer('max_llm_calls_per_hour'),
  /**
   * Per-Sim minimum SIM-MINUTES between responses to raw world events; null disables tempo
   * pacing. Sim time, not wall time: tempo paces the life, and the life's only clock is the
   * game's — a paused world schedules nothing, a reload's backward jump reads as elapsed (§6).
   * One sim minute is 1,500 abs_ticks (~1.5 real seconds at normal speed, lib/sim-clock.ts).
   */
  minResponseIntervalSimMin: integer('min_response_interval_sim_min'),
  /** numeric, read as a string — never a float. See ARCHITECTURE.md §7. */
  budgetUsd: numeric('budget_usd', { precision: 12, scale: 4 }),
  params: jsonb('params').notNull().default({}),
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
  /** Highest `decision` already compressed into committed memory; NULL until one has been. */
  memoryCursorId: bigint('memory_cursor_id', { mode: 'number' })
    .references((): AnyPgColumn => decision.id, { onDelete: 'set null' }),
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
  lastSeen: timestamp('last_seen', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.playerId, t.simId] }),
  ownerFk: foreignKey({
    columns: [t.playerId, t.userId],
    foreignColumns: [player.playerId, player.userId],
    name: 'sim_owner_fk',
  }).onDelete('cascade'),
  statusCheck: check('sim_status_check', sql`
    ${t.status} IN ('unconfigured', 'paused', 'enabled')`),
  controlEpochCheck: check('sim_control_epoch_check', sql`${t.controlEpoch} >= 0`),
  // The admitted REQUEST is not part of this shape: its foreign key nulls it when an epoch purge
  // deletes the receipt, which must not be able to violate a constraint.
  admissionShapeCheck: check('sim_admission_shape_check', sql`
    (${t.admittedCaptureSessionId} IS NULL AND ${t.admittedCaptureSequence} IS NULL)
    OR (${t.admittedCaptureSessionId} IS NOT NULL AND ${t.admittedCaptureSequence} > 0)`),
  enabledModelCheck: check('sim_enabled_model_check', sql`
    ${t.status} <> 'enabled' OR ${t.model} IS NOT NULL`),
  memoryStageShapeCheck: check('sim_memory_stage_shape_check', sql`
    (${t.memoryStage} IS NULL AND ${t.stageStartTicks} IS NULL)
    OR (${t.memoryStage} IS NOT NULL AND ${t.memoryStage} BETWEEN 0 AND 6
        AND ${t.stageStartTicks} IS NOT NULL)`),
  statusIdx: index('sim_status_idx').on(t.status),
  userIdx: index('sim_user_idx').on(t.userId),
}))

/* ─── request-path state, all of it ephemeral and CASCADEd from `sim` ───────── */

/**
 * The exactly-once transport receipt for one mod request: claim the immutable body, or replay the
 * exact committed HTTP response.
 */
export const modRequest = pgTable('mod_request', {
  requestId: text('request_id').primaryKey(),
  kind: text('kind').notNull(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  requestHash: text('request_hash').notNull(),
  captureSessionId: uuid('capture_session_id').notNull()
    .references(() => captureSession.sessionId, { onDelete: 'cascade' }),
  captureSequence: bigint('capture_sequence', { mode: 'bigint' }).notNull(),
  controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
  claimToken: uuid('claim_token'),
  claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true }),
  responseJson: text('response_json'),
  httpStatus: integer('http_status'),
  provider: text('provider'),
}, (t) => ({
  simFk: foreignKey({
    columns: [t.playerId, t.simId],
    foreignColumns: [sim.playerId, sim.simId],
    name: 'mod_request_sim_fk',
  }).onDelete('cascade'),
  captureUq: uniqueIndex('mod_request_capture_uq')
    .on(t.captureSessionId, t.captureSequence),
  captureSequenceCheck: check(
    'mod_request_capture_sequence_check',
    sql`${t.captureSequence} > 0`,
  ),
  claimShapeCheck: check('mod_request_claim_shape_check', sql`
    (${t.claimToken} IS NULL) = (${t.claimExpiresAt} IS NULL)`),
  responseShapeCheck: check('mod_request_response_shape_check', sql`
    (${t.responseJson} IS NULL AND ${t.httpStatus} IS NULL)
    OR (${t.responseJson} IS NOT NULL AND ${t.httpStatus} IS NOT NULL
        AND ${t.claimToken} IS NULL AND ${t.claimExpiresAt} IS NULL)`),
}))

/**
 * The durable half-finished agent turn parked across the dispatch/result round trip, with its
 * per-result-key replay receipts.
 *
 * Everything about WHICH request this is — tenant, Sim, epoch, capture position — is one row away
 * in `mod_request`, so only the turn itself lives here. It is a separate table because most
 * requests never park, and because these two claim tokens guard different things: `mod_request`'s
 * guards delivery of THIS request, while this one guards a LATER request's exclusive right to
 * resume the turn.
 */
export const parkedTurn = pgTable('parked_turn', {
  requestId: text('request_id').primaryKey()
    .references(() => modRequest.requestId, { onDelete: 'cascade' }),
  stateJson: text('state_json'),
  receiptsJson: text('receipts_json').notNull().default('{}'),
  version: integer('version').notNull().default(0),
  claimToken: uuid('claim_token'),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
}, (t) => ({
  shapeCheck: check('parked_turn_shape_check', sql`
    ${t.stateJson} IS NOT NULL
    OR (${t.claimToken} IS NULL AND ${t.claimedAt} IS NULL)`),
}))

/**
 * At most one model decision in flight per Sim, as one atomic conditional statement.
 *
 * Kept out of `sim` on purpose: acquiring a lease must not queue behind the per-hour rate mutex's
 * `FOR UPDATE` on the Sim row.
 */
export const decisionLease = pgTable('decision_lease', {
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  /** Purging a request's receipt releases its lease for free. */
  requestId: text('request_id').notNull()
    .references(() => modRequest.requestId, { onDelete: 'cascade' }),
  /** Epoch of the holder; an older epoch's lease is never renewable. */
  controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.playerId, t.simId] }),
  simFk: foreignKey({
    columns: [t.playerId, t.simId],
    foreignColumns: [sim.playerId, sim.simId],
    name: 'decision_lease_sim_fk',
  }).onDelete('cascade'),
}))

/**
 * A TTL'd claim on one `(Sim, dedupe_key)` so an event and the reconciling heartbeat can never
 * both act.
 *
 * Not a partial unique index on `decision`: decision rows are permanent, while a dedupe key must
 * be re-claimable after its TTL and after a save reload rewinds abs_ticks.
 */
export const eventDedupe = pgTable('event_dedupe', {
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  /** The request holding the claim: re-presenting it is a retry, anything else is a duplicate. */
  eventId: text('event_id'),
  controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
  claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.playerId, t.simId, t.dedupeKey] }),
  simFk: foreignKey({
    columns: [t.playerId, t.simId],
    foreignColumns: [sim.playerId, sim.simId],
    name: 'event_dedupe_sim_fk',
  }).onDelete('cascade'),
  controlEpochCheck: check('event_dedupe_control_epoch_check', sql`${t.controlEpoch} >= 0`),
}))

/* ─── per-Sim durable work ─────────────────────────────────────────────────── */

/**
 * One forward-only, exactly-once, reclaimable reservation for one due reflection lane, carrying
 * its exact input window and its current claim fence.
 */
export const reflectionJob = pgTable('reflection_job', {
  jobId: uuid('job_id').primaryKey().defaultRandom(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  /** memory | soul | stage. At most one live job exists in each lane for a Sim. */
  lane: text('lane').notNull(),
  /** The whole lifecycle in one column; `completed` and `canceled` are terminal. */
  phase: text('phase').notNull(),
  /** Stable exact input window. Stage transitions also carry their observed transition tick. */
  windowStartTicks: bigint('window_start_ticks', { mode: 'number' }).notNull(),
  windowEndTicks: bigint('window_end_ticks', { mode: 'number' }).notNull(),
  /** RECENT LIFE cutoff captured with the reservation, independent of the lane's cadence window. */
  inputStartTicks: bigint('input_start_ticks', { mode: 'number' }).notNull(),
  /**
   * Exact operational-journal window; ticks alone cannot partition rows sharing one game tick.
   * Deliberately NOT references: `0` legitimately means "before the first decision ever", which a
   * foreign key would forbid.
   */
  inputStartDecisionId: bigint('input_start_decision_id', { mode: 'number' }).notNull(),
  inputEndDecisionId: bigint('input_end_decision_id', { mode: 'number' }).notNull(),
  period: integer('period'),
  fromStage: integer('from_stage'),
  toStage: integer('to_stage'),
  stageStartedTicks: bigint('stage_started_ticks', { mode: 'number' }),
  transitionTicks: bigint('transition_ticks', { mode: 'number' }),
  /** A stage transition waits on the memory-lane job it spawned for its final period. */
  dependsOnJobId: uuid('depends_on_job_id'),
  claimToken: uuid('claim_token'),
  claimOwner: text('claim_owner'),
  /** Epoch of this attempt only; the durable logical job itself remains epoch-neutral. */
  claimControlEpoch: bigint('claim_control_epoch', { mode: 'number' }),
  claimCaptureSessionId: uuid('claim_capture_session_id')
    .references(() => captureSession.sessionId),
  claimCaptureSequence: bigint('claim_capture_sequence', { mode: 'bigint' }),
  claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true }),
  attemptCount: integer('attempt_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  simFk: foreignKey({
    columns: [t.playerId, t.simId],
    foreignColumns: [sim.playerId, sim.simId],
    name: 'reflection_job_sim_fk',
  }).onDelete('cascade'),
  dependsOnFk: foreignKey({
    columns: [t.dependsOnJobId],
    foreignColumns: [t.jobId],
    name: 'reflection_job_depends_on_fk',
  }).onDelete('restrict'),
  activeLaneUq: uniqueIndex('reflection_job_active_lane_uq')
    .on(t.playerId, t.simId, t.lane)
    .where(sql`${t.phase} NOT IN ('completed', 'canceled')`),
  claimExpiryIdx: index('reflection_job_claim_expiry_idx')
    .on(t.phase, t.claimExpiresAt),
  // The lane's own vocabulary, and the two terminal values the partial unique index above depends
  // on being spelled exactly this way.
  phaseCheck: check('reflection_job_phase_check', sql`
    ${t.phase} IN ('generate', 'await_memory', 'final_period', 'stage_summary',
                   'completed', 'canceled')`),
  claimShapeCheck: check('reflection_job_claim_shape_check', sql`
    (${t.claimToken} IS NULL AND ${t.claimOwner} IS NULL
        AND ${t.claimControlEpoch} IS NULL AND ${t.claimCaptureSessionId} IS NULL
        AND ${t.claimCaptureSequence} IS NULL AND ${t.claimExpiresAt} IS NULL)
    OR (${t.phase} NOT IN ('completed', 'canceled')
        AND ${t.claimToken} IS NOT NULL AND ${t.claimOwner} IS NOT NULL
        AND ${t.claimControlEpoch} IS NOT NULL AND ${t.claimControlEpoch} >= 0
        AND ${t.claimCaptureSessionId} IS NOT NULL AND ${t.claimCaptureSequence} > 0
        AND ${t.claimExpiresAt} IS NOT NULL)`),
}))

/**
 * Everything the model has written about this Sim's own past and self — period summaries,
 * life-stage summaries, and soul revisions — appended once per committed reflection and never
 * updated except to be marked invalid by a save-reload rewind.
 */
export const memory = pgTable('memory', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  /** Every memory row is the artifact of exactly one completed job. */
  writtenByJobId: uuid('written_by_job_id').notNull()
    .references(() => reflectionJob.jobId, { onDelete: 'restrict' }),
  /** 'period' | 'stage' | 'soul'. The current soul is simply the newest valid `soul` row. */
  kind: text('kind').notNull(),
  /** The memory-stage this row belongs to: infant|toddler|child|teen|youngadult|adult|elder. */
  stage: text('stage').notNull(),
  /** The model-written text — the only content. */
  body: text('body').notNull(),
  /** Period rows: the claimed memory period. NULL for stage and soul rows. */
  period: integer('period'),
  /** Monotonic clock at write time — orders rows within a stage and survives save reloads. */
  absTicks: bigint('abs_ticks', { mode: 'number' }).notNull(),
  /** Rewinds retire discarded-future compression without deleting the record of it. */
  valid: boolean('valid').notNull().default(true),
}, (t) => ({
  simFk: foreignKey({
    columns: [t.playerId, t.simId],
    foreignColumns: [sim.playerId, sim.simId],
    name: 'memory_sim_fk',
  }).onDelete('cascade'),
  kindCheck: check('memory_kind_check', sql`${t.kind} IN ('period', 'stage', 'soul')`),
  stageCheck: check('memory_stage_check', sql`
    ${t.stage} IN ('infant', 'toddler', 'child', 'teen', 'youngadult', 'adult', 'elder')`),
  ticksCheck: check('memory_abs_ticks_check', sql`${t.absTicks} >= 0`),
  shapeCheck: check('memory_shape_check', sql`
    (${t.kind} = 'period' AND ${t.period} IS NOT NULL AND ${t.period} > 0)
    OR (${t.kind} IN ('stage', 'soul') AND ${t.period} IS NULL)`),
  // Every consumer reads the whole Sim's memories in id order, on every prompt.
  simIdx: index('memory_sim_idx').on(t.playerId, t.simId, t.id),
  // Exactly-once period identity across retries and save reloads.
  periodUq: uniqueIndex('memory_period_uq')
    .on(t.playerId, t.simId, t.kind, t.period)
    .where(sql`${t.period} IS NOT NULL`),
}))

/* ─── evidence ─────────────────────────────────────────────────────────────── */

/**
 * THE unit of comparison: one Sim lived under one immutable `(model, config_digest)`, resolved by
 * upsert on first use and thereafter immutable except for invalidation.
 *
 * There is no status and no end: nothing ever advanced them. Returning to a model and
 * configuration returns to the same run, because the same (sim, model, config) is the same
 * experimental condition.
 */
export const run = pgTable('run', {
  runId: uuid('run_id').primaryKey().defaultRandom(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  label: text('label'),
  provider: text('provider'),
  model: text('model').notNull(),
  /**
   * Kept although nothing reads it yet: `config_digest` is a hash, and a run whose configuration
   * has no preimage is unreadable to the very showcase this table exists for.
   */
  params: jsonb('params').notNull().default({}),
  codeVersion: text('code_version'),
  configDigest: text('config_digest').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  valid: boolean('valid').notNull().default(true),
  invalidReason: text('invalid_reason'),
}, (t) => ({
  simFk: foreignKey({
    columns: [t.playerId, t.simId],
    foreignColumns: [sim.playerId, sim.simId],
    name: 'run_sim_fk',
  }).onDelete('cascade'),
  configDigestCheck: check('run_config_digest_check', sql`
    ${t.configDigest} ~ '^[0-9a-f]{64}$'`),
  // The upsert target: one run per Sim per model per configuration, for all time.
  identityUq: uniqueIndex('run_identity_uq')
    .on(t.playerId, t.simId, t.model, t.configDigest),
  // The composite-foreign-key target below. It is what makes a fact's Sim unable to disagree with
  // its run's Sim, and it is why the fact tables need no second reference to `sim`.
  simRunUq: unique('run_sim_run_uq').on(t.runId, t.playerId, t.simId),
}))

/**
 * One row per admitted event with the complete replay input: the payload, the verbatim action
 * space the Sim was offered, and the Sim's own observed state at that moment.
 */
export const gameEvent = pgTable('game_event', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  runId: uuid('run_id').notNull(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  /** The mod's own id. A retry REUSES it, so it is NOT unique — never dedupe on it. */
  eventId: text('event_id'),
  type: text('type').notNull(),
  dedupeKey: text('dedupe_key'),
  onLot: boolean('on_lot').notNull().default(true),
  gameSpeed: integer('game_speed').notNull().default(0),
  urgent: boolean('urgent').notNull(),
  payload: jsonb('payload').notNull().default({}),
  /**
   * The action space the game offered, verbatim. The single most important replay input: without
   * it a recorded decision cannot be re-posed to another model, because the set of things the Sim
   * could even do is gone. Recorded on EVERY admitted event, including gated ones.
   */
  actionMenu: jsonb('action_menu').notNull().default({}),
  actionsHealth: jsonb('actions_health').notNull().default({}),
  /** The slow half of who the Sim is — traits, career, relationships — exactly as it was sent. */
  characterSheet: text('character_sheet'),
  /** The volatile half: needs, mood, money, location. Stored whole rather than re-extracted. */
  simContext: jsonb('sim_context').notNull().default({}),
  /** Weekday 0..6; never use this wrapping value to order a life. */
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  /** Persistent absolute game ticks; backward movement signals a save reload. */
  absTicks: bigint('abs_ticks', { mode: 'number' }),
  ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  runFk: foreignKey({
    columns: [t.runId, t.playerId, t.simId],
    foreignColumns: [run.runId, run.playerId, run.simId],
    name: 'game_event_run_fk',
  }).onDelete('restrict'),
  clockCheck: check('game_event_clock_check', sql`
    (${t.simDay} IS NULL OR ${t.simDay} BETWEEN 0 AND 6)
    AND (${t.simHour} IS NULL OR ${t.simHour} BETWEEN 0 AND 23)
    AND (${t.absTicks} IS NULL OR ${t.absTicks} >= 0)`),
  simIdx: index('game_event_sim_idx').on(t.playerId, t.simId, t.id.desc()),
}))

/**
 * One row per entry in the Sim's timeline: every request outcome the Sim lived through and every
 * refusal the server issued, with the narration RECENT LIFE is rebuilt from. Written ONCE,
 * complete, at settlement.
 */
export const decision = pgTable('decision', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  runId: uuid('run_id').notNull(),
  /**
   * The event this turn answered. Nullable because a resumed or scheduled turn has no fresh event,
   * and N:1 because witnessed autonomy writes a SECOND decision for the same event.
   */
  eventId: bigint('event_id', { mode: 'number' })
    .references(() => gameEvent.id, { onDelete: 'restrict' }),
  /** Decisions are permanent; the receipts they name are purged on an epoch change. */
  requestId: text('request_id')
    .references(() => modRequest.requestId, { onDelete: 'set null' }),
  /** Server-owned wire dispatch UUID; globally unique across Sims, lanes, requests, and hops. */
  dispatchId: uuid('dispatch_id'),
  /** Event-scoped identity for entries that must survive request retries exactly once. */
  idempotencyKey: text('idempotency_key'),
  /**
   * One of DECISION_OUTCOMES. The tempo clock, loop guard, novelty damper and memory cursor all
   * read only the outcomes that mean the Sim actually lived a beat — a refusal is recorded here
   * and paces nothing.
   */
  outcome: text('outcome').notNull(),
  causedBy: text('caused_by'),
  /** The Sim's stated reason, in its own voice. This is what RECENT LIFE narrates. */
  description: text('description'),
  actionId: text('action_id'),
  actionLabel: text('action_label'),
  /** What the game reported back about the dispatch, once it does. */
  status: text('status'),
  /** Whole request, not just the model call. */
  latencyMs: doublePrecision('latency_ms').notNull().default(0),
  error: text('error'),
  /** Persistent absolute game ticks; backward movement signals a save reload. */
  absTicks: bigint('abs_ticks', { mode: 'number' }),
  /** Weekday 0..6; never use this wrapping value to order a life. */
  simDay: integer('sim_day'),
  simHour: integer('sim_hour'),
  ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  runFk: foreignKey({
    columns: [t.runId, t.playerId, t.simId],
    foreignColumns: [run.runId, run.playerId, run.simId],
    name: 'decision_run_fk',
  }).onDelete('restrict'),
  statusCheck: check('decision_status_check', sql`
    ${t.status} IS NULL
    OR ${t.status} IN ('dispatched', 'opened', 'acted', 'failed', 'gone', 'unavailable')`),
  clockCheck: check('decision_clock_check', sql`
    (${t.simDay} IS NULL OR ${t.simDay} BETWEEN 0 AND 6)
    AND (${t.simHour} IS NULL OR ${t.simHour} BETWEEN 0 AND 23)
    AND (${t.absTicks} IS NULL OR ${t.absTicks} >= 0)`),
  simIdx: index('decision_sim_idx').on(t.playerId, t.simId, t.id.desc()),
  outcomeIdx: index('decision_outcome_idx').on(t.playerId, t.simId, t.outcome, t.id.desc()),
  dispatchUq: uniqueIndex('decision_dispatch_uq')
    .on(t.dispatchId)
    .where(sql`${t.dispatchId} IS NOT NULL`),
  idempotencyUq: uniqueIndex('decision_idempotency_uq')
    .on(t.playerId, t.simId, t.idempotencyKey)
    .where(sql`${t.idempotencyKey} IS NOT NULL`),
}))

/**
 * One row per PHYSICAL provider attempt, from the moment it is admitted against the per-hour cap
 * to the moment its served model, usage and cost are known.
 *
 * The row is INSERTed before the call under the rate mutex, so `count(*)` over the last hour is
 * the exact per-hour cap; it is UPDATEd with the cost the provider reports for that generation,
 * taken verbatim, so `sum(cost_usd)` for a Sim is the exact lifetime spend. Two gates, one row.
 */
export const llmCall = pgTable('llm_call', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  runId: uuid('run_id').notNull(),
  /**
   * Attributed by one UPDATE inside the settlement transaction, because the rate claim necessarily
   * precedes the decision row by the whole turn. It stays NULL for a call whose turn ended in a
   * refusal, which is meaningful — and never load-bearing: the budget gate sums over the Sim.
   */
  decisionId: bigint('decision_id', { mode: 'number' })
    .references(() => decision.id, { onDelete: 'set null' }),
  /** Set instead of `decision_id` when the call belongs to a scheduled reflection. */
  jobId: uuid('job_id').references(() => reflectionJob.jobId, { onDelete: 'set null' }),
  provider: text('provider').notNull(),
  requestedModel: text('requested_model').notNull(),
  /** The model ACTUALLY served, which can differ from the one requested. */
  servedModel: text('served_model'),
  generationId: text('generation_id'),
  finishReason: text('finish_reason'),
  /** pending | ok | error — the attempt's own lifecycle. */
  outcome: text('outcome').notNull().default('pending'),
  error: text('error'),
  latencyMs: doublePrecision('latency_ms').notNull().default(0),
  promptTokens: integer('prompt_tokens').notNull().default(0),
  completionTokens: integer('completion_tokens').notNull().default(0),
  totalTokens: integer('total_tokens').notNull().default(0),
  /** ⊂ completionTokens. Never add it to the total. */
  reasoningTokens: integer('reasoning_tokens').notNull().default(0),
  /** ⊂ promptTokens. */
  cachedPromptTokens: integer('cached_prompt_tokens').notNull().default(0),
  /** Exact decimal, read as a string — never a float. */
  costUsd: numeric('cost_usd'),
  rawUsage: jsonb('raw_usage'),
  /** The exact generation inputs and the model's full reply, verbatim. See ARCHITECTURE.md §9. */
  promptText: text('prompt_text'),
  responseText: text('response_text'),
  reasoningText: text('reasoning_text'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (t) => ({
  runFk: foreignKey({
    columns: [t.runId, t.playerId, t.simId],
    foreignColumns: [run.runId, run.playerId, run.simId],
    name: 'llm_call_run_fk',
  }).onDelete('restrict'),
  outcomeCheck: check('llm_call_outcome_check', sql`
    (${t.outcome} = 'pending' AND ${t.error} IS NULL AND ${t.completedAt} IS NULL)
    OR (${t.outcome} = 'ok' AND ${t.error} IS NULL AND ${t.completedAt} IS NOT NULL)
    OR (${t.outcome} = 'error' AND ${t.error} IS NOT NULL
        AND length(${t.error}) BETWEEN 1 AND 300 AND ${t.completedAt} IS NOT NULL)`),
  // Serves all three reads at once: the per-hour count, the lifetime spend sum, and /v1/status's
  // newest-attempt chain.
  simIdx: index('llm_call_sim_idx').on(t.playerId, t.simId, t.startedAt.desc()),
}))

/** The latest generation-fenced in-game runtime health for one Sim, upserted in place. */
export const modHealth = pgTable('mod_health', {
  playerId: text('player_id').notNull(),
  simId: text('sim_id').notNull(),
  /** The run this report invalidates; `run.valid` is written in the same transaction. */
  runId: uuid('run_id').references(() => run.runId, { onDelete: 'set null' }),
  /** The fence predicate in the upsert: an older generation never overwrites a newer report. */
  zoneGeneration: integer('zone_generation'),
  healthy: boolean('healthy').notNull(),
  snapshot: jsonb('snapshot').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.playerId, t.simId] }),
  simFk: foreignKey({
    columns: [t.playerId, t.simId],
    foreignColumns: [sim.playerId, sim.simId],
    name: 'mod_health_sim_fk',
  }).onDelete('cascade'),
}))

/* ─── vocabularies ─────────────────────────────────────────────────────────── */

/** Every way a request can end. Refusals are first-class — ARCHITECTURE.md §8. */
export const DECISION_OUTCOMES = [
  // No 'disabled'/'unconfigured': a Sim that is not running is refused above the record, so those
  // events produce no row at all. See the not-running gate in lib/decide.ts.
  // No 'no_sim': a scopeless event fails the one strict envelope and is refused 400 before any
  // gate, so it is a malformed request, never something the Sim lived through. See ARCHITECTURE §8.
  'act', 'drive', 'noop', 'deduped', 'off_lot', 'fast_forward',
  'loop_guard', 'no_actions', 'rejected_action', 'error',
  // The Sim spent a turn thinking about itself rather than acting. A first-class outcome because
  // it costs a model call and must be visible in the record as something other than a noop.
  'reflect',
  // The server's own refusals. They get a row so the record survives, and the tempo clock, loop
  // guard, novelty damper and memory cursor exclude them by predicate — see LIVED_OUTCOMES in
  // ledger.ts. Nothing here is something the Sim lived through.
  'budget', 'no_lease', 'capacity', 'deadline',
] as const
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number]

/** Unconfigured has no model; paused is configured but inert; enabled is lived. */
export const SIM_STATUSES = ['unconfigured', 'paused', 'enabled'] as const
export type SimStatus = (typeof SIM_STATUSES)[number]

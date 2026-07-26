CREATE TABLE "capture_session" (
	"session_id" uuid PRIMARY KEY NOT NULL,
	"ordinal" bigint GENERATED ALWAYS AS IDENTITY (sequence name "capture_session_ordinal_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"player_id" text NOT NULL,
	"active" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "decision" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "decision_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"event_id" bigint,
	"request_id" text,
	"dispatch_id" uuid,
	"idempotency_key" text,
	"outcome" text NOT NULL,
	"caused_by" text,
	"description" text,
	"action_id" text,
	"action_label" text,
	"status" text,
	"latency_ms" double precision DEFAULT 0 NOT NULL,
	"error" text,
	"abs_ticks" bigint,
	"sim_day" integer,
	"sim_hour" integer,
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decision_status_check" CHECK (
    "decision"."status" IS NULL
    OR "decision"."status" IN ('dispatched', 'opened', 'acted', 'failed', 'gone', 'unavailable')),
	CONSTRAINT "decision_clock_check" CHECK (
    ("decision"."sim_day" IS NULL OR "decision"."sim_day" BETWEEN 0 AND 6)
    AND ("decision"."sim_hour" IS NULL OR "decision"."sim_hour" BETWEEN 0 AND 23)
    AND ("decision"."abs_ticks" IS NULL OR "decision"."abs_ticks" >= 0))
);
--> statement-breakpoint
CREATE TABLE "decision_lease" (
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"request_id" text NOT NULL,
	"control_epoch" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "decision_lease_player_id_sim_id_pk" PRIMARY KEY("player_id","sim_id")
);
--> statement-breakpoint
CREATE TABLE "event_dedupe" (
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"event_id" text,
	"control_epoch" bigint NOT NULL,
	"claimed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "event_dedupe_player_id_sim_id_dedupe_key_pk" PRIMARY KEY("player_id","sim_id","dedupe_key"),
	CONSTRAINT "event_dedupe_control_epoch_check" CHECK ("event_dedupe"."control_epoch" >= 0)
);
--> statement-breakpoint
CREATE TABLE "game_event" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "game_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" uuid NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"event_id" text,
	"type" text NOT NULL,
	"dedupe_key" text,
	"on_lot" boolean DEFAULT true NOT NULL,
	"game_speed" integer DEFAULT 0 NOT NULL,
	"urgent" boolean NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"action_menu" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actions_health" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"character_sheet" text,
	"sim_context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sim_day" integer,
	"sim_hour" integer,
	"abs_ticks" bigint,
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_event_clock_check" CHECK (
    ("game_event"."sim_day" IS NULL OR "game_event"."sim_day" BETWEEN 0 AND 6)
    AND ("game_event"."sim_hour" IS NULL OR "game_event"."sim_hour" BETWEEN 0 AND 23)
    AND ("game_event"."abs_ticks" IS NULL OR "game_event"."abs_ticks" >= 0))
);
--> statement-breakpoint
CREATE TABLE "llm_call" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "llm_call_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"decision_id" bigint,
	"job_id" uuid,
	"provider" text NOT NULL,
	"requested_model" text NOT NULL,
	"served_model" text,
	"generation_id" text,
	"finish_reason" text,
	"outcome" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"latency_ms" double precision DEFAULT 0 NOT NULL,
	"prompt_tokens" integer DEFAULT 0 NOT NULL,
	"completion_tokens" integer DEFAULT 0 NOT NULL,
	"total_tokens" integer DEFAULT 0 NOT NULL,
	"reasoning_tokens" integer DEFAULT 0 NOT NULL,
	"cached_prompt_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric,
	"raw_usage" jsonb,
	"prompt_text" text,
	"response_text" text,
	"reasoning_text" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "llm_call_outcome_check" CHECK (
    ("llm_call"."outcome" = 'pending' AND "llm_call"."error" IS NULL AND "llm_call"."completed_at" IS NULL)
    OR ("llm_call"."outcome" = 'ok' AND "llm_call"."error" IS NULL AND "llm_call"."completed_at" IS NOT NULL)
    OR ("llm_call"."outcome" = 'error' AND "llm_call"."error" IS NOT NULL
        AND length("llm_call"."error") BETWEEN 1 AND 300 AND "llm_call"."completed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "memory" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "memory_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"written_by_job_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"stage" text NOT NULL,
	"body" text NOT NULL,
	"period" integer,
	"abs_ticks" bigint NOT NULL,
	"valid" boolean DEFAULT true NOT NULL,
	CONSTRAINT "memory_kind_check" CHECK ("memory"."kind" IN ('period', 'stage', 'soul')),
	CONSTRAINT "memory_stage_check" CHECK (
    "memory"."stage" IN ('infant', 'toddler', 'child', 'teen', 'youngadult', 'adult', 'elder')),
	CONSTRAINT "memory_abs_ticks_check" CHECK ("memory"."abs_ticks" >= 0),
	CONSTRAINT "memory_shape_check" CHECK (
    ("memory"."kind" = 'period' AND "memory"."period" IS NOT NULL AND "memory"."period" > 0)
    OR ("memory"."kind" IN ('stage', 'soul') AND "memory"."period" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "mod_health" (
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"run_id" uuid,
	"zone_generation" integer,
	"healthy" boolean NOT NULL,
	"snapshot" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mod_health_player_id_sim_id_pk" PRIMARY KEY("player_id","sim_id")
);
--> statement-breakpoint
CREATE TABLE "mod_request" (
	"request_id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"capture_session_id" uuid NOT NULL,
	"capture_sequence" bigint NOT NULL,
	"control_epoch" bigint NOT NULL,
	"claim_token" uuid,
	"claim_expires_at" timestamp with time zone,
	"response_json" text,
	"http_status" integer,
	"provider" text,
	CONSTRAINT "mod_request_capture_sequence_check" CHECK ("mod_request"."capture_sequence" > 0),
	CONSTRAINT "mod_request_claim_shape_check" CHECK (
    ("mod_request"."claim_token" IS NULL) = ("mod_request"."claim_expires_at" IS NULL)),
	CONSTRAINT "mod_request_response_shape_check" CHECK (
    ("mod_request"."response_json" IS NULL AND "mod_request"."http_status" IS NULL)
    OR ("mod_request"."response_json" IS NOT NULL AND "mod_request"."http_status" IS NOT NULL
        AND "mod_request"."claim_token" IS NULL AND "mod_request"."claim_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "parked_turn" (
	"request_id" text PRIMARY KEY NOT NULL,
	"state_json" text,
	"receipts_json" text DEFAULT '{}' NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"claim_token" uuid,
	"claimed_at" timestamp with time zone,
	CONSTRAINT "parked_turn_shape_check" CHECK (
    "parked_turn"."state_json" IS NOT NULL
    OR ("parked_turn"."claim_token" IS NULL AND "parked_turn"."claimed_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "player" (
	"player_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "player_owner_uq" UNIQUE("player_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "reflection_job" (
	"job_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"lane" text NOT NULL,
	"phase" text NOT NULL,
	"window_start_ticks" bigint NOT NULL,
	"window_end_ticks" bigint NOT NULL,
	"input_start_ticks" bigint NOT NULL,
	"input_start_decision_id" bigint NOT NULL,
	"input_end_decision_id" bigint NOT NULL,
	"period" integer,
	"from_stage" integer,
	"to_stage" integer,
	"stage_started_ticks" bigint,
	"transition_ticks" bigint,
	"depends_on_job_id" uuid,
	"claim_token" uuid,
	"claim_owner" text,
	"claim_control_epoch" bigint,
	"claim_capture_session_id" uuid,
	"claim_capture_sequence" bigint,
	"claim_expires_at" timestamp with time zone,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reflection_job_phase_check" CHECK (
    "reflection_job"."phase" IN ('generate', 'await_memory', 'final_period', 'stage_summary',
                   'completed', 'canceled')),
	CONSTRAINT "reflection_job_claim_shape_check" CHECK (
    ("reflection_job"."claim_token" IS NULL AND "reflection_job"."claim_owner" IS NULL
        AND "reflection_job"."claim_control_epoch" IS NULL AND "reflection_job"."claim_capture_session_id" IS NULL
        AND "reflection_job"."claim_capture_sequence" IS NULL AND "reflection_job"."claim_expires_at" IS NULL)
    OR ("reflection_job"."phase" NOT IN ('completed', 'canceled')
        AND "reflection_job"."claim_token" IS NOT NULL AND "reflection_job"."claim_owner" IS NOT NULL
        AND "reflection_job"."claim_control_epoch" IS NOT NULL AND "reflection_job"."claim_control_epoch" >= 0
        AND "reflection_job"."claim_capture_session_id" IS NOT NULL AND "reflection_job"."claim_capture_sequence" > 0
        AND "reflection_job"."claim_expires_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "run" (
	"run_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"label" text,
	"provider" text,
	"model" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"code_version" text,
	"config_digest" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"valid" boolean DEFAULT true NOT NULL,
	"invalid_reason" text,
	CONSTRAINT "run_sim_run_uq" UNIQUE("run_id","player_id","sim_id"),
	CONSTRAINT "run_config_digest_check" CHECK (
    "run"."config_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "sim" (
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"user_id" text NOT NULL,
	"sim_name" text,
	"household_id" text NOT NULL,
	"household_name" text NOT NULL,
	"status" text DEFAULT 'unconfigured' NOT NULL,
	"control_epoch" bigint DEFAULT 0 NOT NULL,
	"admitted_capture_session_id" uuid,
	"admitted_capture_sequence" bigint,
	"admitted_request_id" text,
	"provider" text,
	"model" text,
	"max_llm_calls_per_hour" integer,
	"min_response_interval_sim_min" integer,
	"budget_usd" numeric(12, 4),
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"memory_flush_interval_days" integer DEFAULT 7 NOT NULL,
	"soul_reflection_interval_days" integer DEFAULT 7 NOT NULL,
	"memory_flush_period" integer,
	"soul_reflection_period" integer,
	"memory_window_start_ticks" bigint,
	"memory_cursor_id" bigint,
	"soul_reflection_at_ticks" bigint,
	"schedule_observed_at_ticks" bigint,
	"memory_stage" integer,
	"stage_start_ticks" bigint,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sim_player_id_sim_id_pk" PRIMARY KEY("player_id","sim_id"),
	CONSTRAINT "sim_status_check" CHECK (
    "sim"."status" IN ('unconfigured', 'paused', 'enabled')),
	CONSTRAINT "sim_control_epoch_check" CHECK ("sim"."control_epoch" >= 0),
	CONSTRAINT "sim_admission_shape_check" CHECK (
    ("sim"."admitted_capture_session_id" IS NULL AND "sim"."admitted_capture_sequence" IS NULL)
    OR ("sim"."admitted_capture_session_id" IS NOT NULL AND "sim"."admitted_capture_sequence" > 0)),
	CONSTRAINT "sim_enabled_model_check" CHECK (
    "sim"."status" <> 'enabled' OR "sim"."model" IS NOT NULL),
	CONSTRAINT "sim_memory_stage_shape_check" CHECK (
    ("sim"."memory_stage" IS NULL AND "sim"."stage_start_ticks" IS NULL)
    OR ("sim"."memory_stage" IS NOT NULL AND "sim"."memory_stage" BETWEEN 0 AND 6
        AND "sim"."stage_start_ticks" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "user_setting" (
	"user_id" text NOT NULL,
	"key" text NOT NULL,
	"value" text,
	CONSTRAINT "user_setting_user_id_key_pk" PRIMARY KEY("user_id","key")
);
--> statement-breakpoint
CREATE TABLE "auth_account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_api_key" (
	"id" text PRIMARY KEY NOT NULL,
	"config_id" text DEFAULT 'default' NOT NULL,
	"name" text,
	"start" text,
	"prefix" text,
	"key" text NOT NULL,
	"reference_id" text NOT NULL,
	"refill_interval" text,
	"refill_amount" text,
	"last_refill_at" timestamp with time zone,
	"enabled" boolean DEFAULT true NOT NULL,
	"rate_limit_enabled" boolean DEFAULT true NOT NULL,
	"rate_limit_time_window" text,
	"rate_limit_max" text,
	"request_count" text DEFAULT '0' NOT NULL,
	"remaining" text,
	"last_request" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"permissions" text,
	"metadata" text
);
--> statement-breakpoint
CREATE TABLE "auth_session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "capture_session" ADD CONSTRAINT "capture_session_player_id_player_player_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."player"("player_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision" ADD CONSTRAINT "decision_event_id_game_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."game_event"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision" ADD CONSTRAINT "decision_request_id_mod_request_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."mod_request"("request_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision" ADD CONSTRAINT "decision_run_fk" FOREIGN KEY ("run_id","player_id","sim_id") REFERENCES "public"."run"("run_id","player_id","sim_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_lease" ADD CONSTRAINT "decision_lease_request_id_mod_request_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."mod_request"("request_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_lease" ADD CONSTRAINT "decision_lease_sim_fk" FOREIGN KEY ("player_id","sim_id") REFERENCES "public"."sim"("player_id","sim_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_dedupe" ADD CONSTRAINT "event_dedupe_sim_fk" FOREIGN KEY ("player_id","sim_id") REFERENCES "public"."sim"("player_id","sim_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_event" ADD CONSTRAINT "game_event_run_fk" FOREIGN KEY ("run_id","player_id","sim_id") REFERENCES "public"."run"("run_id","player_id","sim_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_call" ADD CONSTRAINT "llm_call_decision_id_decision_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."decision"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_call" ADD CONSTRAINT "llm_call_job_id_reflection_job_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."reflection_job"("job_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_call" ADD CONSTRAINT "llm_call_run_fk" FOREIGN KEY ("run_id","player_id","sim_id") REFERENCES "public"."run"("run_id","player_id","sim_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory" ADD CONSTRAINT "memory_written_by_job_id_reflection_job_job_id_fk" FOREIGN KEY ("written_by_job_id") REFERENCES "public"."reflection_job"("job_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory" ADD CONSTRAINT "memory_sim_fk" FOREIGN KEY ("player_id","sim_id") REFERENCES "public"."sim"("player_id","sim_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mod_health" ADD CONSTRAINT "mod_health_run_id_run_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("run_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mod_health" ADD CONSTRAINT "mod_health_sim_fk" FOREIGN KEY ("player_id","sim_id") REFERENCES "public"."sim"("player_id","sim_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mod_request" ADD CONSTRAINT "mod_request_capture_session_id_capture_session_session_id_fk" FOREIGN KEY ("capture_session_id") REFERENCES "public"."capture_session"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mod_request" ADD CONSTRAINT "mod_request_sim_fk" FOREIGN KEY ("player_id","sim_id") REFERENCES "public"."sim"("player_id","sim_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parked_turn" ADD CONSTRAINT "parked_turn_request_id_mod_request_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."mod_request"("request_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player" ADD CONSTRAINT "player_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reflection_job" ADD CONSTRAINT "reflection_job_claim_capture_session_id_capture_session_session_id_fk" FOREIGN KEY ("claim_capture_session_id") REFERENCES "public"."capture_session"("session_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reflection_job" ADD CONSTRAINT "reflection_job_sim_fk" FOREIGN KEY ("player_id","sim_id") REFERENCES "public"."sim"("player_id","sim_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reflection_job" ADD CONSTRAINT "reflection_job_depends_on_fk" FOREIGN KEY ("depends_on_job_id") REFERENCES "public"."reflection_job"("job_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run" ADD CONSTRAINT "run_sim_fk" FOREIGN KEY ("player_id","sim_id") REFERENCES "public"."sim"("player_id","sim_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim" ADD CONSTRAINT "sim_admitted_capture_session_id_capture_session_session_id_fk" FOREIGN KEY ("admitted_capture_session_id") REFERENCES "public"."capture_session"("session_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim" ADD CONSTRAINT "sim_admitted_request_id_mod_request_request_id_fk" FOREIGN KEY ("admitted_request_id") REFERENCES "public"."mod_request"("request_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim" ADD CONSTRAINT "sim_memory_cursor_id_decision_id_fk" FOREIGN KEY ("memory_cursor_id") REFERENCES "public"."decision"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim" ADD CONSTRAINT "sim_owner_fk" FOREIGN KEY ("player_id","user_id") REFERENCES "public"."player"("player_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_setting" ADD CONSTRAINT "user_setting_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_account" ADD CONSTRAINT "auth_account_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_api_key" ADD CONSTRAINT "auth_api_key_reference_id_auth_user_id_fk" FOREIGN KEY ("reference_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_session" ADD CONSTRAINT "auth_session_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "capture_session_ordinal_uq" ON "capture_session" USING btree ("ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "capture_session_active_player_uq" ON "capture_session" USING btree ("player_id") WHERE "capture_session"."active";--> statement-breakpoint
CREATE INDEX "decision_sim_idx" ON "decision" USING btree ("player_id","sim_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "decision_outcome_idx" ON "decision" USING btree ("player_id","sim_id","outcome","id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "decision_dispatch_uq" ON "decision" USING btree ("dispatch_id") WHERE "decision"."dispatch_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "decision_idempotency_uq" ON "decision" USING btree ("player_id","sim_id","idempotency_key") WHERE "decision"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "game_event_sim_idx" ON "game_event" USING btree ("player_id","sim_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "llm_call_sim_idx" ON "llm_call" USING btree ("player_id","sim_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "memory_sim_idx" ON "memory" USING btree ("player_id","sim_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_period_uq" ON "memory" USING btree ("player_id","sim_id","kind","period") WHERE "memory"."period" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "mod_request_capture_uq" ON "mod_request" USING btree ("capture_session_id","capture_sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "reflection_job_active_lane_uq" ON "reflection_job" USING btree ("player_id","sim_id","lane") WHERE "reflection_job"."phase" NOT IN ('completed', 'canceled');--> statement-breakpoint
CREATE INDEX "reflection_job_claim_expiry_idx" ON "reflection_job" USING btree ("phase","claim_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "run_identity_uq" ON "run" USING btree ("player_id","sim_id","model","config_digest");--> statement-breakpoint
CREATE INDEX "sim_status_idx" ON "sim" USING btree ("status");--> statement-breakpoint
CREATE INDEX "sim_user_idx" ON "sim" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auth_account_user_idx" ON "auth_account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auth_api_key_key_idx" ON "auth_api_key" USING btree ("key");--> statement-breakpoint
CREATE INDEX "auth_api_key_reference_idx" ON "auth_api_key" USING btree ("reference_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_session_token_idx" ON "auth_session" USING btree ("token");--> statement-breakpoint
CREATE INDEX "auth_session_user_idx" ON "auth_session" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_user_email_idx" ON "auth_user" USING btree ("email");--> statement-breakpoint
CREATE INDEX "auth_verification_identifier_idx" ON "auth_verification" USING btree ("identifier");
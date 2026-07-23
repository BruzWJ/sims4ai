CREATE SCHEMA "auth";
--> statement-breakpoint
CREATE SCHEMA "research";
--> statement-breakpoint
CREATE SCHEMA "sim";
--> statement-breakpoint
CREATE TABLE "sim"."capture_session" (
	"session_id" uuid PRIMARY KEY NOT NULL,
	"ordinal" bigint GENERATED ALWAYS AS IDENTITY (sequence name "sim"."capture_session_ordinal_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" text NOT NULL,
	"player_id" text NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research"."decision" (
	"decision_uid" uuid PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"session_id" uuid,
	"sim_uid" uuid NOT NULL,
	"event_uid" uuid,
	"request_id" text,
	"trigger" text,
	"outcome" text NOT NULL,
	"used_llm" boolean DEFAULT false NOT NULL,
	"action_id" text,
	"action_label" text,
	"reason" text,
	"latency_ms" double precision DEFAULT 0 NOT NULL,
	"actions_offered" integer DEFAULT 0 NOT NULL,
	"actions_blocked" integer DEFAULT 0 NOT NULL,
	"actions_ranked" integer DEFAULT 0 NOT NULL,
	"error" text,
	"sim_day" integer,
	"sim_hour" integer,
	"abs_ticks" bigint,
	CONSTRAINT "decision_clock_check" CHECK (
    ("research"."decision"."sim_day" IS NULL OR "research"."decision"."sim_day" BETWEEN 0 AND 6)
    AND ("research"."decision"."sim_hour" IS NULL OR "research"."decision"."sim_hour" BETWEEN 0 AND 23)
    AND ("research"."decision"."abs_ticks" IS NULL OR "research"."decision"."abs_ticks" >= 0))
);
--> statement-breakpoint
CREATE TABLE "sim"."decision_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sim"."decision_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"scope" text NOT NULL,
	"event_id" text,
	"dispatch_id" uuid,
	"source" text,
	"idempotency_key" text,
	"trigger" text,
	"action_id" text,
	"action_label" text,
	"description" text,
	"used_llm" boolean,
	"caused_by" text,
	"status" text,
	"abs_ticks" bigint,
	"sim_day" integer,
	"sim_hour" integer,
	"ts" double precision NOT NULL,
	CONSTRAINT "decision_log_status_check" CHECK (
    "sim"."decision_log"."status" IS NULL OR "sim"."decision_log"."status" IN ('acted', 'failed', 'gone', 'unavailable'))
);
--> statement-breakpoint
CREATE TABLE "sim"."dedupe" (
	"scope" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"event_id" text,
	"control_epoch" bigint NOT NULL,
	"claimed_at" double precision NOT NULL,
	CONSTRAINT "dedupe_scope_dedupe_key_pk" PRIMARY KEY("scope","dedupe_key"),
	CONSTRAINT "dedupe_control_epoch_check" CHECK ("sim"."dedupe"."control_epoch" >= 0)
);
--> statement-breakpoint
CREATE TABLE "research"."game_event" (
	"event_uid" uuid PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"session_id" uuid,
	"sim_uid" uuid NOT NULL,
	"event_id" text,
	"type" text NOT NULL,
	"dedupe_key" text,
	"on_lot" boolean DEFAULT true NOT NULL,
	"game_speed" integer DEFAULT 0 NOT NULL,
	"urgent" boolean NOT NULL,
	"sim_day" integer,
	"sim_hour" integer,
	"abs_ticks" bigint,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actions" text,
	"actions_health" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "game_event_clock_check" CHECK (
    ("research"."game_event"."sim_day" IS NULL OR "research"."game_event"."sim_day" BETWEEN 0 AND 6)
    AND ("research"."game_event"."sim_hour" IS NULL OR "research"."game_event"."sim_hour" BETWEEN 0 AND 23)
    AND ("research"."game_event"."abs_ticks" IS NULL OR "research"."game_event"."abs_ticks" >= 0))
);
--> statement-breakpoint
CREATE TABLE "sim"."ingress_receipt" (
	"kind" text NOT NULL,
	"user_id" text NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"request_id" text PRIMARY KEY NOT NULL,
	"request_hash" text NOT NULL,
	"capture_session_id" uuid NOT NULL,
	"capture_sequence" bigint NOT NULL,
	"control_epoch" bigint NOT NULL,
	"claim_token" uuid,
	"response_json" text,
	"http_status" integer,
	"provider" text,
	CONSTRAINT "ingress_receipt_capture_sequence_check" CHECK ("sim"."ingress_receipt"."capture_sequence" > 0),
	CONSTRAINT "ingress_receipt_response_shape_check" CHECK (
    ("sim"."ingress_receipt"."response_json" IS NULL AND "sim"."ingress_receipt"."http_status" IS NULL)
    OR ("sim"."ingress_receipt"."response_json" IS NOT NULL AND "sim"."ingress_receipt"."http_status" IS NOT NULL
        AND "sim"."ingress_receipt"."claim_token" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "sim"."lease" (
	"scope" text PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL,
	"control_epoch" bigint NOT NULL,
	"expires_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research"."llm_call" (
	"call_uid" uuid PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"session_id" uuid,
	"sim_uid" uuid NOT NULL,
	"decision_uid" uuid,
	"provider" text,
	"model" text,
	"generation_id" text,
	"finish_reason" text,
	"attempt" integer DEFAULT 1 NOT NULL,
	"latency_ms" double precision DEFAULT 0 NOT NULL,
	"prompt_tokens" integer DEFAULT 0 NOT NULL,
	"completion_tokens" integer DEFAULT 0 NOT NULL,
	"total_tokens" integer DEFAULT 0 NOT NULL,
	"reasoning_tokens" integer DEFAULT 0 NOT NULL,
	"cached_prompt_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric,
	"outcome" text DEFAULT 'ok' NOT NULL,
	"error" text,
	"prompt_layers" text,
	"messages" text,
	"raw_response" text,
	"response_text" text,
	"reasoning_text" text,
	"raw_usage" jsonb,
	"sim_day" integer,
	"sim_hour" integer,
	"abs_ticks" bigint,
	CONSTRAINT "llm_call_clock_check" CHECK (
    ("research"."llm_call"."sim_day" IS NULL OR "research"."llm_call"."sim_day" BETWEEN 0 AND 6)
    AND ("research"."llm_call"."sim_hour" IS NULL OR "research"."llm_call"."sim_hour" BETWEEN 0 AND 23)
    AND ("research"."llm_call"."abs_ticks" IS NULL OR "research"."llm_call"."abs_ticks" >= 0))
);
--> statement-breakpoint
CREATE TABLE "sim"."mod_health" (
	"scope" text PRIMARY KEY NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"event_id" text NOT NULL,
	"zone_generation" integer,
	"healthy" boolean NOT NULL,
	"snapshot" jsonb NOT NULL,
	"abs_ticks" bigint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research"."observation" (
	"obs_uid" uuid PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"session_id" uuid,
	"sim_uid" uuid NOT NULL,
	"event_uid" uuid,
	"sim_name" text,
	"age" text,
	"mood" text,
	"mood_intensity" integer,
	"needs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"career" jsonb,
	"location" text,
	"money" double precision,
	"sheet" text,
	"context" text,
	"sim_day" integer,
	"sim_hour" integer,
	"abs_ticks" bigint,
	CONSTRAINT "observation_clock_check" CHECK (
    ("research"."observation"."sim_day" IS NULL OR "research"."observation"."sim_day" BETWEEN 0 AND 6)
    AND ("research"."observation"."sim_hour" IS NULL OR "research"."observation"."sim_hour" BETWEEN 0 AND 23)
    AND ("research"."observation"."abs_ticks" IS NULL OR "research"."observation"."abs_ticks" >= 0))
);
--> statement-breakpoint
CREATE TABLE "sim"."llm_call" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sim"."llm_call_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"scope" text NOT NULL,
	"ts" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sim"."pending" (
	"request_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"control_epoch" bigint NOT NULL,
	"capture_session_id" uuid NOT NULL,
	"capture_sequence" bigint NOT NULL,
	"state_json" text,
	"receipts_json" text DEFAULT '{}' NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"claim_token" uuid,
	"claimed_at" double precision,
	CONSTRAINT "pending_control_epoch_check" CHECK ("sim"."pending"."control_epoch" >= 0),
	CONSTRAINT "pending_capture_sequence_check" CHECK ("sim"."pending"."capture_sequence" > 0),
	CONSTRAINT "pending_shape_check" CHECK (
    "sim"."pending"."state_json" IS NOT NULL
    OR ("sim"."pending"."claim_token" IS NULL AND "sim"."pending"."claimed_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "sim"."player_owner" (
	"player_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sim"."provider_attempt" (
	"scope" text PRIMARY KEY NOT NULL,
	"attempt_id" bigint NOT NULL,
	"provider" text NOT NULL,
	"requested_model" text NOT NULL,
	"provider_config_digest" text NOT NULL,
	"run_config_digest" text NOT NULL,
	"outcome" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"ts" double precision NOT NULL,
	"completed_at" double precision,
	CONSTRAINT "provider_attempt_digest_check" CHECK (
    "sim"."provider_attempt"."provider_config_digest" ~ '^[0-9a-f]{64}$'
    AND "sim"."provider_attempt"."run_config_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "provider_attempt_outcome_check" CHECK (
    ("sim"."provider_attempt"."outcome" = 'pending' AND "sim"."provider_attempt"."error" IS NULL AND "sim"."provider_attempt"."completed_at" IS NULL)
    OR ("sim"."provider_attempt"."outcome" = 'ok' AND "sim"."provider_attempt"."error" IS NULL AND "sim"."provider_attempt"."completed_at" IS NOT NULL)
    OR ("sim"."provider_attempt"."outcome" = 'error' AND "sim"."provider_attempt"."error" IS NOT NULL
        AND length("sim"."provider_attempt"."error") BETWEEN 1 AND 300 AND "sim"."provider_attempt"."completed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "research"."sim" (
	"sim_uid" uuid PRIMARY KEY NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"sim_name" text,
	"sim_name_observed_at" timestamp with time zone,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "research"."run" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"sim_uid" uuid NOT NULL,
	"label" text,
	"provider" text,
	"model" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"code_version" text,
	"config_digest" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"status" text DEFAULT 'running' NOT NULL,
	"valid" boolean DEFAULT true NOT NULL,
	"invalid_reason" text,
	CONSTRAINT "run_config_digest_check" CHECK (
    "research"."run"."config_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "research"."runtime_health" (
	"health_uid" uuid PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"session_id" uuid,
	"sim_uid" uuid NOT NULL,
	"event_uid" uuid,
	"event_id" text NOT NULL,
	"zone_generation" integer,
	"healthy" boolean NOT NULL,
	"snapshot" jsonb NOT NULL,
	"sim_day" integer,
	"sim_hour" integer,
	"abs_ticks" bigint,
	CONSTRAINT "runtime_health_clock_check" CHECK (
    ("research"."runtime_health"."sim_day" IS NULL OR "research"."runtime_health"."sim_day" BETWEEN 0 AND 6)
    AND ("research"."runtime_health"."sim_hour" IS NULL OR "research"."runtime_health"."sim_hour" BETWEEN 0 AND 23)
    AND ("research"."runtime_health"."abs_ticks" IS NULL OR "research"."runtime_health"."abs_ticks" >= 0))
);
--> statement-breakpoint
CREATE TABLE "sim"."scheduled_work" (
	"work_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"lane" text NOT NULL,
	"kind" text NOT NULL,
	"phase" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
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
	"final_period_start_ticks" bigint,
	"final_period_end_ticks" bigint,
	"final_period_start_decision_id" bigint,
	"final_period_end_decision_id" bigint,
	"depends_on_work_id" uuid,
	"aspiration_applied" boolean DEFAULT false NOT NULL,
	"reflected_soul" text,
	"claim_token" uuid,
	"claim_owner" text,
	"claim_control_epoch" bigint,
	"claim_capture_session_id" uuid,
	"claim_capture_sequence" bigint,
	"claim_expires_at" double precision,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduled_work_claim_shape_check" CHECK (
    ("sim"."scheduled_work"."claim_token" IS NULL AND "sim"."scheduled_work"."claim_owner" IS NULL
        AND "sim"."scheduled_work"."claim_control_epoch" IS NULL AND "sim"."scheduled_work"."claim_capture_session_id" IS NULL
        AND "sim"."scheduled_work"."claim_capture_sequence" IS NULL AND "sim"."scheduled_work"."claim_expires_at" IS NULL)
    OR ("sim"."scheduled_work"."state" = 'pending' AND "sim"."scheduled_work"."claim_token" IS NOT NULL AND "sim"."scheduled_work"."claim_owner" IS NOT NULL
        AND "sim"."scheduled_work"."claim_control_epoch" IS NOT NULL AND "sim"."scheduled_work"."claim_control_epoch" >= 0
        AND "sim"."scheduled_work"."claim_capture_session_id" IS NOT NULL AND "sim"."scheduled_work"."claim_capture_sequence" > 0
        AND "sim"."scheduled_work"."claim_expires_at" IS NOT NULL)),
	CONSTRAINT "scheduled_work_aspiration_applied_shape_check" CHECK (
    NOT "sim"."scheduled_work"."aspiration_applied"
    OR ("sim"."scheduled_work"."lane" = 'soul' AND "sim"."scheduled_work"."kind" = 'soul_reflection'
        AND "sim"."scheduled_work"."depends_on_work_id" IS NOT NULL)),
	CONSTRAINT "scheduled_work_reflected_soul_owner_check" CHECK (
    "sim"."scheduled_work"."reflected_soul" IS NULL
    OR ("sim"."scheduled_work"."lane" = 'soul' AND "sim"."scheduled_work"."kind" = 'soul_reflection'
        AND "sim"."scheduled_work"."state" IN ('completed', 'canceled'))),
	CONSTRAINT "scheduled_work_completed_soul_result_check" CHECK (
    NOT ("sim"."scheduled_work"."lane" = 'soul' AND "sim"."scheduled_work"."kind" = 'soul_reflection' AND "sim"."scheduled_work"."state" = 'completed')
    OR "sim"."scheduled_work"."reflected_soul" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "research"."session" (
	"session_id" uuid PRIMARY KEY NOT NULL,
	"code_version" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sim"."config" (
	"user_id" text NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"sim_name" text,
	"household_id" text,
	"household_name" text,
	"status" text DEFAULT 'unconfigured' NOT NULL,
	"control_epoch" bigint DEFAULT 0 NOT NULL,
	"admitted_capture_session_id" uuid,
	"admitted_capture_sequence" bigint,
	"admitted_request_id" text,
	"provider" text,
	"model" text,
	"max_llm_calls_per_hour" integer,
	"min_response_interval_s" integer,
	"budget_usd" numeric(12, 4),
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"soul" text,
	"memory_flush_interval_days" integer DEFAULT 7 NOT NULL,
	"soul_reflection_interval_days" integer DEFAULT 7 NOT NULL,
	"memory_flush_period" integer,
	"soul_reflection_period" integer,
	"memory_window_start_ticks" bigint,
	"memory_cursor_id" bigint DEFAULT 0 NOT NULL,
	"soul_reflection_at_ticks" bigint,
	"schedule_observed_at_ticks" bigint,
	"memory_stage" integer,
	"stage_start_ticks" bigint,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_player_id_sim_id_pk" PRIMARY KEY("player_id","sim_id"),
	CONSTRAINT "config_status_check" CHECK (
    "sim"."config"."status" IN ('unconfigured', 'paused', 'enabled')),
	CONSTRAINT "config_control_epoch_check" CHECK ("sim"."config"."control_epoch" >= 0),
	CONSTRAINT "config_admission_shape_check" CHECK (
    ("sim"."config"."admitted_capture_session_id" IS NULL
      AND "sim"."config"."admitted_capture_sequence" IS NULL AND "sim"."config"."admitted_request_id" IS NULL)
    OR ("sim"."config"."admitted_capture_session_id" IS NOT NULL
      AND "sim"."config"."admitted_capture_sequence" > 0 AND "sim"."config"."admitted_request_id" IS NOT NULL)),
	CONSTRAINT "config_enabled_model_check" CHECK (
    "sim"."config"."status" <> 'enabled' OR "sim"."config"."model" IS NOT NULL),
	CONSTRAINT "config_memory_stage_shape_check" CHECK (
    ("sim"."config"."memory_stage" IS NULL AND "sim"."config"."stage_start_ticks" IS NULL)
    OR ("sim"."config"."memory_stage" IS NOT NULL AND "sim"."config"."memory_stage" BETWEEN 0 AND 6
        AND "sim"."config"."stage_start_ticks" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "sim"."memory" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sim"."memory_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"kind" text NOT NULL,
	"stage" text NOT NULL,
	"body" text NOT NULL,
	"period" integer,
	"abs_ticks" bigint NOT NULL,
	"valid" boolean DEFAULT true NOT NULL,
	"invalidated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_kind_check" CHECK ("sim"."memory"."kind" IN ('period', 'stage')),
	CONSTRAINT "memory_stage_check" CHECK (
    "sim"."memory"."stage" IN ('infant', 'toddler', 'child', 'teen', 'youngadult', 'adult', 'elder')),
	CONSTRAINT "memory_abs_ticks_check" CHECK ("sim"."memory"."abs_ticks" >= 0),
	CONSTRAINT "memory_shape_check" CHECK (
    ("sim"."memory"."kind" = 'period' AND "sim"."memory"."period" IS NOT NULL AND "sim"."memory"."period" > 0)
    OR ("sim"."memory"."kind" = 'stage' AND "sim"."memory"."period" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "research"."text_blob" (
	"digest" text PRIMARY KEY NOT NULL,
	"body" text NOT NULL,
	"byte_len" integer NOT NULL,
	"kind" text,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research"."tool_call" (
	"tool_uid" uuid PRIMARY KEY NOT NULL,
	"dispatch_id" uuid NOT NULL,
	"phase" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"session_id" uuid,
	"sim_uid" uuid NOT NULL,
	"decision_uid" uuid,
	"request_id" text,
	"name" text NOT NULL,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text NOT NULL,
	"result" jsonb,
	"error" text,
	"latency_ms" double precision DEFAULT 0 NOT NULL,
	"sim_day" integer,
	"sim_hour" integer,
	"abs_ticks" bigint,
	CONSTRAINT "tool_call_clock_check" CHECK (
    ("research"."tool_call"."sim_day" IS NULL OR "research"."tool_call"."sim_day" BETWEEN 0 AND 6)
    AND ("research"."tool_call"."sim_hour" IS NULL OR "research"."tool_call"."sim_hour" BETWEEN 0 AND 23)
    AND ("research"."tool_call"."abs_ticks" IS NULL OR "research"."tool_call"."abs_ticks" >= 0))
);
--> statement-breakpoint
CREATE TABLE "sim"."user_setting" (
	"user_id" text NOT NULL,
	"key" text NOT NULL,
	"value" text,
	"is_secret" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_setting_user_id_key_pk" PRIMARY KEY("user_id","key")
);
--> statement-breakpoint
CREATE TABLE "auth"."account" (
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
CREATE TABLE "auth"."apikey" (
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
CREATE TABLE "auth"."session" (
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
CREATE TABLE "auth"."user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth"."verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "research"."game_event" ADD CONSTRAINT "game_event_actions_text_blob_digest_fk" FOREIGN KEY ("actions") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim"."ingress_receipt" ADD CONSTRAINT "ingress_receipt_capture_session_id_capture_session_session_id_fk" FOREIGN KEY ("capture_session_id") REFERENCES "sim"."capture_session"("session_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."llm_call" ADD CONSTRAINT "llm_call_prompt_layers_text_blob_digest_fk" FOREIGN KEY ("prompt_layers") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."llm_call" ADD CONSTRAINT "llm_call_messages_text_blob_digest_fk" FOREIGN KEY ("messages") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."llm_call" ADD CONSTRAINT "llm_call_raw_response_text_blob_digest_fk" FOREIGN KEY ("raw_response") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."llm_call" ADD CONSTRAINT "llm_call_response_text_text_blob_digest_fk" FOREIGN KEY ("response_text") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."llm_call" ADD CONSTRAINT "llm_call_reasoning_text_text_blob_digest_fk" FOREIGN KEY ("reasoning_text") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."observation" ADD CONSTRAINT "observation_sheet_text_blob_digest_fk" FOREIGN KEY ("sheet") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."observation" ADD CONSTRAINT "observation_context_text_blob_digest_fk" FOREIGN KEY ("context") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim"."pending" ADD CONSTRAINT "pending_capture_session_id_capture_session_session_id_fk" FOREIGN KEY ("capture_session_id") REFERENCES "sim"."capture_session"("session_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim"."provider_attempt" ADD CONSTRAINT "provider_attempt_attempt_id_llm_call_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "sim"."llm_call"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."run" ADD CONSTRAINT "run_sim_uid_sim_sim_uid_fk" FOREIGN KEY ("sim_uid") REFERENCES "research"."sim"("sim_uid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim"."scheduled_work" ADD CONSTRAINT "scheduled_work_claim_capture_session_id_capture_session_session_id_fk" FOREIGN KEY ("claim_capture_session_id") REFERENCES "sim"."capture_session"("session_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim"."config" ADD CONSTRAINT "config_admitted_capture_session_id_capture_session_session_id_fk" FOREIGN KEY ("admitted_capture_session_id") REFERENCES "sim"."capture_session"("session_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "capture_session_ordinal_uq" ON "sim"."capture_session" USING btree ("ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "capture_session_active_player_uq" ON "sim"."capture_session" USING btree ("player_id") WHERE "sim"."capture_session"."active";--> statement-breakpoint
CREATE INDEX "decision_sim_ts_idx" ON "research"."decision" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "decision_run_idx" ON "research"."decision" USING btree ("run_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "decision_outcome_idx" ON "research"."decision" USING btree ("outcome","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "decision_event_idx" ON "research"."decision" USING btree ("event_uid");--> statement-breakpoint
CREATE INDEX "decision_log_scope_idx" ON "sim"."decision_log" USING btree ("scope","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "decision_log_event_idx" ON "sim"."decision_log" USING btree ("scope","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "decision_log_dispatch_uq" ON "sim"."decision_log" USING btree ("dispatch_id") WHERE "sim"."decision_log"."dispatch_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "decision_log_idempotency_uq" ON "sim"."decision_log" USING btree ("scope","idempotency_key") WHERE "sim"."decision_log"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "game_event_sim_ts_idx" ON "research"."game_event" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "game_event_run_idx" ON "research"."game_event" USING btree ("run_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "game_event_type_idx" ON "research"."game_event" USING btree ("type","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "ingress_receipt_capture_uq" ON "sim"."ingress_receipt" USING btree ("capture_session_id","capture_sequence");--> statement-breakpoint
CREATE INDEX "llm_call_sim_ts_idx" ON "research"."llm_call" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "llm_call_run_idx" ON "research"."llm_call" USING btree ("run_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "llm_call_model_idx" ON "research"."llm_call" USING btree ("model","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "llm_call_decision_idx" ON "research"."llm_call" USING btree ("decision_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "mod_health_player_sim_uq" ON "sim"."mod_health" USING btree ("player_id","sim_id");--> statement-breakpoint
CREATE INDEX "observation_sim_ts_idx" ON "research"."observation" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "llm_call_scope_ts_idx" ON "sim"."llm_call" USING btree ("scope","ts");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_attempt_attempt_uq" ON "sim"."provider_attempt" USING btree ("attempt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sim_player_sim_uq" ON "research"."sim" USING btree ("player_id","sim_id");--> statement-breakpoint
CREATE INDEX "run_sim_idx" ON "research"."run" USING btree ("sim_uid","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "run_open_identity_uq" ON "research"."run" USING btree ("sim_uid","model","config_digest") WHERE "research"."run"."status" = 'running';--> statement-breakpoint
CREATE INDEX "runtime_health_sim_ts_idx" ON "research"."runtime_health" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runtime_health_run_idx" ON "research"."runtime_health" USING btree ("run_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "scheduled_work_active_lane_uq" ON "sim"."scheduled_work" USING btree ("player_id","sim_id","lane") WHERE "sim"."scheduled_work"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "scheduled_work_claim_expiry_idx" ON "sim"."scheduled_work" USING btree ("state","claim_expires_at");--> statement-breakpoint
CREATE INDEX "config_status_idx" ON "sim"."config" USING btree ("status");--> statement-breakpoint
CREATE INDEX "config_user_idx" ON "sim"."config" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "memory_sim_idx" ON "sim"."memory" USING btree ("player_id","sim_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_period_uq" ON "sim"."memory" USING btree ("player_id","sim_id","period") WHERE "sim"."memory"."kind" = 'period';--> statement-breakpoint
CREATE UNIQUE INDEX "tool_call_dispatch_phase_revision_uq" ON "research"."tool_call" USING btree ("dispatch_id","phase","revision");--> statement-breakpoint
CREATE INDEX "tool_call_sim_ts_idx" ON "research"."tool_call" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "tool_call_run_idx" ON "research"."tool_call" USING btree ("run_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "auth_account_user_idx" ON "auth"."account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auth_apikey_key_idx" ON "auth"."apikey" USING btree ("key");--> statement-breakpoint
CREATE INDEX "auth_apikey_reference_idx" ON "auth"."apikey" USING btree ("reference_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_session_token_idx" ON "auth"."session" USING btree ("token");--> statement-breakpoint
CREATE INDEX "auth_session_user_idx" ON "auth"."session" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_user_email_idx" ON "auth"."user" USING btree ("email");--> statement-breakpoint
CREATE INDEX "auth_verification_identifier_idx" ON "auth"."verification" USING btree ("identifier");
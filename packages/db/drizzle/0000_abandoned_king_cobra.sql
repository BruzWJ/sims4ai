CREATE SCHEMA "auth";
--> statement-breakpoint
CREATE SCHEMA "research";
--> statement-breakpoint
CREATE SCHEMA "sim";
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
	"action_menu" text,
	"error" text,
	"sim_day" integer,
	"sim_hour" integer,
	"abs_ticks" bigint,
	"save_gen" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sim"."decision_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sim"."decision_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"scope" text NOT NULL,
	"trigger" text,
	"action_hash" text,
	"ts" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sim"."dedupe" (
	"scope" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"event_id" text,
	"claimed_at" double precision NOT NULL,
	CONSTRAINT "dedupe_scope_dedupe_key_pk" PRIMARY KEY("scope","dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "research"."game_event" (
	"event_uid" uuid PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"session_id" uuid,
	"sim_uid" uuid NOT NULL,
	"event_id" text,
	"request_id" text,
	"type" text NOT NULL,
	"routine" boolean DEFAULT false NOT NULL,
	"dedupe_key" text,
	"on_lot" boolean DEFAULT true NOT NULL,
	"game_speed" integer DEFAULT 0 NOT NULL,
	"sim_day" integer,
	"sim_hour" integer,
	"abs_ticks" bigint,
	"save_gen" text DEFAULT '' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actions" text
);
--> statement-breakpoint
CREATE TABLE "sim"."lease" (
	"scope" text PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL,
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
	"cost_usd" numeric(14, 8),
	"outcome" text DEFAULT 'ok' NOT NULL,
	"error" text,
	"prompt_layers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"messages" text,
	"response_text" text,
	"reasoning_text" text,
	"raw_usage" jsonb
);
--> statement-breakpoint
CREATE TABLE "sim"."llm_call" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sim"."llm_call_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"scope" text NOT NULL,
	"ts" double precision NOT NULL,
	"request_id" text,
	"trigger" text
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
	"save_gen" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sim"."pending" (
	"request_id" text PRIMARY KEY NOT NULL,
	"state_json" text NOT NULL,
	"parked_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research"."sim" (
	"sim_uid" uuid PRIMARY KEY NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"sim_name" text,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "research"."run" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"sim_uid" uuid NOT NULL,
	"label" text,
	"provider" text,
	"model" text,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"code_version" text,
	"config_digest" text DEFAULT '' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"status" text DEFAULT 'running' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research"."session" (
	"session_id" uuid PRIMARY KEY NOT NULL,
	"sidecar_version" text,
	"code_version" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sim"."config" (
	"user_id" text,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"sim_name" text,
	"status" text DEFAULT 'unconfigured' NOT NULL,
	"provider" text,
	"model" text,
	"autonomy" text DEFAULT 'live' NOT NULL,
	"max_llm_calls_per_hour" integer,
	"min_response_interval_s" integer,
	"budget_usd" numeric(12, 4),
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"profile" text,
	"goals" text,
	"routine" text,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_player_id_sim_id_pk" PRIMARY KEY("player_id","sim_id")
);
--> statement-breakpoint
CREATE TABLE "sim"."setting" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text,
	"is_secret" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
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
	"ts" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"session_id" uuid,
	"sim_uid" uuid NOT NULL,
	"decision_uid" uuid,
	"request_id" text,
	"tool_call_id" text,
	"name" text NOT NULL,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text NOT NULL,
	"ok" boolean,
	"result" jsonb,
	"error" text,
	"latency_ms" double precision DEFAULT 0 NOT NULL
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
ALTER TABLE "research"."decision" ADD CONSTRAINT "decision_action_menu_text_blob_digest_fk" FOREIGN KEY ("action_menu") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."game_event" ADD CONSTRAINT "game_event_actions_text_blob_digest_fk" FOREIGN KEY ("actions") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."llm_call" ADD CONSTRAINT "llm_call_messages_text_blob_digest_fk" FOREIGN KEY ("messages") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."llm_call" ADD CONSTRAINT "llm_call_response_text_text_blob_digest_fk" FOREIGN KEY ("response_text") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."llm_call" ADD CONSTRAINT "llm_call_reasoning_text_text_blob_digest_fk" FOREIGN KEY ("reasoning_text") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."observation" ADD CONSTRAINT "observation_sheet_text_blob_digest_fk" FOREIGN KEY ("sheet") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."observation" ADD CONSTRAINT "observation_context_text_blob_digest_fk" FOREIGN KEY ("context") REFERENCES "research"."text_blob"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research"."run" ADD CONSTRAINT "run_sim_uid_sim_sim_uid_fk" FOREIGN KEY ("sim_uid") REFERENCES "research"."sim"("sim_uid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "decision_sim_ts_idx" ON "research"."decision" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "decision_run_idx" ON "research"."decision" USING btree ("run_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "decision_outcome_idx" ON "research"."decision" USING btree ("outcome","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "decision_event_idx" ON "research"."decision" USING btree ("event_uid");--> statement-breakpoint
CREATE INDEX "decision_log_scope_idx" ON "sim"."decision_log" USING btree ("scope","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "game_event_sim_ts_idx" ON "research"."game_event" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "game_event_run_idx" ON "research"."game_event" USING btree ("run_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "game_event_type_idx" ON "research"."game_event" USING btree ("type","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "llm_call_sim_ts_idx" ON "research"."llm_call" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "llm_call_run_idx" ON "research"."llm_call" USING btree ("run_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "llm_call_model_idx" ON "research"."llm_call" USING btree ("model","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "llm_call_decision_idx" ON "research"."llm_call" USING btree ("decision_uid");--> statement-breakpoint
CREATE INDEX "llm_call_scope_ts_idx" ON "sim"."llm_call" USING btree ("scope","ts");--> statement-breakpoint
CREATE INDEX "observation_sim_ts_idx" ON "research"."observation" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "sim_player_sim_uq" ON "research"."sim" USING btree ("player_id","sim_id");--> statement-breakpoint
CREATE INDEX "run_sim_idx" ON "research"."run" USING btree ("sim_uid","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "run_open_per_sim_model" ON "research"."run" USING btree ("sim_uid",coalesce("model", ''),"config_digest") WHERE "research"."run"."status" = 'running';--> statement-breakpoint
CREATE INDEX "config_status_idx" ON "sim"."config" USING btree ("status");--> statement-breakpoint
CREATE INDEX "config_user_idx" ON "sim"."config" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "tool_call_sim_ts_idx" ON "research"."tool_call" USING btree ("sim_uid","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "tool_call_request_idx" ON "research"."tool_call" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "auth_account_user_idx" ON "auth"."account" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_session_token_idx" ON "auth"."session" USING btree ("token");--> statement-breakpoint
CREATE INDEX "auth_session_user_idx" ON "auth"."session" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_user_email_idx" ON "auth"."user" USING btree ("email");--> statement-breakpoint
CREATE INDEX "auth_verification_identifier_idx" ON "auth"."verification" USING btree ("identifier");
CREATE TABLE "sim"."memory" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sim"."memory_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"kind" text NOT NULL,
	"stage" text NOT NULL,
	"body" text NOT NULL,
	"sim_week" integer,
	"abs_ticks" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sim"."config" ADD COLUMN "memory_stage" integer;--> statement-breakpoint
ALTER TABLE "sim"."config" ADD COLUMN "aspiration_set" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "memory_sim_idx" ON "sim"."memory" USING btree ("player_id","sim_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_weekly_uq" ON "sim"."memory" USING btree ("player_id","sim_id","sim_week") WHERE "sim"."memory"."kind" = 'weekly';
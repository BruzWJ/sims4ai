CREATE TABLE "sim"."goal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"player_id" text NOT NULL,
	"sim_id" text NOT NULL,
	"aspiration" text NOT NULL,
	"label" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"achieved_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "sim"."config" ADD COLUMN "soul" text;--> statement-breakpoint
CREATE UNIQUE INDEX "goal_sim_aspiration_uq" ON "sim"."goal" USING btree ("player_id","sim_id","aspiration");--> statement-breakpoint
CREATE INDEX "goal_sim_idx" ON "sim"."goal" USING btree ("player_id","sim_id","added_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "sim"."config" DROP COLUMN "profile";--> statement-breakpoint
ALTER TABLE "sim"."config" DROP COLUMN "goals";
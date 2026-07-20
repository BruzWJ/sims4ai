ALTER TABLE "research"."decision" DROP CONSTRAINT "decision_action_menu_text_blob_digest_fk";
--> statement-breakpoint
ALTER TABLE "research"."llm_call" DROP CONSTRAINT "llm_call_messages_text_blob_digest_fk";
--> statement-breakpoint
ALTER TABLE "research"."decision" DROP COLUMN "action_menu";--> statement-breakpoint
ALTER TABLE "research"."llm_call" DROP COLUMN "prompt_layers";--> statement-breakpoint
ALTER TABLE "research"."llm_call" DROP COLUMN "messages";
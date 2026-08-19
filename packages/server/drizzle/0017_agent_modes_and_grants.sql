CREATE TYPE "public"."agent_mode" AS ENUM('auto', 'ask');--> statement-breakpoint
CREATE TABLE "agent_grant" (
	"chat_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"granted_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_grant_pk" PRIMARY KEY("chat_id","tool")
);
--> statement-breakpoint
ALTER TABLE "chat" ADD COLUMN "mode" "agent_mode";--> statement-breakpoint
ALTER TABLE "agent_grant" ADD CONSTRAINT "agent_grant_chat_id_chat_container_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chat"("container_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_grant" ADD CONSTRAINT "agent_grant_granted_by_user_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
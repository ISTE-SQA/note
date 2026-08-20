CREATE TYPE "public"."approval_state" AS ENUM('pending', 'approved', 'declined', 'expired');--> statement-breakpoint
CREATE TYPE "public"."chat_turn_state" AS ENUM('running', 'awaiting', 'done', 'error', 'aborted');--> statement-breakpoint
ALTER TYPE "public"."chat_node_status" ADD VALUE 'running' BEFORE 'done';--> statement-breakpoint
ALTER TYPE "public"."chat_node_status" ADD VALUE 'awaiting' BEFORE 'done';--> statement-breakpoint
CREATE TABLE "agent_approval" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"chat_id" uuid,
	"tool" text NOT NULL,
	"risk" text NOT NULL,
	"question" text NOT NULL,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" "approval_state" DEFAULT 'pending' NOT NULL,
	"sticky" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_turn" (
	"id" uuid PRIMARY KEY NOT NULL,
	"chat_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"state" "chat_turn_state" DEFAULT 'running' NOT NULL,
	"user_node_id" uuid NOT NULL,
	"parent_id" uuid,
	"model" text NOT NULL,
	"round" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"messages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"answer" text DEFAULT '' NOT NULL,
	"created" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pulls_spent" integer DEFAULT 0 NOT NULL,
	"awaiting_approval_id" uuid,
	"cancelled" boolean DEFAULT false NOT NULL,
	"finalizing" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_approval" ADD CONSTRAINT "agent_approval_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_approval" ADD CONSTRAINT "agent_approval_chat_id_chat_container_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chat"("container_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_turn" ADD CONSTRAINT "chat_turn_chat_id_chat_container_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chat"("container_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_turn" ADD CONSTRAINT "chat_turn_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_approval_user_idx" ON "agent_approval" USING btree ("user_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_turn_chat_idx" ON "chat_turn" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "chat_turn_user_idx" ON "chat_turn" USING btree ("user_id","started_at");
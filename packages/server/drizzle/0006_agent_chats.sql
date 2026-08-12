CREATE TYPE "public"."chat_node_status" AS ENUM('done', 'error', 'aborted');--> statement-breakpoint
CREATE TYPE "public"."chat_role" AS ENUM('user', 'agent');--> statement-breakpoint
CREATE TABLE "chat_message" (
	"id" uuid NOT NULL,
	"chat_id" uuid NOT NULL,
	"parent_id" uuid,
	"active_child_id" uuid,
	"role" "chat_role" NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "chat_node_status" DEFAULT 'done' NOT NULL,
	"model" text,
	"error" text,
	"context" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_message_pk" PRIMARY KEY("chat_id","id")
);
--> statement-breakpoint
CREATE TABLE "chat" (
	"container_id" uuid PRIMARY KEY NOT NULL,
	"active_child_id" uuid,
	"model" text,
	"fork_of_container_id" uuid,
	"fork_at_node_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_chat_id_chat_container_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chat"("container_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat" ADD CONSTRAINT "chat_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat" ADD CONSTRAINT "chat_fork_of_container_id_container_id_fk" FOREIGN KEY ("fork_of_container_id") REFERENCES "public"."container"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_message_parent_idx" ON "chat_message" USING btree ("chat_id","parent_id");
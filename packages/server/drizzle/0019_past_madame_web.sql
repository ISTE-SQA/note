CREATE TYPE "public"."workflow_run_state" AS ENUM('running', 'awaiting', 'done', 'error', 'cancelled');--> statement-breakpoint
CREATE TABLE "workflow_run_node" (
	"run_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"kind" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"operation" text,
	"risk" text,
	"summary" text DEFAULT '' NOT NULL,
	"outputs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "workflow_run_node_pk" PRIMARY KEY("run_id","node_id")
);
--> statement-breakpoint
CREATE TABLE "workflow_run" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workflow_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"state" "workflow_run_state" DEFAULT 'running' NOT NULL,
	"trigger" jsonb NOT NULL,
	"graph" jsonb NOT NULL,
	"outputs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"awaiting_approval_id" uuid,
	"created" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pulls_spent" integer DEFAULT 0 NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_trigger_delivery" (
	"trigger_id" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_trigger_delivery_pk" PRIMARY KEY("trigger_id","dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "workflow_trigger" (
	"workflow_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"trigger_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"due_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_trigger_pk" PRIMARY KEY("workflow_id","node_id")
);
--> statement-breakpoint
ALTER TABLE "workflow_run_node" ADD CONSTRAINT "workflow_run_node_run_id_workflow_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_workflow_id_container_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_trigger" ADD CONSTRAINT "workflow_trigger_workflow_id_container_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_trigger" ADD CONSTRAINT "workflow_trigger_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_run_workflow_idx" ON "workflow_run" USING btree ("workflow_id","started_at");--> statement-breakpoint
CREATE INDEX "workflow_run_user_idx" ON "workflow_run" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "workflow_trigger_delivery_created_idx" ON "workflow_trigger_delivery" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "workflow_trigger_id_idx" ON "workflow_trigger" USING btree ("trigger_id");--> statement-breakpoint
CREATE INDEX "workflow_trigger_due_idx" ON "workflow_trigger" USING btree ("due_at");
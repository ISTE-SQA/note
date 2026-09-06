-- Hand-written head. `pg_trgm` has to exist before the `gin_trgm_ops` index below can be created,
-- and drizzle-kit models neither an extension nor an operator class — it will not generate this line
-- and will not miss it, so it has to be re-added whenever this baseline is regenerated.
--
-- The extension is *trusted* from Postgres 13, which means the owner of the database can create it
-- without being a superuser. An older Postgres, or a role that does not own the database, has to run
-- this one statement as a superuser before migrating. It is not optional: the search that depends on
-- it (ADR 0067) is not optional either, and a search that is fuzzy on some deployments and not on
-- others is worse than one that never is.
create extension if not exists pg_trgm;
--> statement-breakpoint
CREATE TYPE "public"."approval_state" AS ENUM('pending', 'approved', 'declined', 'expired');--> statement-breakpoint
CREATE TYPE "public"."blob_extraction_status" AS ENUM('pending', 'ready', 'unsupported', 'failed');--> statement-breakpoint
CREATE TYPE "public"."blob_safety" AS ENUM('safe', 'unsafe');--> statement-breakpoint
CREATE TYPE "public"."blob_status" AS ENUM('pending', 'ready');--> statement-breakpoint
CREATE TYPE "public"."chat_turn_state" AS ENUM('running', 'awaiting', 'done', 'error', 'aborted');--> statement-breakpoint
CREATE TYPE "public"."crdt_doc_kind" AS ENUM('content', 'tree');--> statement-breakpoint
CREATE TYPE "public"."export_job_status" AS ENUM('queued', 'running', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "public"."identity_provider" AS ENUM('local', 'oidc');--> statement-breakpoint
CREATE TYPE "public"."permission_level" AS ENUM('view', 'comment', 'edit', 'admin');--> statement-breakpoint
CREATE TYPE "public"."release_platform" AS ENUM('win-x64', 'linux-x64', 'mac-x64', 'mac-arm64');--> statement-breakpoint
CREATE TYPE "public"."subject_type" AS ENUM('user', 'group');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('admin', 'member');--> statement-breakpoint
CREATE TYPE "public"."workflow_run_state" AS ENUM('running', 'awaiting', 'done', 'error', 'cancelled');--> statement-breakpoint
CREATE TABLE "acl_grant" (
	"id" uuid PRIMARY KEY NOT NULL,
	"container_id" uuid NOT NULL,
	"subject_type" "subject_type" NOT NULL,
	"subject_id" uuid NOT NULL,
	"level" "permission_level" NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_approval" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"chat_id" uuid,
	"tool" text NOT NULL,
	"risk" text NOT NULL,
	"question" text NOT NULL,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"grants_contents" boolean DEFAULT false NOT NULL,
	"state" "approval_state" DEFAULT 'pending' NOT NULL,
	"sticky" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_grant" (
	"chat_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"granted_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_grant_pk" PRIMARY KEY("chat_id","tool")
);
--> statement-breakpoint
CREATE TABLE "agent_owned_container" (
	"chat_id" uuid NOT NULL,
	"container_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_owned_container_pk" PRIMARY KEY("chat_id","container_id")
);
--> statement-breakpoint
CREATE TABLE "blob_reference" (
	"id" uuid PRIMARY KEY NOT NULL,
	"blob_id" uuid NOT NULL,
	"container_id" uuid NOT NULL,
	"role" text DEFAULT 'content' NOT NULL,
	"verified" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "api_token" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "blob" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"size" bigint NOT NULL,
	"content_type" text NOT NULL,
	"storage_key" text NOT NULL,
	"status" "blob_status" DEFAULT 'pending' NOT NULL,
	"safety" "blob_safety" DEFAULT 'safe' NOT NULL,
	"refcount" integer DEFAULT 0 NOT NULL,
	"extraction_status" "blob_extraction_status" DEFAULT 'pending' NOT NULL,
	"extracted_text" text,
	"uploaded_by" uuid,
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
CREATE TABLE "container_removal" (
	"rev" bigint PRIMARY KEY DEFAULT 0 NOT NULL,
	"container_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "container_reference" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source_container_id" uuid NOT NULL,
	"target_container_id" uuid NOT NULL,
	"mode" text DEFAULT 'embed' NOT NULL,
	"placement" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "container_secret" (
	"container_id" uuid NOT NULL,
	"name" text NOT NULL,
	"plugin_id" text NOT NULL,
	"nonce" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "container_secret_container_id_name_pk" PRIMARY KEY("container_id","name")
);
--> statement-breakpoint
CREATE TABLE "container" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"plugin_id" text NOT NULL,
	"parent_id" uuid,
	"root_id" uuid NOT NULL,
	"sort_key" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"icon" text,
	"color" text,
	"owner_id" uuid NOT NULL,
	"link_target_id" uuid,
	"config" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid,
	"rev" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crdt_snapshot" (
	"id" uuid PRIMARY KEY NOT NULL,
	"container_id" uuid NOT NULL,
	"doc_kind" "crdt_doc_kind" DEFAULT 'content' NOT NULL,
	"payload" "bytea" NOT NULL,
	"version" "bytea" NOT NULL,
	"through_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crdt_update" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"container_id" uuid NOT NULL,
	"doc_kind" "crdt_doc_kind" DEFAULT 'content' NOT NULL,
	"peer" text,
	"payload" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "desktop_release" (
	"id" uuid PRIMARY KEY NOT NULL,
	"version" text NOT NULL,
	"platform" "release_platform" NOT NULL,
	"file_name" text NOT NULL,
	"size" integer NOT NULL,
	"sha512" text NOT NULL,
	"content_type" text NOT NULL,
	"channel_file" text NOT NULL,
	"native_contract" integer NOT NULL,
	"notes" text,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_by" uuid
);
--> statement-breakpoint
CREATE TABLE "export_job" (
	"id" uuid PRIMARY KEY NOT NULL,
	"container_id" uuid NOT NULL,
	"requested_by" uuid,
	"mime_type" text NOT NULL,
	"status" "export_job_status" DEFAULT 'queued' NOT NULL,
	"blob_id" uuid,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "idempotency_record" (
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"route" text NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_record_user_id_key_pk" PRIMARY KEY("user_id","key")
);
--> statement-breakpoint
CREATE TABLE "identity" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" "identity_provider" NOT NULL,
	"subject" text NOT NULL,
	"metadata" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "instance_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"upstream_search" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "instance_settings_singleton" CHECK ("instance_settings"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "invite" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"role" "user_role" DEFAULT 'member' NOT NULL,
	"token_hash" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_at" timestamp with time zone,
	"redeemed_user_id" uuid
);
--> statement-breakpoint
CREATE TABLE "notification_mute" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"source" text NOT NULL,
	"kind" text DEFAULT '*' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"source" text NOT NULL,
	"kind" text NOT NULL,
	"container_id" uuid,
	"title" text NOT NULL,
	"body" text,
	"icon" text,
	"color" text,
	"actions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"dedupe_key" text,
	"count" integer DEFAULT 1 NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plugin_user_setting" (
	"user_id" uuid NOT NULL,
	"plugin_id" text NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_user_setting_user_id_plugin_id_pk" PRIMARY KEY("user_id","plugin_id")
);
--> statement-breakpoint
CREATE TABLE "plugin" (
	"id" text PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"version" text NOT NULL,
	"manifest" json NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"service_token_hash" text,
	"service_token_nonce" "bytea",
	"service_token_cipher" "bytea",
	"service_token_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_document" (
	"container_id" uuid PRIMARY KEY NOT NULL,
	"root_id" uuid NOT NULL,
	"type" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(body, '')), 'B')) STORED,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"family_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"user_agent" text,
	"ip" text,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"replaced_by" uuid
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"display_name" text NOT NULL,
	"role" "user_role" DEFAULT 'member' NOT NULL,
	"password_hash" text,
	"totp_secret" text,
	"totp_enabled" boolean DEFAULT false NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "view_group" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"icon" text,
	"color" text,
	"pinned" boolean DEFAULT false NOT NULL,
	"open" boolean DEFAULT true NOT NULL,
	"sort_key" text NOT NULL,
	"folder" text,
	"layout" jsonb NOT NULL,
	"last_active_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webauthn_challenge" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"purpose" text NOT NULL,
	"challenge" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webauthn_credential" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"credential_id" text NOT NULL,
	"public_key" "bytea" NOT NULL,
	"counter" bigint DEFAULT 0 NOT NULL,
	"transports" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"aaguid" text,
	"label" text NOT NULL,
	"device_type" text DEFAULT 'singleDevice' NOT NULL,
	"backed_up" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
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
ALTER TABLE "acl_grant" ADD CONSTRAINT "acl_grant_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acl_grant" ADD CONSTRAINT "acl_grant_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_approval" ADD CONSTRAINT "agent_approval_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_approval" ADD CONSTRAINT "agent_approval_chat_id_container_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_grant" ADD CONSTRAINT "agent_grant_chat_id_container_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_grant" ADD CONSTRAINT "agent_grant_granted_by_user_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_owned_container" ADD CONSTRAINT "agent_owned_container_chat_id_container_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_owned_container" ADD CONSTRAINT "agent_owned_container_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blob_reference" ADD CONSTRAINT "blob_reference_blob_id_blob_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."blob"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blob_reference" ADD CONSTRAINT "blob_reference_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blob" ADD CONSTRAINT "blob_uploaded_by_user_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_turn" ADD CONSTRAINT "chat_turn_chat_id_container_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_turn" ADD CONSTRAINT "chat_turn_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "container_reference" ADD CONSTRAINT "container_reference_source_container_id_container_id_fk" FOREIGN KEY ("source_container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "container_reference" ADD CONSTRAINT "container_reference_target_container_id_container_id_fk" FOREIGN KEY ("target_container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "container_secret" ADD CONSTRAINT "container_secret_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "container" ADD CONSTRAINT "container_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "container" ADD CONSTRAINT "container_link_target_id_container_id_fk" FOREIGN KEY ("link_target_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "container" ADD CONSTRAINT "container_deleted_by_user_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crdt_snapshot" ADD CONSTRAINT "crdt_snapshot_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crdt_update" ADD CONSTRAINT "crdt_update_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desktop_release" ADD CONSTRAINT "desktop_release_published_by_user_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_job" ADD CONSTRAINT "export_job_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_job" ADD CONSTRAINT "export_job_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_job" ADD CONSTRAINT "export_job_blob_id_blob_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."blob"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idempotency_record" ADD CONSTRAINT "idempotency_record_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity" ADD CONSTRAINT "identity_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instance_settings" ADD CONSTRAINT "instance_settings_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite" ADD CONSTRAINT "invite_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite" ADD CONSTRAINT "invite_redeemed_user_id_user_id_fk" FOREIGN KEY ("redeemed_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_mute" ADD CONSTRAINT "notification_mute_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_user_setting" ADD CONSTRAINT "plugin_user_setting_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_user_setting" ADD CONSTRAINT "plugin_user_setting_plugin_id_plugin_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugin"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_document" ADD CONSTRAINT "search_document_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "view_group" ADD CONSTRAINT "view_group_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webauthn_challenge" ADD CONSTRAINT "webauthn_challenge_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webauthn_credential" ADD CONSTRAINT "webauthn_credential_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run_node" ADD CONSTRAINT "workflow_run_node_run_id_workflow_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_workflow_id_container_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_trigger" ADD CONSTRAINT "workflow_trigger_workflow_id_container_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_trigger" ADD CONSTRAINT "workflow_trigger_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "acl_grant_unique" ON "acl_grant" USING btree ("container_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "acl_grant_subject_idx" ON "acl_grant" USING btree ("subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "agent_approval_user_idx" ON "agent_approval" USING btree ("user_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "blob_reference_unique" ON "blob_reference" USING btree ("blob_id","container_id","role");--> statement-breakpoint
CREATE INDEX "api_token_user_idx" ON "api_token" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "api_token_expires_idx" ON "api_token" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "blob_reference_container_idx" ON "blob_reference" USING btree ("container_id");--> statement-breakpoint
CREATE UNIQUE INDEX "blob_sha256_unique" ON "blob" USING btree ("sha256");--> statement-breakpoint
CREATE INDEX "blob_refcount_idx" ON "blob" USING btree ("refcount");--> statement-breakpoint
CREATE INDEX "blob_status_idx" ON "blob" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_turn_chat_idx" ON "chat_turn" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "chat_turn_user_idx" ON "chat_turn" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "container_removal_container_idx" ON "container_removal" USING btree ("container_id");--> statement-breakpoint
CREATE INDEX "container_reference_source_idx" ON "container_reference" USING btree ("source_container_id");--> statement-breakpoint
CREATE INDEX "container_reference_target_idx" ON "container_reference" USING btree ("target_container_id");--> statement-breakpoint
CREATE INDEX "container_parent_sort_idx" ON "container" USING btree ("parent_id","sort_key");--> statement-breakpoint
CREATE INDEX "container_root_idx" ON "container" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "container_owner_idx" ON "container" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "container_type_idx" ON "container" USING btree ("type");--> statement-breakpoint
CREATE INDEX "container_deleted_idx" ON "container" USING btree ("deleted_at") WHERE deleted_at is not null;--> statement-breakpoint
CREATE INDEX "container_trash_idx" ON "container" USING btree ("deleted_by","deleted_at") WHERE deleted_by is not null;--> statement-breakpoint
CREATE INDEX "container_rev_idx" ON "container" USING btree ("rev");--> statement-breakpoint
CREATE INDEX "container_link_target_idx" ON "container" USING btree ("link_target_id") WHERE link_target_id is not null;--> statement-breakpoint
CREATE INDEX "crdt_snapshot_doc_idx" ON "crdt_snapshot" USING btree ("container_id","doc_kind","created_at");--> statement-breakpoint
CREATE INDEX "crdt_update_doc_seq_idx" ON "crdt_update" USING btree ("container_id","doc_kind","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "desktop_release_version_platform_unique" ON "desktop_release" USING btree ("version","platform");--> statement-breakpoint
CREATE INDEX "desktop_release_platform_idx" ON "desktop_release" USING btree ("platform","published_at");--> statement-breakpoint
CREATE INDEX "export_job_container_idx" ON "export_job" USING btree ("container_id");--> statement-breakpoint
CREATE INDEX "export_job_status_idx" ON "export_job" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idempotency_created_idx" ON "idempotency_record" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "identity_provider_subject_unique" ON "identity" USING btree ("provider","subject");--> statement-breakpoint
CREATE INDEX "identity_user_idx" ON "identity" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invite_token_hash_unique" ON "invite" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "invite_email_idx" ON "invite" USING btree (lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "notification_mute_unique" ON "notification_mute" USING btree ("user_id","source","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_dedupe_unique" ON "notification" USING btree ("user_id","source","kind","dedupe_key") WHERE dedupe_key is not null;--> statement-breakpoint
CREATE INDEX "notification_user_created_idx" ON "notification" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "notification_user_unread_idx" ON "notification" USING btree ("user_id") WHERE read_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_url_unique" ON "plugin" USING btree ("url");--> statement-breakpoint
CREATE INDEX "plugin_service_token_idx" ON "plugin" USING btree ("service_token_hash");--> statement-breakpoint
CREATE INDEX "search_document_tsv_idx" ON "search_document" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "search_document_title_trgm_idx" ON "search_document" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "search_document_type_idx" ON "search_document" USING btree ("type");--> statement-breakpoint
CREATE INDEX "search_document_root_idx" ON "search_document" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "search_document_updated_idx" ON "search_document" USING btree ("updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "session_token_hash_unique" ON "session" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "session_user_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "session_family_idx" ON "session" USING btree ("family_id");--> statement-breakpoint
CREATE INDEX "session_expires_idx" ON "session" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "user_email_lower_unique" ON "user" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "view_group_user_sort_idx" ON "view_group" USING btree ("user_id","sort_key");--> statement-breakpoint
CREATE INDEX "webauthn_challenge_expires_idx" ON "webauthn_challenge" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "webauthn_credential_id_unique" ON "webauthn_credential" USING btree ("credential_id");--> statement-breakpoint
CREATE INDEX "webauthn_credential_user_idx" ON "webauthn_credential" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "workflow_run_workflow_idx" ON "workflow_run" USING btree ("workflow_id","started_at");--> statement-breakpoint
CREATE INDEX "workflow_run_user_idx" ON "workflow_run" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "workflow_trigger_delivery_created_idx" ON "workflow_trigger_delivery" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "workflow_trigger_id_idx" ON "workflow_trigger" USING btree ("trigger_id");--> statement-breakpoint
CREATE INDEX "workflow_trigger_due_idx" ON "workflow_trigger" USING btree ("due_at");--> statement-breakpoint
-- Hand-written tail, kept through every collapse of migrations into this baseline.
--
-- Fractional sort keys are compared as *strings*, and the two sides of this system do not compare
-- them the same way unless the column says so. `@note/container-model` generates keys from the
-- fractional-indexing alphabet, where prepending before "a0" produces "Zz". JavaScript compares by
-- code point, so "Zz" < "a0" — the premise of the scheme, and what `compareSiblings` implements on
-- the client. Postgres, with the database's `en_US.utf8` collation, sorts case-insensitively first
-- and puts "a0" before "Zz". So the server's ORDER BY, its keyset pagination and the client's own
-- sort disagreed for exactly the keys a "move to the front" produces.
--
-- It is at the column rather than at every query site, so a comparison against these columns is
-- byte-ordered wherever it is written, including in queries nobody has written yet. drizzle-kit does
-- not model a collation: it neither generates this nor ever reverts it, which is why it is appended
-- here by hand and must be re-appended if this baseline is ever regenerated.
ALTER TABLE "container" ALTER COLUMN "sort_key" TYPE text COLLATE "C";--> statement-breakpoint
ALTER TABLE "view_group" ALTER COLUMN "sort_key" TYPE text COLLATE "C";
--> statement-breakpoint
-- --- The instance's clock (ADR 0124) -------------------------------------------------------------
--
-- One sequence, drawn on by everything that changes what a copy of this instance would hold, so that
-- "what has happened since I last looked" is one number rather than one per table. `crdt_update.seq`
-- was already global and its own comment said why — "so that a reader can ask for everything after
-- this watermark with one index scan" — and nothing ever asked. This makes `container.rev` the same
-- kind of number from the same counter, so the two can be compared and stored as one watermark.
--
-- Drizzle-kit models neither a sequence's ownership nor a trigger, so like the `COLLATE "C"` above it
-- neither generates this nor reverts it, and it has to be re-appended if the baseline is regenerated.
CREATE SEQUENCE IF NOT EXISTS "note_change_seq";--> statement-breakpoint
-- `crdt_update.seq` keeps its `bigserial` primary key and simply draws from the shared counter. Its
-- own sequence is left behind rather than dropped: it is harmless, and dropping a serial's sequence
-- out from under the column it owns is the kind of tidiness that goes wrong on somebody else's
-- Postgres version.
ALTER TABLE "crdt_update" ALTER COLUMN "seq" SET DEFAULT nextval('note_change_seq');--> statement-breakpoint
ALTER TABLE "container" ALTER COLUMN "rev" SET DEFAULT nextval('note_change_seq');--> statement-breakpoint
-- The removals log draws from the same counter (ADR 0125), so a reader compares one number against
-- three tables: a container that changed, a document that changed, and a container that is gone.
ALTER TABLE "container_removal" ALTER COLUMN "rev" SET DEFAULT nextval('note_change_seq');--> statement-breakpoint
-- **A trigger rather than thirty call sites.** `rev` is only worth reading if it moves on every write
-- to this table, and more than thirty places update a container — the tree reconciler, the document
-- projection, each of the four mirrors, the sharing service, the trash. One of them forgetting would
-- not fail anything; it would make a copy quietly miss that container until something else touched
-- it, which is the worst shape a bug can have. A `before insert or update` trigger cannot be
-- forgotten by the next person to add a thirty-first.
-- **`updated_at` moves with it, in the same trigger.** They are two halves of one statement — this row
-- changed, here is where in the order, here is when — and a reader that removed its periodic full pass
-- (ADR 0125) needs them to agree: the feed will not advance a watermark past changes younger than a
-- settle margin, and it reads that margin off `updated_at`. A writer that bumped `rev` while leaving
-- `updated_at` at some older value would look settled the instant it was written, which is the one
-- shape that reopens the gap the margin exists to close. Setting both here means no writer can.
CREATE OR REPLACE FUNCTION "note_container_rev"() RETURNS trigger AS $$
BEGIN
    NEW.rev := nextval('note_change_seq');
    NEW.updated_at := now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "container_rev" ON "container";--> statement-breakpoint
CREATE TRIGGER "container_rev" BEFORE INSERT OR UPDATE ON "container"
    FOR EACH ROW EXECUTE FUNCTION "note_container_rev"();

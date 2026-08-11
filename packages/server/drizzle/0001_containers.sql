CREATE TYPE "public"."blob_safety" AS ENUM('safe', 'unsafe');--> statement-breakpoint
CREATE TYPE "public"."crdt_doc_kind" AS ENUM('content', 'tree');--> statement-breakpoint
CREATE TYPE "public"."permission_level" AS ENUM('view', 'comment', 'edit', 'admin');--> statement-breakpoint
CREATE TYPE "public"."subject_type" AS ENUM('user', 'group');--> statement-breakpoint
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
CREATE TABLE "blob" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"size" bigint NOT NULL,
	"content_type" text NOT NULL,
	"safety" "blob_safety" DEFAULT 'safe' NOT NULL,
	"refcount" integer DEFAULT 0 NOT NULL,
	"uploaded_by" uuid,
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
CREATE TABLE "container" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"plugin_id" text NOT NULL,
	"parent_id" uuid,
	"root_id" uuid NOT NULL,
	"sort_key" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"icon" text,
	"owner_id" uuid NOT NULL,
	"config" jsonb,
	"inherit_acl" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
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
ALTER TABLE "acl_grant" ADD CONSTRAINT "acl_grant_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acl_grant" ADD CONSTRAINT "acl_grant_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blob" ADD CONSTRAINT "blob_uploaded_by_user_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "container_reference" ADD CONSTRAINT "container_reference_source_container_id_container_id_fk" FOREIGN KEY ("source_container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "container_reference" ADD CONSTRAINT "container_reference_target_container_id_container_id_fk" FOREIGN KEY ("target_container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "container" ADD CONSTRAINT "container_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crdt_snapshot" ADD CONSTRAINT "crdt_snapshot_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crdt_update" ADD CONSTRAINT "crdt_update_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "acl_grant_unique" ON "acl_grant" USING btree ("container_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "acl_grant_subject_idx" ON "acl_grant" USING btree ("subject_type","subject_id");--> statement-breakpoint
CREATE UNIQUE INDEX "blob_sha256_unique" ON "blob" USING btree ("sha256");--> statement-breakpoint
CREATE INDEX "blob_refcount_idx" ON "blob" USING btree ("refcount");--> statement-breakpoint
CREATE INDEX "container_reference_source_idx" ON "container_reference" USING btree ("source_container_id");--> statement-breakpoint
CREATE INDEX "container_reference_target_idx" ON "container_reference" USING btree ("target_container_id");--> statement-breakpoint
CREATE INDEX "container_parent_sort_idx" ON "container" USING btree ("parent_id","sort_key");--> statement-breakpoint
CREATE INDEX "container_root_idx" ON "container" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "container_owner_idx" ON "container" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "container_type_idx" ON "container" USING btree ("type");--> statement-breakpoint
CREATE INDEX "container_deleted_idx" ON "container" USING btree ("deleted_at") WHERE deleted_at is not null;--> statement-breakpoint
CREATE INDEX "crdt_snapshot_doc_idx" ON "crdt_snapshot" USING btree ("container_id","doc_kind","created_at");--> statement-breakpoint
CREATE INDEX "crdt_update_doc_seq_idx" ON "crdt_update" USING btree ("container_id","doc_kind","seq");
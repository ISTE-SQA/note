CREATE TYPE "public"."blob_extraction_status" AS ENUM('pending', 'ready', 'unsupported', 'failed');--> statement-breakpoint
CREATE TYPE "public"."blob_status" AS ENUM('pending', 'ready');--> statement-breakpoint
CREATE TYPE "public"."export_job_status" AS ENUM('queued', 'running', 'done', 'failed');--> statement-breakpoint
CREATE TABLE "blob_reference" (
	"id" uuid PRIMARY KEY NOT NULL,
	"blob_id" uuid NOT NULL,
	"container_id" uuid NOT NULL,
	"role" text DEFAULT 'content' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "export_job" (
	"id" uuid PRIMARY KEY NOT NULL,
	"container_id" uuid NOT NULL,
	"requested_by" uuid,
	"format" text NOT NULL,
	"status" "export_job_status" DEFAULT 'queued' NOT NULL,
	"blob_id" uuid,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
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
ALTER TABLE "blob" ADD COLUMN "storage_key" text NOT NULL;--> statement-breakpoint
ALTER TABLE "blob" ADD COLUMN "status" "blob_status" DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "blob" ADD COLUMN "extraction_status" "blob_extraction_status" DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "blob" ADD COLUMN "extracted_text" text;--> statement-breakpoint
ALTER TABLE "blob" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "blob_reference" ADD CONSTRAINT "blob_reference_blob_id_blob_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."blob"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blob_reference" ADD CONSTRAINT "blob_reference_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_job" ADD CONSTRAINT "export_job_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_job" ADD CONSTRAINT "export_job_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_job" ADD CONSTRAINT "export_job_blob_id_blob_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."blob"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_document" ADD CONSTRAINT "search_document_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "blob_reference_unique" ON "blob_reference" USING btree ("blob_id","container_id","role");--> statement-breakpoint
CREATE INDEX "blob_reference_container_idx" ON "blob_reference" USING btree ("container_id");--> statement-breakpoint
CREATE INDEX "export_job_container_idx" ON "export_job" USING btree ("container_id");--> statement-breakpoint
CREATE INDEX "export_job_status_idx" ON "export_job" USING btree ("status");--> statement-breakpoint
CREATE INDEX "search_document_tsv_idx" ON "search_document" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "search_document_type_idx" ON "search_document" USING btree ("type");--> statement-breakpoint
CREATE INDEX "search_document_root_idx" ON "search_document" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "search_document_updated_idx" ON "search_document" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "blob_status_idx" ON "blob" USING btree ("status");
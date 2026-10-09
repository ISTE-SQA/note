-- A second name for a blob, chosen by a client before it could ask the server (ADR 0227).
--
-- The desktop and Android apps keep a file on the machine the moment it is chosen and queue its
-- upload, so the blob id is decided there and handed out at once. For bytes this instance already
-- holds under another id, that name becomes an alias of the row that holds them.
CREATE TABLE "blob_alias" (
	"id" uuid PRIMARY KEY NOT NULL,
	"blob_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "blob_alias" ADD CONSTRAINT "blob_alias_blob_id_blob_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."blob"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "blob_alias_blob_idx" ON "blob_alias" USING btree ("blob_id");

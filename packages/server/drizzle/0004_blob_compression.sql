-- Storing a blob smaller than it arrived (ADR 0181).
--
-- Four columns and two partial indexes on `blob`. Nothing here rewrites a row or reads an object:
-- every existing blob comes out `identity` with `compacted_at` null, which is exactly what the
-- compaction sweep looks for, so an instance compresses what it already holds on its own schedule
-- rather than inside this migration. On a full bucket that matters — the alternative is a migration
-- that reads and rewrites fifty gigabytes while the deployment waits for it.
--
-- `size` is untouched and goes on meaning the length of the *file*: the quota charges it, the
-- storage page shows it and a download declares it. `stored_size` is the other question, and only
-- `encoding` says what is actually in the bucket.
--
-- The first migration since 1.0.0, and therefore the first that is a new file rather than a fold
-- into `0000_init.sql` — see CLAUDE.md. A fold would be a migration every deployed instance already
-- believes it has run.
ALTER TABLE "blob" ADD COLUMN "encoding" text DEFAULT 'identity' NOT NULL;--> statement-breakpoint
ALTER TABLE "blob" ADD COLUMN "stored_size" bigint;--> statement-breakpoint
ALTER TABLE "blob" ADD COLUMN "compacted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "blob" ADD COLUMN "superseded_key" text;--> statement-breakpoint
-- Partial, so each index holds only what is still outstanding. On an instance where compaction has
-- caught up both are empty, which is what makes an hourly sweep over a million blobs free to run
-- rather than merely cheap.
CREATE INDEX "blob_compaction_idx" ON "blob" USING btree ("id") WHERE "blob"."compacted_at" is null;--> statement-breakpoint
CREATE INDEX "blob_superseded_idx" ON "blob" USING btree ("updated_at") WHERE "blob"."superseded_key" is not null;

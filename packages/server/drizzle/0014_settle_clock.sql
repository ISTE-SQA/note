-- **A row's time is when it was written, not when its transaction began** (ADR 0103).
--
-- The change feed holds its watermark below any row younger than a settle margin, so that a lower
-- number drawn by a transaction still in flight is not stepped over; it reads that age off
-- `container.updated_at`, `crdt_update.created_at`, `crdt_snapshot.created_at` and
-- `container_removal.created_at`. All four were `now()`, which is the time the *transaction* started.
-- A transaction that ran longer than the margin before drawing its number — a long import, a purge of
-- a large subtree — therefore wrote rows that were already "settled" the moment they committed, and a
-- reader that saw them stepped over every lower number another transaction was still holding.
-- `clock_timestamp()` is the time the row is written, which is the time its number was drawn, which is
-- what the margin was always meant to be measured from.
--
-- The generated half: the three columns that take their default.
ALTER TABLE "container_removal" ALTER COLUMN "created_at" SET DEFAULT clock_timestamp();--> statement-breakpoint
ALTER TABLE "crdt_snapshot" ALTER COLUMN "created_at" SET DEFAULT clock_timestamp();--> statement-breakpoint
ALTER TABLE "crdt_update" ALTER COLUMN "created_at" SET DEFAULT clock_timestamp();--> statement-breakpoint
-- The feed unions `crdt_snapshot where through_seq > $watermark` into its document scan on every
-- catch-up; without an index that is a sequential scan of every snapshot on the instance.
CREATE INDEX "crdt_snapshot_through_seq_idx" ON "crdt_snapshot" USING btree ("through_seq");--> statement-breakpoint
-- The hand-written half, which drizzle-kit does not model: the trigger that sets `container.rev` sets
-- `updated_at` with it, and for the same reason it now takes the row's time. Otherwise unchanged from
-- `0010_container_filter_text.sql` — a write that only refills `filter_text` still moves neither.
--
-- `updated_at` is also the "modified" date people see, and the row's time is the more truthful one
-- there too: an edit committed at the end of a minute-long transaction was made at the end of it.
-- The only visible difference is that rows written by one transaction no longer share one instant —
-- a new container's `updated_at` is now a few microseconds after its `created_at` (still `now()`), and
-- nothing reads the two as equal. The search index copies `updated_at` in SQL, at full precision,
-- so `sd.updated_at < c.updated_at` stays an exact comparison.
CREATE OR REPLACE FUNCTION "note_container_rev"() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.filter_text IS DISTINCT FROM NEW.filter_text
       AND (to_jsonb(OLD) - 'filter_text') = (to_jsonb(NEW) - 'filter_text') THEN
        RETURN NEW;
    END IF;
    NEW.rev := nextval('note_change_seq');
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

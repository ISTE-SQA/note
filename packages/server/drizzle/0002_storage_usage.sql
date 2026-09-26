CREATE TABLE "storage_recount" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"recounted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "storage_usage" (
	"user_id" uuid NOT NULL,
	"type" text NOT NULL,
	"trashed" boolean NOT NULL,
	"containers" bigint DEFAULT 0 NOT NULL,
	"document_bytes" bigint DEFAULT 0 NOT NULL,
	"file_bytes" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storage_usage_pk" PRIMARY KEY("user_id","type","trashed")
);
--> statement-breakpoint
CREATE TABLE "storage_usage_delta" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"type" text NOT NULL,
	"trashed" boolean NOT NULL,
	"containers" bigint DEFAULT 0 NOT NULL,
	"document_bytes" bigint DEFAULT 0 NOT NULL,
	"file_bytes" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "storage_recount" ADD CONSTRAINT "storage_recount_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storage_usage" ADD CONSTRAINT "storage_usage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "storage_usage_delta_user_idx" ON "storage_usage_delta" USING btree ("user_id");--> statement-breakpoint
-- --- Storage accounting (ADR 0163) -----------------------------------------------------------------
--
-- Hand-written, like the `rev` trigger in the baseline's tail: drizzle-kit models neither a function
-- nor a trigger, so it neither generates this nor notices it missing.
--
-- Every write that changes what an account stores appends a signed row to `storage_usage_delta`, and
-- `StorageService.fold` adds those into `storage_usage`. Appending rather than incrementing is the
-- point — see the comment on `storageUsageDeltas` in `schema.ts`.
--
-- **The triggers come before the backfill, in the same transaction** (the migrator runs every pending
-- migration in one). `CREATE TRIGGER` takes a lock that blocks writes to its table until commit, so
-- nothing can be written between the count and the first delta: the count sees every write before it
-- and a trigger sees every write after it.

-- What one container stores right now: its documents' bytes and its verified files' bytes.
CREATE OR REPLACE FUNCTION "note_storage_of"(cid uuid, OUT document_bytes bigint, OUT file_bytes bigint) AS $$
    SELECT
        (coalesce((SELECT sum(octet_length(payload)) FROM crdt_update WHERE container_id = cid), 0)
            + coalesce((SELECT sum(octet_length(payload)) FROM crdt_snapshot WHERE container_id = cid), 0))::bigint,
        coalesce((SELECT sum(b.size) FROM blob_reference r JOIN blob b ON b.id = r.blob_id
                  WHERE r.container_id = cid AND r.verified), 0)::bigint
$$ LANGUAGE sql STABLE;--> statement-breakpoint

-- One account counted from the base tables. The backfill below and `StorageService.recount` are the
-- two callers, and both mean exactly what the triggers maintain incrementally — which is what the
-- integration test compares them against.
CREATE OR REPLACE FUNCTION "note_storage_counted"(account uuid)
    RETURNS TABLE (type text, trashed boolean, containers bigint, document_bytes bigint, file_bytes bigint) AS $$
    SELECT c.type, c.deleted_at IS NOT NULL, count(*), coalesce(sum(s.document_bytes), 0)::bigint,
           coalesce(sum(s.file_bytes), 0)::bigint
    FROM container c CROSS JOIN LATERAL note_storage_of(c.id) s
    WHERE c.owner_id = account
    GROUP BY 1, 2
$$ LANGUAGE sql STABLE;--> statement-breakpoint

-- A container created: one more of its type, and nothing else — nothing can reference a row that did
-- not exist until this statement.
CREATE OR REPLACE FUNCTION "note_storage_container_inserted"() RETURNS trigger AS $$
BEGIN
    INSERT INTO storage_usage_delta (user_id, type, trashed, containers)
    SELECT owner_id, type, deleted_at IS NOT NULL, count(*) FROM inserted GROUP BY 1, 2, 3;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "container_storage_insert" ON "container";--> statement-breakpoint
CREATE TRIGGER "container_storage_insert" AFTER INSERT ON "container"
    REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION "note_storage_container_inserted"();--> statement-breakpoint

-- A container that changed bucket — another owner (ADR 0112: ownership follows the tree), or into or
-- out of the trash — takes everything it stores from the old bucket to the new one. Only then: the
-- `WHEN` is evaluated before the function is called, so a rename costs nothing here.
CREATE OR REPLACE FUNCTION "note_storage_container_moved"() RETURNS trigger AS $$
DECLARE
    held record;
BEGIN
    SELECT * INTO held FROM note_storage_of(NEW.id);
    INSERT INTO storage_usage_delta (user_id, type, trashed, containers, document_bytes, file_bytes) VALUES
        (OLD.owner_id, OLD.type, OLD.deleted_at IS NOT NULL, -1, -held.document_bytes, -held.file_bytes),
        (NEW.owner_id, NEW.type, NEW.deleted_at IS NOT NULL, 1, held.document_bytes, held.file_bytes);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "container_storage_update" ON "container";--> statement-breakpoint
CREATE TRIGGER "container_storage_update" AFTER UPDATE ON "container" FOR EACH ROW
    WHEN (OLD.owner_id IS DISTINCT FROM NEW.owner_id
          OR OLD.type IS DISTINCT FROM NEW.type
          OR (OLD.deleted_at IS NULL) IS DISTINCT FROM (NEW.deleted_at IS NULL))
    EXECUTE FUNCTION "note_storage_container_moved"();--> statement-breakpoint

-- A container deleted for good. **Before**, and per row, because of the cascade: `crdt_update`,
-- `crdt_snapshot` and `blob_reference` go with the container, and by the time any trigger on those
-- tables runs the container is no longer there to say whose they were. So the whole of what it held
-- is taken off here, while it can still be summed, and the cascaded rows then find no container and
-- book nothing.
CREATE OR REPLACE FUNCTION "note_storage_container_deleted"() RETURNS trigger AS $$
DECLARE
    held record;
BEGIN
    SELECT * INTO held FROM note_storage_of(OLD.id);
    INSERT INTO storage_usage_delta (user_id, type, trashed, containers, document_bytes, file_bytes)
    VALUES (OLD.owner_id, OLD.type, OLD.deleted_at IS NOT NULL, -1, -held.document_bytes, -held.file_bytes);
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "container_storage_delete" ON "container";--> statement-breakpoint
CREATE TRIGGER "container_storage_delete" BEFORE DELETE ON "container" FOR EACH ROW
    EXECUTE FUNCTION "note_storage_container_deleted"();--> statement-breakpoint

-- Document bytes, for `crdt_update` and `crdt_snapshot` alike: both have a `payload` and a
-- `container_id`, and a compaction is one insert and two deletes that very nearly cancel. Per
-- statement, so a compaction that drops two hundred updates appends one row per bucket, not two
-- hundred.
CREATE OR REPLACE FUNCTION "note_storage_documents_changed"() RETURNS trigger AS $$
BEGIN
    INSERT INTO storage_usage_delta (user_id, type, trashed, document_bytes)
    SELECT c.owner_id, c.type, c.deleted_at IS NOT NULL,
           (CASE WHEN TG_OP = 'DELETE' THEN -1 ELSE 1 END) * sum(octet_length(changed.payload))
    FROM changed JOIN container c ON c.id = changed.container_id
    GROUP BY 1, 2, 3;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "crdt_update_storage_insert" ON "crdt_update";--> statement-breakpoint
CREATE TRIGGER "crdt_update_storage_insert" AFTER INSERT ON "crdt_update"
    REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION "note_storage_documents_changed"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "crdt_update_storage_delete" ON "crdt_update";--> statement-breakpoint
CREATE TRIGGER "crdt_update_storage_delete" AFTER DELETE ON "crdt_update"
    REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION "note_storage_documents_changed"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "crdt_snapshot_storage_insert" ON "crdt_snapshot";--> statement-breakpoint
CREATE TRIGGER "crdt_snapshot_storage_insert" AFTER INSERT ON "crdt_snapshot"
    REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION "note_storage_documents_changed"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "crdt_snapshot_storage_delete" ON "crdt_snapshot";--> statement-breakpoint
CREATE TRIGGER "crdt_snapshot_storage_delete" AFTER DELETE ON "crdt_snapshot"
    REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION "note_storage_documents_changed"();--> statement-breakpoint

-- File bytes. Only a **verified** reference counts: an unverified one is an upload ticket, a claim
-- about bytes nobody has seen yet (see `blob_reference.verified`), and counting it would bill a file
-- that may never arrive.
CREATE OR REPLACE FUNCTION "note_storage_files_changed"() RETURNS trigger AS $$
BEGIN
    INSERT INTO storage_usage_delta (user_id, type, trashed, file_bytes)
    SELECT c.owner_id, c.type, c.deleted_at IS NOT NULL,
           (CASE WHEN TG_OP = 'DELETE' THEN -1 ELSE 1 END) * sum(b.size)
    FROM changed JOIN container c ON c.id = changed.container_id JOIN blob b ON b.id = changed.blob_id
    WHERE changed.verified
    GROUP BY 1, 2, 3;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "blob_reference_storage_insert" ON "blob_reference";--> statement-breakpoint
CREATE TRIGGER "blob_reference_storage_insert" AFTER INSERT ON "blob_reference"
    REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION "note_storage_files_changed"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "blob_reference_storage_delete" ON "blob_reference";--> statement-breakpoint
CREATE TRIGGER "blob_reference_storage_delete" AFTER DELETE ON "blob_reference"
    REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION "note_storage_files_changed"();--> statement-breakpoint

-- A reference promoted from a claim to a file — `receiveUpload`, and the upsert in `addReference` —
-- or, in principle, pointed somewhere else. Old side off, new side on.
CREATE OR REPLACE FUNCTION "note_storage_file_reference_updated"() RETURNS trigger AS $$
BEGIN
    INSERT INTO storage_usage_delta (user_id, type, trashed, file_bytes)
    SELECT c.owner_id, c.type, c.deleted_at IS NOT NULL, -b.size
    FROM container c, blob b WHERE OLD.verified AND c.id = OLD.container_id AND b.id = OLD.blob_id
    UNION ALL
    SELECT c.owner_id, c.type, c.deleted_at IS NOT NULL, b.size
    FROM container c, blob b WHERE NEW.verified AND c.id = NEW.container_id AND b.id = NEW.blob_id;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "blob_reference_storage_update" ON "blob_reference";--> statement-breakpoint
CREATE TRIGGER "blob_reference_storage_update" AFTER UPDATE ON "blob_reference" FOR EACH ROW
    WHEN (OLD.verified IS DISTINCT FROM NEW.verified
          OR OLD.container_id IS DISTINCT FROM NEW.container_id
          OR OLD.blob_id IS DISTINCT FROM NEW.blob_id)
    EXECUTE FUNCTION "note_storage_file_reference_updated"();--> statement-breakpoint

-- The backfill: every account as it stands, counted once.
INSERT INTO storage_usage (user_id, type, trashed, containers, document_bytes, file_bytes)
SELECT u.id, counted.type, counted.trashed, counted.containers, counted.document_bytes, counted.file_bytes
FROM "user" u CROSS JOIN LATERAL note_storage_counted(u.id) counted;--> statement-breakpoint
INSERT INTO storage_recount (user_id) SELECT id FROM "user";

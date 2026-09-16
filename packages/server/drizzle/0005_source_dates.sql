-- The dates of the thing itself, where it is from (ADR 0184).
--
-- Two nullable columns on `container` for what a mirror knows and the platform cannot: when a
-- message was sent, when a wiki page was last edited. Two on `search_document` for the resolved
-- answer — `coalesce(source, ours)` — because every date filter and the wordless ranking read them
-- and an expression index would have to be spelled identically in a second database (the desktop
-- copy's PGlite, ADR 0061).
--
-- The backfill at the end is the reason this migration is not four lines. Every mirrored container
-- already holds its source's date in `config`, put there by the plugin that wrote it and read by
-- that plugin's own views — the whole change is that the platform can now read it too. Doing it here
-- rather than waiting for the next sync pass matters because a mirror only rewrites what upstream
-- says has changed: a room nobody has posted in since 2019 is never touched again, and its messages
-- would have kept the dates of the afternoon they were imported for ever.
--
-- It reads and writes `container` and `search_document` and nothing else — no object storage, no
-- CRDT, no upstream. On the development instance that is 54,812 rows to consider and about 9,000 to
-- write.
ALTER TABLE "container" ADD COLUMN "source_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "container" ADD COLUMN "source_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "search_document" ADD COLUMN "shown_created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "search_document" ADD COLUMN "shown_updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "search_document_shown_updated_idx" ON "search_document" USING btree ("shown_updated_at");--> statement-breakpoint
CREATE INDEX "search_document_shown_created_idx" ON "search_document" USING btree ("shown_created_at");--> statement-breakpoint

-- An ISO instant out of a `config` key, or null for anything else in there.
--
-- Guarded rather than cast, because `config` is a plugin's own jsonb and a single row holding
-- `"date": "yesterday"` would abort the whole migration. The regexp is the cheap half of the test;
-- the cast inside the exception block is the other half, so a well-shaped string that is not a real
-- instant ("2019-02-30T00:00:00Z") is skipped instead of failing.
CREATE OR REPLACE FUNCTION note_source_instant(value text) RETURNS timestamptz AS $$
BEGIN
    IF value IS NULL OR value !~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}' THEN
        RETURN NULL;
    END IF;
    RETURN value::timestamptz;
EXCEPTION WHEN others THEN
    RETURN NULL;
END;
$$ LANGUAGE plpgsql IMMUTABLE;--> statement-breakpoint

-- RocketChat: a message's sent time, and the time of its edit where it has been edited (`service/mirror.ts`).
UPDATE "container" SET
    "source_created_at" = note_source_instant("config" ->> 'at'),
    "source_updated_at" = note_source_instant("config" ->> 'editedAt')
WHERE "type" = 'rocketchat-message' AND note_source_instant("config" ->> 'at') IS NOT NULL;--> statement-breakpoint

-- Mail: the date the message carries. A mail is not edited after it is sent, so it has no second
-- date and `source_updated_at` stays null — `shownUpdatedAt` falls through to the sent date.
UPDATE "container" SET "source_created_at" = note_source_instant("config" ->> 'date')
WHERE "type" = 'mail-message' AND note_source_instant("config" ->> 'date') IS NOT NULL;--> statement-breakpoint

-- MediaWiki: the timestamp of the revision that is mirrored. The *first* revision is what a page's
-- creation date would be and no pass has ever fetched it, so `source_created_at` is left for the
-- mirror to fill in the next time somebody opens the page (`service/mirror.ts`).
UPDATE "container" SET "source_updated_at" = note_source_instant("config" ->> 'editedAt')
WHERE "type" IN ('mediawiki-page', 'mediawiki-category')
  AND note_source_instant("config" ->> 'editedAt') IS NOT NULL;--> statement-breakpoint

-- An attachment belongs to the message it arrived in: same dates, one level down. Without this a
-- folder of mail sorted by date is in order and the files inside it are all dated today.
UPDATE "container" AS f SET
    "source_created_at" = p."source_created_at",
    "source_updated_at" = p."source_updated_at"
FROM "container" AS p
WHERE f."parent_id" = p."id"
  AND f."type" = 'file'
  AND p."type" IN ('mail-message', 'rocketchat-message')
  AND p."source_created_at" IS NOT NULL;--> statement-breakpoint

-- A conversation is dated by what is in it: a thread's first mail and its last, a room's oldest
-- mirrored message and its newest. Derived from the children rather than from the parent's own
-- `config`, because the summary a thread carries holds only its latest message (`src/lib/thread.ts`)
-- and a room's `lastAt` says nothing about when the conversation began.
UPDATE "container" AS parent SET
    "source_created_at" = dates."first",
    "source_updated_at" = dates."last"
FROM (
    SELECT "parent_id" AS id,
           min("source_created_at") AS "first",
           max(coalesce("source_updated_at", "source_created_at")) AS "last"
    FROM "container"
    WHERE "type" IN ('mail-message', 'rocketchat-message') AND "source_created_at" IS NOT NULL
    GROUP BY "parent_id"
) AS dates
WHERE parent."id" = dates."id" AND parent."type" IN ('mail-thread', 'rocketchat-channel');--> statement-breakpoint

-- A room the mirror has listed but nobody has opened holds no messages and still knows when somebody
-- last spoke in it, which is what its rail sorts by. Only where the rollup above found nothing.
UPDATE "container" SET "source_updated_at" = note_source_instant("config" ->> 'lastAt')
WHERE "type" = 'rocketchat-channel' AND "source_updated_at" IS NULL
  AND note_source_instant("config" ->> 'lastAt') IS NOT NULL;--> statement-breakpoint

DROP FUNCTION note_source_instant(text);--> statement-breakpoint

-- The index's copy of the answer, for every row that already has one. New rows get theirs from
-- `SearchService.index`; this is the same expression, once, for the rows nothing is about to touch.
UPDATE "search_document" AS sd SET
    "shown_created_at" = coalesce(c."source_created_at", c."created_at"),
    "shown_updated_at" = coalesce(c."source_updated_at", c."source_created_at", c."updated_at")
FROM "container" AS c
WHERE c."id" = sd."container_id";

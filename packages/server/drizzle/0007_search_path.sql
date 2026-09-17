-- The names of the folders above a container, searchable (`@note/search-sql`, `searchVectorSql`).
--
-- A note in a folder called Test is found by `test note`. The path is kept by the search service from
-- here on; this fills it once, top down, for every row the index already holds, before the vector that
-- reads it is generated, so the table is rewritten once rather than twice.
ALTER TABLE "search_document" ADD COLUMN "path" text DEFAULT '' NOT NULL;--> statement-breakpoint

WITH RECURSIVE "walk" AS (
    SELECT "id", ''::text AS "path", 0 AS "depth" FROM "container" WHERE "parent_id" IS NULL
    UNION ALL
    SELECT "child"."id",
           CASE WHEN "walk"."depth" = 0 THEN "parent"."title" ELSE "walk"."path" || ' / ' || "parent"."title" END,
           "walk"."depth" + 1
    FROM "container" AS "child"
    JOIN "walk" ON "child"."parent_id" = "walk"."id"
    JOIN "container" AS "parent" ON "parent"."id" = "walk"."id"
    WHERE "walk"."depth" < 64
)
UPDATE "search_document" AS "sd" SET "path" = "walk"."path"
FROM "walk" WHERE "sd"."container_id" = "walk"."id" AND "walk"."path" <> '';--> statement-breakpoint

ALTER TABLE "search_document" DROP COLUMN "tsv";--> statement-breakpoint
ALTER TABLE "search_document" ADD COLUMN "tsv" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(body, '')), 'B') || setweight(to_tsvector('simple', coalesce(path, '')), 'C')) STORED;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "search_document_tsv_idx" ON "search_document" USING gin ("tsv");

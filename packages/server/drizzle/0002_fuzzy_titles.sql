-- Hand-edited: drizzle-kit models neither an extension nor an operator class, so the `create
-- extension` below is written by hand and the index it makes possible is the generator's.
--
-- `pg_trgm` is a *trusted* extension in Postgres 13 and later, which means the owner of the database
-- can create it without being a superuser. A deployment whose Postgres predates that, or whose role
-- is not the owner, has to run this one statement as a superuser before migrating; there is no way to
-- make it optional without making the search that depends on it optional too.
create extension if not exists pg_trgm;
--> statement-breakpoint
CREATE INDEX "search_document_title_trgm_idx" ON "search_document" USING gin ("title" gin_trgm_ops);
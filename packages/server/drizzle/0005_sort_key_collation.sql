-- Fractional sort keys are compared as *strings*, and the two sides of this system were not
-- comparing them the same way.
--
-- `@note/container-model` generates keys from the fractional-indexing alphabet, where prepending
-- before "a0" produces "Zz". JavaScript compares by code point, so "Zz" < "a0" — which is the whole
-- premise of the scheme, and what `compareSiblings` implements on the client. Postgres, with the
-- database's `en_US.utf8` collation, sorts case-insensitively first and puts "a0" before "Zz". So the
-- server's ORDER BY, its keyset pagination and the client's own sort disagreed for exactly the keys a
-- "move to the front" produces.
--
-- Fixing it at the column rather than at every query site: a comparison against these columns is now
-- byte-ordered wherever it is written, including in queries nobody has written yet. The indexes are
-- rebuilt with the same collation, so they still answer the ordered scans.
ALTER TABLE "container" ALTER COLUMN "sort_key" TYPE text COLLATE "C";--> statement-breakpoint
ALTER TABLE "view_group" ALTER COLUMN "sort_key" TYPE text COLLATE "C";

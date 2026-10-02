-- Every hard delete of a container leaves a tombstone in `container_removal` (ADR 0103).
--
-- The tombstone is what tells a copy — the shell's tree, the desktop app's database — that a row is
-- gone: the changes feed reads `removed` from this table and nowhere else. It used to be written by
-- hand in `ContainerService.purgeSubtree`, the one delete the record was written for, and the others
-- did not write it. The document projection deletes a section whose heading was removed and a code
-- block whose fence was, and `link_target_id`'s cascade deletes every link to a deleted container. None
-- of those were ever announced, so a page whose empty headings were deleted kept them in every
-- sidebar that had seen them, for as long as that copy lived.
--
-- A trigger rather than a fourth call site, for the reason `rev` is one: the next delete cannot forget
-- it. Per statement, with the deleted rows as a transition table, so a purge of a thousand rows is one
-- insert. A cascade is a statement of its own and fires it too. It runs inside the deleting
-- transaction, so there is still no instant in which a row is gone and the record of it is not.
CREATE OR REPLACE FUNCTION "note_container_removed"() RETURNS trigger AS $$
BEGIN
    INSERT INTO container_removal (container_id) SELECT id FROM gone;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "container_removed" ON "container";--> statement-breakpoint
CREATE TRIGGER "container_removed" AFTER DELETE ON "container"
    REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION "note_container_removed"();

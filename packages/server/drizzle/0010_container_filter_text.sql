CREATE TABLE "container_filter_field" (
	"type" text PRIMARY KEY NOT NULL,
	"paths" text[] NOT NULL
);
--> statement-breakpoint
ALTER TABLE "container" ADD COLUMN "filter_text" text;--> statement-breakpoint
CREATE INDEX "container_filter_text_trgm_idx" ON "container" USING gin ("filter_text" gin_trgm_ops) WHERE filter_text is not null;--> statement-breakpoint
-- --- `filter_text` --------------------------------------------------------------------------------
--
-- Hand-written, like the `rev` trigger in the baseline's tail: drizzle-kit models neither a function
-- nor a trigger. `schema.ts` on `filterText` says what the column is for; this is how it stays true.
--
-- **Nothing is backfilled here.** `container_filter_field` starts empty, and the type registry fills
-- it from the manifests the first time it loads (`ContainerTypeRegistry.syncFilterFields`), which
-- recomputes the rows of every type it adds. A manifest changing its fields later goes the same way.

-- A row's filter text: its title, then each declared field — a string as it is, an array by its
-- strings — one per line, so that a match cannot span the subject and the sender. Null for a type
-- that declares no fields, which is what keeps it out of the partial index.
CREATE OR REPLACE FUNCTION "note_filter_text"(row_type text, row_title text, row_config jsonb) RETURNS text AS $$
    SELECT concat_ws(E'\n', VARIADIC array_prepend(row_title, array(
        SELECT CASE jsonb_typeof(v.value)
                   WHEN 'string' THEN v.value #>> '{}'
                   WHEN 'array' THEN (SELECT string_agg(e #>> '{}', ' ') FROM jsonb_array_elements(v.value) e
                                       WHERE jsonb_typeof(e) = 'string')
               END
          FROM unnest(f.paths) WITH ORDINALITY AS p(path, n)
          CROSS JOIN LATERAL (SELECT row_config #> string_to_array(p.path, '.') AS value) v
         ORDER BY p.n)))
      FROM container_filter_field f
     WHERE f.type = row_type
$$ LANGUAGE sql STABLE;--> statement-breakpoint

-- Computed on every write that could change it. A link has its target's, as it shows its target's
-- title. `filter_text` itself is in the column list so that setting it to anything — the registry's
-- refill sets it to null — recomputes it rather than storing what was written.
--
-- Named so that it runs before `container_rev`: BEFORE triggers fire in name order, and the rev
-- trigger has to see the final value to tell a refill from a change.
CREATE OR REPLACE FUNCTION "note_container_filter_text"() RETURNS trigger AS $$
BEGIN
    IF NEW.link_target_id IS NOT NULL THEN
        NEW.filter_text := (SELECT filter_text FROM container WHERE id = NEW.link_target_id);
    ELSE
        NEW.filter_text := note_filter_text(NEW.type, NEW.title, NEW.config);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "container_filter_text" ON "container";--> statement-breakpoint
CREATE TRIGGER "container_filter_text" BEFORE INSERT OR UPDATE OF title, config, type, link_target_id, filter_text
    ON "container" FOR EACH ROW EXECUTE FUNCTION "note_container_filter_text"();--> statement-breakpoint

-- A target whose filter text changed hands it to every link that points at it. Only the links whose
-- copy differs are written, so a rename that changes nothing a filter reads touches no link.
CREATE OR REPLACE FUNCTION "note_container_filter_text_links"() RETURNS trigger AS $$
BEGIN
    UPDATE container SET filter_text = NEW.filter_text
     WHERE link_target_id = NEW.id AND filter_text IS DISTINCT FROM NEW.filter_text;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "container_filter_text_links" ON "container";--> statement-breakpoint
CREATE TRIGGER "container_filter_text_links" AFTER UPDATE ON "container" FOR EACH ROW
    WHEN (OLD.filter_text IS DISTINCT FROM NEW.filter_text)
    EXECUTE FUNCTION "note_container_filter_text_links"();--> statement-breakpoint

-- **A refill is not a change** (ADR 0103). `rev` is what every copy syncs by, and `updated_at` is what
-- the search sweep and the shown dates read; a manifest that names one more field would otherwise
-- re-send every mail on the instance to every desktop app and re-index all of it. A write whose only
-- difference is `filter_text` keeps both. Anything else — a no-op `update` included — moves them as
-- before.
CREATE OR REPLACE FUNCTION "note_container_rev"() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.filter_text IS DISTINCT FROM NEW.filter_text
       AND (to_jsonb(OLD) - 'filter_text') = (to_jsonb(NEW) - 'filter_text') THEN
        RETURN NEW;
    END IF;
    NEW.rev := nextval('note_change_seq');
    NEW.updated_at := now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

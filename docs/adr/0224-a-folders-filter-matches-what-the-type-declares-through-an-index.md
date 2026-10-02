# 0224 — A folder's filter matches what the type declares, through one index the platform keeps

- **Status:** accepted
- **Date:** 2026-10-02
- **Related:** [0163](0163-storage-is-counted-by-triggers.md), [0184](0184-a-mirrored-thing-keeps-its-own-dates.md)

## Context

The filter box over a listing (`GET /api/containers/:id/children?query=`) matched the title a row
shows and nothing else. For mail that is the subject, so looking for Bob's mail in a folder found the
mails with Bob in the subject and none of the ones Bob sent.

It was also a scan. A "contains" match (`ilike '%bob%'`) cannot use a b-tree, so every filtered page
read every row of the folder, and links paid a second lookup for their target's title. A mailbox
folder is tens of thousands of rows: measured on 400,000 rows with a folder of 50,000, the title-only
scan took 89 ms, and the first version of matching declared fields per row in JSON would have been
around 350 ms.

Plugins are added at runtime and never touch the database, so the speed has to come from something the
platform owns that does not change when a plugin is installed.

## Options

- **Match the declared fields in the query, per row.** Correct and needs no schema. Linear in the
  folder, with a JSON walk per row; it was the first version and is what the measurement above ruled
  out.
- **One filter column for every container.** Every folder's filter is fast, but the index then covers
  every row on the instance — every chat message, every page — to speed up folders that are a few
  hundred rows and already fast.
- **An index per plugin type.** DDL at install time, from manifest input. Rejected: a plugin is data
  the platform reads, not a schema migration.

## Decision

1. A container type names, in its manifest, the config fields a folder's filter matches besides the
   title: `filterFields`, dotted paths into `config` (`from`, `summary.latest.from`). A string or an
   array of strings at the path is matched. Mail names the sender and the recipients of messages,
   thread summaries and drafts.
2. `container.filter_text` holds, for a row whose type declares fields, the title and those fields one
   per line, so a match cannot run from the subject into the sender. A link holds its target's, as it
   shows its target's title. Every other row holds null.
3. One **partial** trigram index (`gin_trgm_ops`, `where filter_text is not null`), created once by a
   migration. It grows only with the types that declare fields and the links to them; installing a
   plugin changes what is written into the column, never the schema.
4. The column is **set by triggers**, never by application code, for the reason `rev` is
   (ADR 0103): a mail is written by the mirror, the projection and the tree service, and the one that
   forgot would be a filter that silently misses mail. A link copies its target's text on insert, and
   a target hands a changed text to its links.
5. The triggers read the declared fields from `container_filter_field`, a copy of the type registry's
   answer that the registry writes when it loads (`ContainerTypeRegistry.syncFilterFields`). When a
   type's fields change, its rows are recomputed in batches of a thousand.
6. **A refill is not a change.** The `rev` trigger leaves `rev` and `updated_at` alone on a write whose
   only difference is `filter_text`, so a manifest that names one more field does not re-send every
   mail to every desktop app or re-index it for search. The refill writes only rows whose text
   actually differs, because a write that changes nothing still moves `rev`, as before.
7. The listing asks in two halves of a `union`, each limited to a page and ordered by the listing's own
   order: the rows the index answers, and the title match over the rows with no filter text. One
   predicate with an `or` lets the planner use no index and scan the folder (101 ms); a `union`
   without the inner limits fetches every match of a common word twice (96 ms against 47).
8. The desktop copy keeps the same column, index and triggers in its PGlite, with
   `container_filter_field` filled from the held `/api/container-types`, and answers the same query.
   Its link can arrive before its target, so there a target hands its text to its links on insert too.

## Consequences

- A folder of 50,000 mails filters in about 17 ms for a rare word and 47 ms for one that matches a
  fifth of the folder, against 89 ms for the title scan and more as the folder grows.
- A type of a plugin installed later gets the fast filter by declaring `filterFields`; nothing else.
- A search shorter than three characters has no trigram to look up and reads the indexed rows of the
  folder, as before.
- The half for rows without filter text still checks every row of a folder of mail for a null column,
  about 10 ms at 50,000 rows. A b-tree on `parent_id where filter_text is null` would remove it, at
  the cost of an index over every other row; not done.
- `filter_text` is not in the DTO. It is a copy of what the row already says, kept for the index.
- Not built: matching the preview or the body. That is search (Ctrl+K), which reads the mail itself.

## History

- 2026-10-02 — accepted.

# 0163 — Storage is counted by triggers, and Settings → Storage supersedes Offline

- **Status:** accepted
- **Date:** 2026-09-15
- **Follows:** [ADR 0124](0124-one-clock-and-what-it-cannot-tell-you.md) — a trigger rather than thirty
  call sites; [ADR 0041](0041-the-local-copy.md) — the offline copy, whose settings this absorbs

## Context

The user asked for the Offline settings section to become a general **Storage** section that says how
much an account takes up, both on the server and on this machine: a breakdown by container type, and
how much of it is files (blobs). They expected this to need permanently stored per-user figures to be
cheap enough, and asked for a real migration: the platform is deployed, so every schema change from
now on is a new migration file (CLAUDE.md, "until 1.0.0 is deployed").

Answering from the base tables is a sum over every CRDT update and snapshot an account has ever kept.
That is O(size of the account) on every read. On the development instance, recounting its largest
account (18k containers) takes 0.58 s.

## Decision

1. **Per-account counts in `storage_usage`,** keyed by owner, container type and whether the rows are
   in the trash. Each row holds a container count, document bytes (`crdt_update` plus
   `crdt_snapshot`, content and tree) and file bytes (verified `blob_reference` rows × `blob.size`).
   Migration `0002_storage_usage.sql`.

2. **Triggers maintain it, not application code.** Four tables change what an account stores —
   `container`, `crdt_update`, `crdt_snapshot` and `blob_reference` — and far more code paths write
   them than would remember to update a counter. This follows the precedent of the `rev` trigger in
   ADR 0124.
   - `crdt_*` and `blob_reference` inserts and deletes: statement-level triggers over transition
     tables. A compaction books one row per bucket, not one per deleted update.
   - A container that changes owner (ownership follows the tree, ADR 0116), type or trash state:
     a row trigger with a `WHEN` clause moves everything it holds. A rename never calls the function.
   - A hard delete is a `BEFORE DELETE` row trigger. The cascade removes the container's CRDT rows
     and references, and by the time a trigger on those tables runs there is no container left to
     say whose they were. So the whole amount is subtracted before the delete, and the cascaded rows
     book nothing.

3. **The triggers append to `storage_usage_delta`; they never update a count.** An increment is a row
   lock on the account's row: every keystroke would queue behind any transaction that is trashing a
   folder of the same account. Two transactions moving containers between two owners in opposite
   directions could deadlock. `StorageService.fold` adds the deltas into the counts every minute (a
   keyed job, serialised by an advisory lock). **A read sums the counts and the pending deltas**, so
   it is exact whether or not a fold has run.

4. **A daily recount per account, in rotation, heals the one race triggers cannot see.** Under
   `read committed`, a document write and a move of the same container can commit side by side
   without either seeing the other. The write's bytes are then booked to the old owner. Locking the
   container row from the write path would close this, at the cost of making every edit wait on
   every rename. Instead, `recount` rebuilds one account from `note_storage_counted()` in a
   `repeatable read` transaction, deleting exactly the deltas its snapshot covers, and
   `storage_recount` tracks when each account was last counted. Five accounts per tick. The same
   repair covers writes made with triggers disabled (a restore, a `truncate`).

5. **The migration creates the triggers before it backfills,** in the migrator's single transaction.
   `CREATE TRIGGER` blocks writes to its table until commit, so no write can fall between the count
   and the first delta.

6. **`GET /api/storage`** answers the signed-in account's own figures: types, the trash, and the
   files **once each**. By-type file bytes count a file once per container that references it, which
   is the right attribution per type but over-states the bucket. The deduplicated figure comes from
   the base tables (5.6 ms for the largest development account). The desktop app marks the route
   `server` in its offline map: a stored answer would be an old measurement shown as a current one.

7. **The local half is an optional field on `note:offline`.** `LocalStore.held()` attributes each
   stored row to its container: by path for API answers and `crdt:` documents, by the `containerId`
   query parameter for files. The main process maps the ids to types through the local index and
   caches the result for 30 s, because the panel polls every two seconds. The field is absent in any
   app older than it, and the section then says the app cannot break its copy down rather than
   drawing zeroes.

8. **Settings → Storage replaces Settings → Offline** and is shown in a browser too: the server half
   is a fact about the account. It has three parts: on the server, on this machine (desktop only),
   and the existing offline-copy controls. The chart is a stacked bar plus a table. Each type's
   colour comes from the server's ranking and is reused by the local chart, so a type is the same
   colour in both. The eight-colour categorical palette was validated for colour-blind separation
   against the dialog's light and dark surfaces. The ninth type and beyond fold into a neutral
   "everything else".

## Consequences

- Only owned containers count on the server. What is shared with you is counted on its owner's
  account. The local chart includes shared containers, because the copy holds everything readable;
  the section says so under the server chart.
- Every write to the four tables now also inserts a delta row. On the write-path suites (crdt, blobs,
  trash, containers, sharing, changes), 163 tests pass with the triggers in place.
- The backfill of the development data took under four seconds. Afterwards its totals equalled the
  raw sums exactly: 33,924,010 document bytes and 8,220,115 file bytes.
- Migration numbering is a merge hazard. A parallel branch that also adds `0002_*` with a later
  journal `when` would make the migrator silently skip whichever file sorts earlier. Renumber on
  merge and check `max(when)`.

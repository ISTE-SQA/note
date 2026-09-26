# 0163 — Storage is counted by triggers into a delta log, and Settings → Storage shows both halves

- **Status:** accepted
- **Date:** 2026-09-15
- **Related:** [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), [0130](0130-one-point-zero-is-the-floor.md), [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)

## Context

The Offline settings section was to become a general **Storage** section saying how much an account takes up,
on the server and on this machine: by container type, and how much of it is files. Answering from the base
tables is a sum over every CRDT update and snapshot an account has kept — O(size of the account) on every read;
0.58 s for the development instance's largest account (18k containers).

## Decision

1. **Per-account counts in `storage_usage`**, keyed by owner, container type and whether in the trash: container
   count, document bytes (`crdt_update` plus `crdt_snapshot`, content and tree) and file bytes (verified
   `blob_reference` rows × `blob.size`, the file's length — not its compressed `stored_size`, [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)).
   Migration `0002_storage_usage.sql`.
2. **Triggers maintain it, not application code.** Far more code paths write `container`, `crdt_update`,
   `crdt_snapshot` and `blob_reference` than would remember a counter (the precedent is the `rev` trigger,
   [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)).
   - `crdt_*` and `blob_reference` inserts and deletes: statement-level triggers over transition tables, so a
     compaction books one row per bucket.
   - A container changing owner, type or trash state: a row trigger with a `WHEN` clause moves everything it
     holds; a rename never calls the function.
   - A hard delete: a **`BEFORE DELETE`** row trigger subtracts the whole amount, because by the time the
     cascaded rows' triggers run there is no container left to say whose they were; the cascade books nothing.
3. **Triggers append to `storage_usage_delta`; they never update a count.** An increment is a row lock on the
   account's row — every keystroke would queue behind a folder being trashed, and opposite moves between two
   owners could deadlock. `StorageService` folds deltas into counts every minute (keyed job, advisory lock,
   bounded batches). **A read sums counts and pending deltas**, so it is exact whether or not a fold has run.
4. **A daily recount per account, five per tick, heals the race triggers cannot see.** Under `read committed`,
   a document write and a move of the same container can commit side by side and book the bytes to the old
   owner. Locking the container row would make every edit wait on every rename. `recount` rebuilds one account
   from `note_storage_counted()` in a `repeatable read` transaction, deleting exactly the deltas its snapshot
   covers; `storage_recount` records when. The same repair covers writes made with triggers disabled (a
   restore, a `truncate`).
5. **The migration creates the triggers before it backfills**, in one transaction: `CREATE TRIGGER` blocks
   writes to its table until commit, so no write falls between the count and the first delta.
6. **`GET /api/storage`** answers the signed-in account's figures: by type, the trash, and files **once each**
   (by-type file bytes count a file per referencing container, which over-states the bucket; the deduplicated
   figure is read from the base tables). The desktop marks the route `needsServer` in its offline map: a stored
   answer would be an old measurement shown as current.
7. **The local half is a field on `note:offline`.** `LocalStore.held()` attributes each stored row to its
   container (by path, by `crdt:` document, by `containerId` for files); the main process maps ids to types
   through the local index and caches for 30 s, because the panel polls every two seconds.
8. **Settings → Storage** (`StorageSection.vue`) replaces Offline and is shown in a browser too: on the
   server, on this machine (desktop only), and the offline-copy controls (`OfflineSection.vue`, now a part of
   it). A stacked bar plus a table; each type's colour comes from the server's ranking and is reused locally.
   Eight validated categorical colours for light and dark; the ninth type onward folds into "everything else".

## Consequences

- **Only owned containers count on the server**; what is shared with you counts on its owner's account
  (ownership follows the tree, [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)). The local chart includes shared containers, because the copy
  holds everything readable; the section says so.
- Every write to the four tables also inserts a delta row.
- **Migration numbering is a merge hazard.** A parallel branch adding the same number with a later journal
  `when` makes the migrator silently skip whichever sorts earlier. Renumber on merge and check `max(when)`
  ([0130](0130-one-point-zero-is-the-floor.md)).

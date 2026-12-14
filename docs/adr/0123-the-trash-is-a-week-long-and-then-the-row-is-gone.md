# 0123 — The trash is a week long, and then the row is gone

- **Status:** accepted
- **Date:** 2026-09-05
- **Revised:** 2026-09-06
- **Related:** [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), [0122](0122-a-restore-is-a-merge-not-a-rollback.md), [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0130](0130-one-point-zero-is-the-floor.md)

## Context

Asked for before the first production deployment: a trash people can restore from, an immediate delete
for things that make no sense to restore, **no soft delete beyond that**, a week's retention set in
Settings, and a confirmation on the deletes that warrant one.

There was one soft delete in the schema — `container.deleted_at` — and nothing ever cleared it; the
development instance held 21,053 containers behind that column. Everything else (sessions, invites,
passkeys, tokens, view groups, installations, triggers, blob references) is a hard `DELETE`. There was
no trash to look at, since `includeDeleted` is a flag on a per-parent listing, and nothing recorded who
deleted something or which row a person actually asked to remove.

Two classifications the type descriptors already declared turned out to be the two this needed:
`derived` ("something other than the user decides this container exists": projected document types and
every mirrored mail, wiki and chat type) and `secrets` (which config properties are credentials,
[0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)).

## Decision

### 1. Three classes of delete

| class                | how it is known                   | what a person's delete does         |
| -------------------- | --------------------------------- | ----------------------------------- |
| somebody else's fact | `derived: true`                   | **refused**                         |
| a second name        | `deletion: "immediate"` (`link`)  | **deleted outright**                |
| everything else      | the default (`deletion: "trash"`) | **trash**, for the retention window |

**`derived` is enforced against people, not against the type.** A user is refused — through
`DELETE /api/containers/:id` and the agent's `delete_container` alike; the plugin that owns the type is
not, because a mirror deleting what the remote dropped is its job. `Actor` says which is asking. A
trashed mirrored row is invisible to its mirror (`iterateChildren` and `/by-type` filter the trash), so
the next poll would create a second one, and restoring the first would give two folders with one IMAP
path.

**Both rules are asked of the subject of the call, never of what goes with it.** A mirrored message
goes to the trash without complaint when the account above it does.

### 2. A secret is never in the trash

Deleting a container destroys its `container_secret` rows immediately, for every type. A restored mail
account comes back needing to be signed into again, and the confirmation says so beforehand.

### 3. `deleted_by` marks the subject

One column, two jobs: who deleted it, and — because collateral rows get `deleted_at` and no
`deleted_by` — which row was the subject. Trashing a folder of five hundred things is one entry. **It is
the listing's key, not the sweep's** (§7).

`AclService.resolve` keeps a trashed container readable by whoever could read it, so an owner can
restore what a collaborator trashed. That is the **permission**; `deleted_by = me` is the **listing**.
A delete a plugin service makes has no subject (`subject: false`), is in nobody's listing, and is swept
on the same clock. [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md) uses this for parts a page lets go of: they go to the trash, not a
purge, and an embed reappearing restores one **only while `deleted_by` is null** — a row a person trashed
stays their delete.

### 4. A restore climbs to make a home, and descends only as far as this delete reached

- **Down.** `remove` marks a subtree `and deleted_at is null`, so a child already trashed keeps its
  earlier stamp. Restore clears only rows stamped by _this_ delete: trash a page on Monday and its
  folder on Wednesday, and restoring the folder on Thursday does not bring back Monday's page.
- **Up.** A restore attaches to the nearest **live** ancestor. Reviving the ancestors instead would clear
  a trash entry and leave its other children marked with no entry to account for them.

### 5. Three routes, and the permanent one is not a flag

`GET /api/containers/trash`, `POST /api/containers/:id/purge`, `POST /api/containers/trash/empty` — all
`server` in the desktop's offline map.

**`POST …/purge`, not `DELETE …/:id?permanent=true`**, because the offline map answers per route name:
`containerDelete` is `outbox` — written locally and sent later, safe because the trash makes it
undoable. A flag would inherit that, and a permanent delete replayed off a queue cannot be taken back;
the idempotency ledger that stops a double apply lives in the database a restore rewinds
([0122](0122-a-restore-is-a-merge-not-a-rollback.md)). The **listing** is `server` because a held copy would offer to restore what has
already been purged.

**The agent gets none of the three.**

### 6. Confirm when the delete cannot be undone from here

A type with `secrets`, a type that deletes immediately, and a row with something inside it
("Delete "Archive"" and "Delete "Archive" and the 214 containers under it" are different questions).
Everything else deletes on one click: asking twice for the keyboard while the mouse deletes on one click
would only teach that the two are different actions.

**The confirmation is advice.** The server refuses a derived subject and destroys the secret whatever a
client asked; a dialog is not a permission.

### 7. The sweep collects the top of every trashed region

Hourly, fifty at a time (`TrashService`, `packages/server/src/containers/trash.ts`), off an `unref`'d
interval enqueuing a **keyed** job — the shape `BlobService.collectOrphans` set — so several instances
produce one sweep and no test run is held open. `TRASH_RETENTION_DAYS`, default 7, minimum 1, no
"never".

**Not keyed on `deleted_by is not null`.** Every row trashed before the column existed has no subject,
and so does every plugin service's delete: keyed on the listing's column, the sweep would reach none of
them, and a soft delete with no end is what this exists to prevent. A **region top** — trashed, with a
parent that is null, alive or gone — is the subject for a person's delete and is defined for the other
cases, and it is stable under nesting.

### 8. The order a purge is forced into

1. **Detach from the tree document first.** `TreeService.reconcile` deliberately skips a placement naming
   a container it has no row for (a disconnected peer's create looks like that), so nothing cleans up
   after a purge. A failed delete after a detach leaves a row still trashed and purgeable; a failed
   detach after a delete leaves a node in every peer's copy for good.
2. **Then, in one transaction: dereference the blobs, then delete the rows.**
   `blob_reference.container_id` cascades while `blob.refcount` is maintained in application code, so a
   cascade leaves the count where it was — bytes stored for ever with nothing naming their keys.
3. **Walk the subtree by hand**: `parent_id` has no foreign key, because the tree document is the
   authority, so nothing cascades along the tree.

`link_target_id` _does_ cascade, so purging a target deletes live links to it, possibly in another
account's tree. Those are collected up front, detached from **their** documents and announced to their
own owners.

### 9. A purge rescues what is still alive under it

A live descendant under a region being purged — reachable by id and by search though never in the
sidebar — is lifted to the nearest surviving ancestor, as `DocumentProjection` rescues a dead section's
children. **Past fifty (`rescueLimit`) the purge refuses** by name, and the entry stays in the trash to
be offered next sweep: lifting tens of thousands into somebody's root would leave a sidebar nobody can
use. `move` refuses a trashed destination, which closed the last way to create that state (`create`
always refused one; the reconciler reverts a peer's placement under one).

## Consequences

- **`container.deleted_at` now ends.** It is the only soft delete in the schema; after the window the
  row goes with its CRDT history, grants, search row, secrets and blob references.
- **A restore is still not a rollback** ([0122](0122-a-restore-is-a-merge-not-a-rollback.md)); nothing here changes what peers do on
  reconnect.
- **Copies learn both kinds of delete.** A trash or a restore is an ordinary row update, pushed live like
  any change; a purge is tombstoned in `container_removal`, kept for ever, and a copy forgets the row
  ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md) §4).
- **The trash is per person and the restore is not.** Anyone who could read it may restore by id; only
  the deleter sees it listed.
- **`npm run -w @note/server purge-trash`** counts what is past retention and changes nothing;
  `--yes` purges it. It is for a run somebody wants to watch — the dereference, the subtree walk, the
  detach and the link cascade are better checked on a count a person agreed to. The first run on the
  development instance purged 32,504 containers from 3,971 regions, about 17,100 of them live
  descendants, which is why §9 exists.

## History

- 2026-09-05 — The trash: three delete classes, secrets destroyed at once, `deleted_by`, a restore that
  climbs and descends only as far as its delete, a region-top sweep, a purge that rescues (was ADR 0123).
- 2026-09-06 — `purge-trash --all`, which ignored the
  retention window for a trash older than the idea of one, removed for 1.0.0 ([0130](0130-one-point-zero-is-the-floor.md)).
- 2026-12-14 — A restore a tree settle carries out (a peer's, or one landing inside a REST restore) takes back only the rows carrying the subject's own stamp, like a REST restore; it took the whole subtree and resurrected a child trashed earlier. A server write holds its container against a settle until its columns are written (`TreeService.hold`), and a section or code block typed away is destroyed through `demolition.ts` like any other container.

# Proposal — the trash is a week long, and then the row is gone

- **Status:** implemented 2026-09-05 — [ADR 0123](../adr/0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md). Two things
  this proposal got wrong were found by running it; the ADR has both (§7 and §9 there).
- **Date:** 2026-09-05
- **Touches:** ADR 0112 (a peer's placement is checked before it is believed), ADR 0116 (a share is the
  owner's to give), ADR 0122 (a restore is a merge, not a rollback)

## Decisions taken

1. **The retention is configurable, defaulting to seven days.** `TRASH_RETENTION_DAYS`.
2. **Deleting a configured account destroys its credential immediately.** A restored `mail-account`,
   `mediawiki-site` or `rocketchat-server` comes back needing to be authenticated again.
3. **The development instance's ~18,500 trashed rows are purged**, deliberately and before the sweep is
   switched on, rather than discovered on the first restart after deployment.
4. **Some deletes are confirmed** — §4. Mail and chat accounts are the named cases; the rule that covers
   them is the one the code already states in two places.

## What is there now

**One soft delete, in one column.** `container.deleted_at` (`db/schema.ts:302`) with a partial index over
the non-null rows. Nothing else in the schema is soft-deleted: sessions, invites, passkeys, API tokens,
view groups, plugin installations, workflow triggers and blob references are all `DELETE`. `user` has a
`disabled_at`, which is a different thing — an account that may not sign in, not a row awaiting removal.

**`remove()` marks a subtree and the links into it** (`containers/service.ts:750`); `restore()` unmarks
it. Both write the tree CRDT document first and the columns second, which is the order that stopped a
settle landing in the gap from "restoring" a row a millisecond after a 204.

**Nothing ever purges.** No sweep, no retention, no `DELETE FROM container` outside the document
projection. The development instance holds roughly 18,500 containers behind `deleted_at`.

**There is no trash.** `includeDeleted` is a flag on `GET /containers/:id/children` — a _per-parent_
listing. So a trashed container can only be seen by naming the folder it was in, and if that folder went
to the trash with it, by naming its parent, and so on up. There is no query for "what is in the trash",
no record of **who** put it there, and no marker for which row was the one somebody actually deleted as
opposed to the 500 that went with it.

**Two classifications already exist in the type descriptors, and they are the ones this needs.**

- **`derived: true`** — "a container whose existence is somebody else's decision: a mirrored mail, a wiki
  page, a section of a document. The shell offers no rename, no appearance, no cut and no delete over
  one" (`containers/registry.ts:84`). Fifteen types carry it: `document.section`, `document.code`,
  `mail-folder`, `mail-thread`, `mail-message`, `mediawiki-page`, `mediawiki-media`,
  `mediawiki-categories`, `mediawiki-category`, `rocketchat-group`, `rocketchat-channel`,
  `rocketchat-people`, `rocketchat-user`, `rocketchat-message`, `calendar-period`.
- **`secrets: string[]`** — which of a type's config properties are credentials (ADR 0010). Three types
  carry one: `mail-account` (`password`), `mediawiki-site` and `rocketchat-server` (`password`, `token`).

**And the agent is already forbidden the thing this adds.** `agent/prompt.ts:63`: "You cannot change
permissions, share anything, install or configure a plugin, read a stored credential, or empty the
trash." That sentence is true today only because there is no trash to empty.

## Nine things the current code does to a naive purge

Read out of the tree. The mirror one (8) is a code-path reading rather than something I ran; the rest are
schema and control flow. Three of them decide the shape of the proposal rather than being details of it.

### 1. `DELETE FROM container` leaks every attachment, permanently

Eighteen foreign keys cascade to `container.id`, and `blob_reference` is one of them
(`schema.ts:468`). But **`blobs.refcount` is a denormalisation maintained by the application** — it is
recomputed by `settleRefcount` with a `count(*)` over the reference rows, from `dereference` and from
`addReference`, and by nothing else. A cascade deletes the reference row and never touches the count.

So the count never reaches zero, `collectOrphans` never sees the candidate, and the object is billed
forever with nothing left in the database that names its key. `blobs.updated_at` does not move either, so
even a repair job later would start the grace period from the wrong moment.

The purge has to **dereference before it deletes**, in the same transaction.

### 2. There is no cascade along the tree

`parent_id` and `root_id` carry **no foreign key** (`schema.ts:266`, `:268`) — deliberately, since the
tree CRDT is the authority and the columns are its mirror. So deleting a parent row does not delete its
children; it strands them with a dangling `parent_id`. The purge has to walk the subtree itself, exactly
as `remove()` does.

### 3. The tree document does not forget, and `reconcile()` will never make it

`TreeService.reconcile` **skips** a placement naming a container it has no row for, on purpose: "that is
what a container created by a disconnected peer looks like for the moment between its structural update
arriving and its row being created, and deleting the node would be the server erasing an edit it merely
arrived at out of order" (`containers/tree.ts:183`).

That rule is right and it means reconciliation can never clean up after a purge. The placement stays in
the Loro document forever — in the backup, and on every desktop peer's durable copy (ADR 0042). Only
`seed()` detaches, and it only runs on a rebuild.

The sidebar is not affected: it renders from `GET children`, which filters `deleted_at is null`. So this
is not a ghost row in the UI. It is a document that grows without bound, and a growing ambiguity between
"a node from a peer we have not heard from yet" and "a node we purged last March".

**The purge must detach explicitly**, through `TreeService.write` so the detach reaches the peers.

### 4. A permanent delete cannot share a route with the ordinary one

`containerDelete` is `"outbox"` in the desktop's offline map (`desktop/src/store/offline.ts:149`) — a
delete pressed on a plane is written into the local copy and sent when there is a server again. That is
right for the trash and unacceptable for a purge: a permanent delete that replays is unrecoverable, and
the idempotency ledger that would stop it being applied twice is in the same database a restore rewinds
(ADR 0122).

The map is `Record<RouteName, OfflineAnswer>`, so **the answer is per route name**. A `?permanent=true`
query parameter on the existing route would silently inherit `outbox`. It has to be a different route.

### 5. Restoring a folder resurrects things that were trashed separately

`remove()` marks the subtree `and deleted_at is null` — so a child already in the trash keeps its own,
earlier timestamp. `restore()` sets `deleted_at = null` over the whole subtree with **no such condition**.

Trash a page on Monday, trash the folder it is in on Wednesday, restore the folder on Thursday: Monday's
page comes back too, and nothing said it would.

### 6. Restoring a child under a trashed parent leaves it in a state the reconciler refuses

`restore()` walks **down**. It does not touch ancestors. So restoring a page whose folder is still in the
trash gives a live row whose parent is trashed — precisely the condition `TreeService.refuses` reports as
"the parent is in the trash", which means any peer placement for it is reverted. And when the folder
purges a week later, the page it left behind has a dangling `parent_id` and appears in no listing.

Today this is a recoverable oddity because nothing purges. With a purge it is data loss.

### 7. Purging a target hard-deletes live links, possibly in someone else's tree

`link_target_id` is `on delete cascade` (`schema.ts:296`) — "a link to something that no longer exists is
not a link, it is a hole". Correct, and it means a purge silently deletes **live** container rows, which
may sit in another account's tree under a share, without going through the trash and without an event.

The purge has to collect those ids, emit `deleted` for each, and detach them from _their_ tree documents,
which are different documents from the one it is already writing.

### 8. Deleting a mirrored container is refused by the shell and allowed by the API

`MailMirror` reconciles by listing what it already has: `iterateChildren(accountId)` with no
`includeDeleted` (`plugins/mail/service/mirror.ts:277`), which therefore excludes trashed rows, and
`listByType` behind `/api/containers/by-type`, which filters `deleted_at is null`
(`containers/service.ts:359`). The mediawiki and rocketchat mirrors reconcile the same way. So a trashed
`mail-folder` is invisible to the mirror, which creates a fresh one on the next poll: a week of trash
holding the old copy, a live tree holding the new one, and a "restore" that produces two folders with the
same IMAP path.

**The shell already refuses to get there.** `ContainerRow.vue:619` withholds the delete from any `derived`
row — "a mirrored row's name and place are somebody else's and deleting one locally is a lie the next
mirror pass corrects" — and all fifteen mirrored and projected types declare `derived: true`.

So this is not a missing classification. It is a rule the shell honours and **the server does not
enforce**: `ContainerService.remove` checks the ACL and nothing else, and the agent's `delete_container`
checks nothing either. Two doors are open to a duplicate the sidebar cannot make.

### 9. A trashed account stops mirroring, which is the one thing here that already works

Worth recording because it is the case that would have been worst. `iterateByType` goes through
`/api/containers/by-type`, which filters trashed rows — so a `mail-account` in the trash is invisible to
its own mirror and polling stops. It does not keep filling a trashed subtree for a week. On restore it
resumes, and (decision 2) fails to authenticate until the password is entered again.

## Proposal

Four pieces. **1** and **4** are rules over fields that already exist, **2** is a column and three
routes, **3** is a sweep modelled on one this codebase already has. Only 3 destroys anything, so they can
ship in that order.

### 1. Three classes, and two of the three are already declared

The first draft of this proposed a new `deletion` field on the type descriptor. That was wrong: the
distinction it invented is `derived`, which is already declared on every type it would have named, and
already honoured by the shell. What is missing is enforcement on the server, not a field.

| class                    | how it is known                      | what a delete does                                                                                                                                                                            |
| ------------------------ | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Somebody else's fact** | `derived: true` — the 15 types above | **Refused**, as the shell already refuses. There is nothing to trash: it is a mirror of a remote system or a slice of the document above it, and both have their own way of ceasing to exist. |
| **A second name**        | `link`                               | **Immediate.** Deleting a link deletes a name, not a thing; a restored name whose target moved is a hole.                                                                                     |
| **Everything else**      | the default                          | **Trash**, for the retention window.                                                                                                                                                          |

**Refused and immediate apply to the _subject_ of the call, not to every row it touches.** A `mail-message`
cannot be deleted, and goes to the trash without complaint when the `mail-account` above it does — the
same way `remove()` already drags the links pointing _into_ a deleted subtree along so `restore()` can
bring them back. What is being classified is what you asked to delete.

One new descriptor field, for the link case and for a plugin that wants it:

```ts
/** What deleting one of these means. Absent is "trash": recoverable for the retention window. */
deletion?: "trash" | "immediate";
```

**The secret never goes to the trash** (decision 2). `remove()` destroys a container's `container_secret`
rows immediately, for every type, always — one rule rather than a per-type flag. `secrets: string[]` on
the descriptor is what tells the confirmation copy to say so.

### 2. The trash: one column, three routes, one settings panel

**One column: `deleted_by uuid references users(id) on delete set null`, set on the subject only.**

This does two jobs with one field. It records who, and — because collateral rows get `deleted_at` and no
`deleted_by` — it is also the marker for _which row was the one somebody deleted_. Trashing a folder of
500 things is one line in the trash, not 501.

| Option                                                  |                 |                                                                                           |
| ------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------- |
| `deleted_by` on the subject only                        | **recommended** | one column, both answers                                                                  |
| `deleted_by` on every row plus a `deleted_root` boolean |                 | two columns; the second is derivable                                                      |
| A `trash_entry` table, one row per delete               |                 | a second source of truth that can disagree with `deleted_at`, and a join on every listing |

**Whose trash is it?** `AclService.resolve` deliberately keeps a trashed container readable by whoever
could read it — "the trash belongs to whoever could read what is in it" (`containers/acl.ts:628`). Keep
that as the **permission**, and make `deleted_by = me` the **listing**. So the settings panel shows what
you deleted; anyone who could read it may still restore it by id, exactly as today. That keeps a
collaborator's afternoon of tidying out of the owner's emergency-restore panel without narrowing who is
allowed to undo it.

**Restore gets the two fixes findings 5 and 6 name**, and they turn into one sentence: _a restore climbs
to make a home, and descends only as far as this delete reached._

- **Up:** un-delete the trashed ancestors between the subject and the first live one. That is what
  "put it back" means, and it is what stops finding 6.
- **Down:** only rows whose `deleted_at` equals the subject's, so Monday's page stays in the trash when
  Wednesday's folder comes back.
- Clear `deleted_by` on the subject.

**Three routes**, named in `@note/protocol`'s catalogue and classified in the desktop's offline map —
which will not compile until they are:

| route                              | name                   | offline  |
| ---------------------------------- | ---------------------- | -------- |
| `GET /api/containers/trash`        | `containerTrash`       | `server` |
| `POST /api/containers/:id/purge`   | `containerPurgeCreate` | `server` |
| `POST /api/containers/trash/empty` | `containerTrashEmpty`  | `server` |

`POST …/purge` rather than a flag on `DELETE …/:id`, for finding 4; and shaped like the
`POST …/:id/restore` that is already there. All three are `server`: a stale trash listing offline is
worse than no trash listing, and neither destructive route may ever reach the outbox.

**The agent gets none of them.** No entry in `agent/operations/write.ts`, not even an always-ask one —
which is what finally makes `prompt.ts`'s existing promise true. `delete_container` also learns to refuse
a `derived` subject (finding 8).

**`TrashSection.vue`**, keyed `trash`, `Trash2`, after Notifications in `SettingsDialog.vue`. A flat list:
icon, title, where it was, when it was deleted, how long it has left; Restore and Delete permanently per
row; Empty trash in the header. Nothing in the sidebar — you asked for settings, and an emergency restore
that is one click from everything people do all day is a different feature with different risks.

### 3. The sweep

Modelled on `BlobService.collectOrphans`, which is this problem solved once already:

- `TRASH_RETENTION_DAYS` in `config.ts`, default **7**, minimum 1. No "never" — that is the soft delete
  you do not want. Not a tofu variable unless you want one; `BLOB_GC_GRACE_SECONDS` is server config only
  and this is its neighbour.
- A `setInterval(...).unref()` enqueuing a **keyed** `"trash"` job, so several server instances ticking
  produce one sweep and nothing keeps a test process alive.
- Batched, oldest first, over `deleted_by is not null and deleted_at < cutoff` — subjects only, since
  each one purges its own subtree.

**The order is forced, and it is the mirror of `remove()`'s:**

1. **Detach from the tree document** — through `TreeService.write`, so the detach reaches the peers.
   `seed()` already has the shape ("in the document and not in the region any more: hard-deleted").
2. Then, **in one transaction**: dereference every blob the subtree holds and settle each refcount
   (finding 1), collect the live links that will cascade (finding 7), delete the subtree rows (finding 2).
3. Emit `deleted` for the subtree and for the cascaded links, and detach those links from their own
   documents.

Detach first because of which half-state is recoverable. If the detach lands and the transaction fails,
the row is still there, still trashed, and the next sweep tries again. If the transaction landed first
and the detach failed, the peers hold a placement nothing will ever clean (finding 3) — and if the
dereference were not in the same transaction as the delete, the blob collector could take the bytes of a
container that is still restorable.

**Decision 3, the development instance.** A `purge-trash` CLI beside `reindex` and `reproject`, run by
hand with a count printed first, before the interval is switched on. ~18,500 subjects is a few minutes of
batches; the reason to do it as a command rather than let the sweep find them is that the first run is the
one where a mistake in any of findings 1, 2, 3 or 7 shows up, and it should show up while somebody is
watching it.

### 4. What gets confirmed, and why that is a rule rather than a list

The codebase already states the rule, twice, in the two places that ask:

- `ContainerRow.vue:619` on why deleting is **not** confirmed: "the server soft-deletes, and asking twice
  for the keyboard while the mouse deletes on one click would only teach that the two are different
  actions."
- `ContainerRow.vue:271` on why handing back a share **is**: "it is the one action here that cannot be
  undone from this side."

So: **confirm exactly when the delete cannot be undone from here.** Nothing is added to the type system;
the question is asked of the consequence.

| what                                                                              | confirmed               | because                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| an ordinary container to the trash                                                | **no**                  | seven days of undo, and a dialog on every delete is a dialog nobody reads                                                                                                                                                                                                                       |
| **a type with `secrets`** — `mail-account`, `mediawiki-site`, `rocketchat-server` | **yes**                 | decision 2: the credential goes now, so the restore is partial. _"The password is deleted now and cannot be restored. You will have to sign in to this account again."_                                                                                                                         |
| **a `deletion: "immediate"` type** — a link                                       | **yes**                 | there is no trash entry to undo it from                                                                                                                                                                                                                                                         |
| a subtree of more than a handful                                                  | **yes**, with the count | the agent already does this, and says why (`operations/write.ts:474`): _"Delete “Archive”" and "Delete “Archive” and the 214 containers under it" are different questions, and only one of them can be answered from the dialog._ The shell asks the same delete and does not ask the question. |
| `purge` and `empty trash`                                                         | **yes**, always         |                                                                                                                                                                                                                                                                                                 |

That covers the two you named. Mail and chat accounts are confirmed because they hold a credential, not
because they are mail and chat — which also picks up `mediawiki-site`, the third of the same shape, and
any plugin type that declares a secret later without anyone remembering to add it to a list.

Two implementation notes. `requestConfirmation` already exists and is the shared dialog (`state/confirm.ts`);
plugins reach it through `UiApi.confirm` and must not use `window.confirm`. And the confirmation is
**advice, not enforcement** — the server refuses a `derived` subject and destroys the secret regardless of
what any client asked, because a dialog is not a permission.

## What this costs

- One migration: `deleted_by`, plus an index over `(deleted_by, deleted_at)`. Per CLAUDE.md §5, folded
  into `0000_init.sql` **only** until the first production deployment; after that it is a new migration
  file, because drizzle compares the journal's `when` and never the hash.
- `restore()` rewritten (climb, and a timestamp condition on the descent), covered by tests for both
  findings 5 and 6.
- `remove()` gains the `derived` refusal, the `immediate` path and the secret destruction.
- A `TrashService`, three routes, three catalogue entries, three offline classifications, one settings
  component, one CLI.
- The confirmation is four call sites in `ContainerRow.vue` and the command palette, over one predicate.
- The mirrors need nothing at all.

## Open question

**Should `empty the trash` be per-user or per-instance?** Per-user — everything with `deleted_by = me` —
is the obvious reading and what is proposed. An admin "empty the whole instance's trash" is a different
button with a different blast radius, and I have not proposed one.

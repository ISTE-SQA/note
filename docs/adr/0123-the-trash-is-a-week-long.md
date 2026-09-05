# 0123 — The trash is a week long, and then the row is gone

**Status:** accepted, 2026-09-05
**Context:** a request, before the first production deployment: a trash people can restore from, an
immediate delete for the things that make no sense to restore, **no soft delete beyond that**, a
week's retention, in Settings, and a confirmation on the deletes that warrant one.
**Supersedes in part:** nothing. It ends a state ADR 0112's note and `docs/STATUS.md` had both
recorded and neither fixed: `container.deleted_at` with nothing that ever clears it.

## What was there

One soft delete, in one column — `container.deleted_at`, with a partial index. Nothing else in the
schema is soft-deleted: sessions, invites, passkeys, API tokens, view groups, plugin installations,
workflow triggers and blob references are all `DELETE`. So the ask was almost already the design; what
was missing was the far end of it.

**Nothing ever purged**, and the development instance held 21,053 containers behind that column.
**There was no trash to look at**: `includeDeleted` is a flag on a _per-parent_ listing, so a deleted
container could only be found by naming the folder it had been in — and if that folder went too, by
naming its parent, and so on up. Nothing recorded **who** deleted something, and nothing marked which
row was the one a person actually asked to remove as opposed to the five hundred that went with it.

Two classifications already existed in the type descriptors and turned out to be the two this needed.
`derived` — "something other than the user decides this container exists" — is declared by fifteen
types: both projected document types, and every mirrored mail, wiki and chat type. `secrets` — which
config properties are credentials (ADR 0010) — is declared by three: `mail-account`, `mediawiki-site`
and `rocketchat-server`.

## Decision

### 1. Three classes, and two of them were already declared

| class                | how it is known                  | what a person's delete does         |
| -------------------- | -------------------------------- | ----------------------------------- |
| somebody else's fact | `derived: true`                  | **refused**                         |
| a second name        | `deletion: "immediate"` — `link` | **deleted outright**                |
| everything else      | the default                      | **trash**, for the retention window |

**`derived` is enforced against people, not against the type.** A user is refused; the plugin that owns
the type is not, because a mirror deleting a message the remote server dropped is the mirror doing its
job. The manifest's own note that `derived` "is not enforcement" is about _rename_, where the server
cannot tell a mirror's write from a person's. For delete it can, because `Actor` says which is asking.

That gap was reachable and had a specific consequence. The shell has always withheld the delete from a
derived row — "a mirrored row's name and place are somebody else's and deleting one locally is a lie
the next mirror pass corrects" — but `DELETE /api/containers/:id` checked the ACL and nothing else, and
so did the agent's `delete_container`. A trashed `mail-folder` is invisible to the mirror that made it
(`iterateChildren` and `/by-type` both filter the trash), so the next poll creates a second one, the
trash holds the first for a week, and restoring it gives two folders with the same IMAP path.

**Both rules are asked of the subject of the call and never of what goes with it.** A mirrored message
cannot be deleted and goes to the trash without complaint when the account above it does — the same
way the links pointing _into_ a deleted subtree already do, because a restore has to be able to put
back what a delete took.

### 2. A secret is never in the trash

Deleting a container destroys its `container_secret` rows immediately, for every type, always. A
restored mail account comes back needing to be signed into again, and the confirmation says so
beforehand. "Deleted" and "the credential is still sealed on the server for another week" should not
both be true, and one rule is better than a per-type flag.

### 3. `deleted_by`, on the subject and nothing else

One column, doing two jobs: who deleted it, and — because collateral rows get `deleted_at` and no
`deleted_by` — which row was the subject. Trashing a folder of five hundred things is one entry.

**It is the listing's key and not the sweep's**, which is the one thing here that was got wrong first
and corrected by measurement. See below.

`AclService.resolve` keeps a trashed container readable by whoever could read it, on purpose, so an
owner can restore what a collaborator trashed. That stays the **permission**; `deleted_by = me` is the
**listing**. A collaborator's afternoon of tidying does not fill the owner's panel, and nobody loses
the ability to undo it.

### 4. A restore climbs to make a home, and descends only as far as this delete reached

Both halves were wrong, and both were latent only because nothing ever purged.

- **Down.** `remove` marks a subtree `and deleted_at is null`, so a child already in the trash keeps
  its own, earlier stamp — and `restore` cleared the whole subtree unconditionally. Trash a page on
  Monday, trash its folder on Wednesday, restore the folder on Thursday, and Monday's page came back
  too. Only rows stamped with _this_ delete are restored now.
- **Up.** `restore` never touched ancestors, so restoring something out of a trashed folder left a live
  row inside a region that is on a timer. It attaches to the nearest **live** ancestor instead.

Reviving the ancestors was the other candidate and is worse in a way that matters: an ancestor is a
trash _entry_, and clearing it would leave its other five hundred children marked with no entry left to
account for them.

### 5. Three routes, and why the permanent one is not a flag

`GET /api/containers/trash`, `POST /api/containers/:id/purge`, `POST /api/containers/trash/empty` —
all three `server` in the desktop's offline map.

`POST …/purge` rather than `DELETE …/:id?permanent=true`, and the reason is the desktop rather than
REST taste. The offline map is a `Record<RouteName, OfflineAnswer>`, so the answer is per **route
name**: `containerDelete` is `outbox`, written into the local copy and sent when there is a server
again — correct, because the trash is what makes it safe. A flag would have inherited that, and a
permanent delete replayed off a queue cannot be taken back; the idempotency ledger that would stop it
being applied twice is in the same database a restore rewinds (ADR 0122).

The **listing** is `server` for its own reason: it is what somebody opens having just lost something,
and a held copy would offer to restore what has already been purged while omitting whatever was deleted
after the copy was taken.

**The agent gets none of the three.** `prompt.ts` has said "You cannot … empty the trash" since before
there was a trash; this is what makes it true.

### 6. Confirm when the delete cannot be undone from here

The rule was already in the codebase twice, in the two places that ask. On why deleting is _not_
confirmed: "the server soft-deletes, and asking twice for the keyboard while the mouse deletes on one
click would only teach that the two are different actions." On why handing back a share _is_: "it is
the one action here that cannot be undone from this side."

So: a type with `secrets`, a type that deletes immediately, and — not about recoverability but about
what is being agreed to — a row with something inside it, which is the distinction the agent's own
delete already makes ("'Delete "Archive"' and 'Delete "Archive" and the 214 containers under it' are
different questions"). Everything else deletes on one click, as before.

The confirmation is **advice**. The server refuses a derived subject and destroys the secret whatever
any client asked, because a dialog is not a permission.

### 7. The sweep collects the top of every trashed region

Hourly, batched at fifty, off an `unref`'d interval enqueuing a **keyed** job — the shape
`BlobService.collectOrphans` already established, so several instances produce one sweep and no test
run is held open by it. `TRASH_RETENTION_DAYS`, default 7, minimum 1, no "never".

**Not `deleted_by is not null`**, which is what this was written as first and is wrong in two ways that
only counting found. The development instance held 21,053 trashed containers and **none** of them had a
subject, because the column was new — so the sweep would have collected nothing at all on the one
instance it was written for. And every delete a **plugin service** makes leaves `deleted_by` null,
because a service is not a person: a mirror trashing a message would have produced a row that no
listing shows and no sweep reaches. A soft delete with no end is the single thing this whole design
exists to prevent, and keying the sweep on the listing's column would have reintroduced it on the first
day.

A _region top_ — trashed, with a parent that is null, alive or gone — is the same row a subject is for a
person's delete and is defined for both other cases. It is also stable under nesting: a page trashed on
its own is a top until the folder around it is trashed too.

### 8. The order a purge is forced into, and the three things the schema does to a naive one

1. **Detach from the tree document** first. `TreeService.reconcile` skips a placement naming a container
   it has no row for, deliberately — that is what a container created by a disconnected peer looks like
   — so nothing will ever clean up after a purge. A detach that lands with the delete failing leaves a
   row that is still trashed and still purgeable next time; a delete that lands with the detach failing
   leaves a node in every peer's durable copy of the document for good.
2. Then, **in one transaction**: dereference the blobs, then delete the rows.
   `blob_reference.container_id` is `on delete cascade` while `blob.refcount` is a denormalisation
   maintained in application code, so a cascade drops the reference and leaves the count where it was —
   no candidate for the orphan collector, ever, and the bytes billed forever with nothing left in the
   database that names their keys. Outside one transaction, a failure between the two would let the
   collector take the bytes of a container that is still restorable.
3. **The subtree is walked here**, because `parent_id` carries no foreign key — deliberately, since the
   tree document is the authority — so nothing cascades along the tree.

`link_target_id` _is_ `on delete cascade`, so purging a target deletes live links pointing at it,
possibly in another account's tree. Those are collected up front rather than left to the cascade, so
they are detached from **their** documents and announced to their own owners.

### 9. A purge rescues anything still alive under what it is deleting

The last thing found, and only by running it. A delete marks its whole subtree, so in the ordinary case
there is nothing live under a trashed folder. The development instance had **29,937** of them, 28,286
under one trashed folder called "Tests" left by the end-to-end suite. They are unreachable in the
sidebar — a trashed parent is never descended into — but reachable by id and findable by search, so
deleting them is not free.

So a live descendant is lifted to the nearest surviving ancestor, the way `DocumentProjection` already
rescues the children of a section it is about to delete. **Past fifty of them the purge refuses
outright** and says so by name: lifting tens of thousands of containers into somebody's root would take
a very long time and leave a sidebar nobody can use, to repair a state that should not exist. The entry
stays in the trash and is offered again next sweep — the right kind of stuck.

`move` also learned to refuse a trashed destination, which was the last remaining way to create that
state: `create` has always refused one and the tree reconciler reverts a peer's placement under one, but
a drag went through.

## Consequences

- **`container.deleted_at` now ends.** It remains the only soft delete in the schema, and after
  `TRASH_RETENTION_DAYS` the row is gone with its CRDT history, its ACL grants, its search row, its
  secrets and its blob references.
- **A restore is still not a rollback** (ADR 0122). Nothing here changes what peers do on reconnect.
- **The trash is per person and the restore is not.** Anyone who could read what was deleted may still
  restore it by id; only the person who deleted it sees it listed.
- **A plugin service's delete is in nobody's trash** and is swept on the same clock as everything else,
  because the sweep collects regions rather than subjects.
- **The first sweep on an instance that has never had one is a CLI**, `npm run -w @note/server
purge-trash`, run by hand with the count printed first. Not because the sweep could not do it, but
  because that first run is where a mistake in the dereference, the subtree walk, the detach or the
  cascade shows up, and it should show up while somebody is watching.

  **It ran, on 2026-09-05, against the development instance**, and this is the part worth recording:
  it purged 32,504 containers from 3,971 trashed regions, of which roughly **15,400 were trashed and
  roughly 17,100 were live** — descendants of folders trashed more than a week earlier, in the state
  §9 is about. §9 did not exist yet; it exists because of that number. Afterwards the database was
  consistent — no dangling `parent_id`, no dangling `root_id`, no search row or blob reference without
  a container — and 267 blobs had correctly fallen to a zero refcount for the collector to take.

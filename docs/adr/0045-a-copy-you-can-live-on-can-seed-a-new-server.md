# 0045 — A copy you can live on can be written out and seed a new server, as what each container is

- **Status:** accepted
- **Date:** 2026-08-19
- **Revised:** 2026-09-05
- **Absorbs:** 0120
- **Related:** [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), [0122](0122-a-restore-is-a-merge-not-a-rollback.md)

## Context

The "everything" setting of the local copy ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)) was asked for with a purpose attached,
and it is not what _backup_ usually means. In the user's words: **if the university server is down
for days, I can still get at my notes, and if it really comes to it, set up a new server.** Deletions
propagating is fine — a deletion is a deletion.

The first situation is the copy simply working, with the offline session grace period
([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)) making it hold for days. The second needs the copy to seed an empty instance — and
seeding it with a tree of names is not seeding it: a `calendar-event` without its `config` has no
date, a `mediawiki-site` no address, a `link` nothing to point at, and a mirror that cannot recognise
its restored pages by their upstream id makes a second row for every one of them.

## Decision

### 1. A snapshot is a directory

**Settings → Storage → Write a snapshot** (`OfflineSection.vue`) writes a directory, not an archive —
readable with `ls`, restorable a file at a time, diffable (`packages/desktop/src/store/snapshot.ts`):

- `containers.json` — every container the copy knows, **as it is**: id, place, `config`, `linkTo`,
  `color`, `ownerId`. Never a credential: the platform strips secrets from `config` before it answers
  anyone ([0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)).
- `documents/<id>.loro` — the exact CRDT bytes, which is what restores; and `documents/<id>.md`, the
  same document as text. **Written twice on purpose**: the markdown needs no Loro, and in twenty years
  that is the difference between a backup and a directory of bytes.
- `blobs/<blobId>` and `blobs.json` naming the container each belongs to — the files.
- `manifest.json` — `snapshotVersion`, counts, the server it came from, **whose copy it was**, and a
  digest per file, so reading it back says which files no longer match.

**The format is version 1 and is checked.** A version this app does not know is refused in a sentence
that says so, and so is a directory that is not a snapshot at all.

### 2. An integrity check, because a backup nobody has read is a hypothesis

`Snapshots.check()` opens every sealed value and loads every document, and reports what it could not —
the way to learn that a keyring changed or a file was truncated before the day it matters.

### 3. A restore is a push through the ordinary API

No direct database access and no special route: the same guard as everything else
(`packages/desktop/src/sync/restore.ts`).

- **Ids are preserved.** Every embed, reference and link is an id, so `POST /api/containers` accepts a
  caller-chosen one — which is also what an offline create needs ([0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)).
- **A container is restored as what it is**, with the fields above. The password is the one thing a
  person types again; after that the mirror recognises its own pages, because `pageId` came back.
- **Structure, then documents, then files.** A parent before its children. `Snapshots.absorb(directory)`
  merges the `.loro` documents into this machine's peer first, and the peer sends the server what it
  is missing, as it does for every edit. It is a merge, so absorbing twice converges. Files go up
  through the browser's two-step upload, so a repeated run sends no bytes for a digest already there.
- **Resumable and idempotent.** A container already there is skipped and its document still pushed,
  because "the row exists" says nothing about what is in it.
- **The server's budget is the pace.** A `429` is waited out using `x-ratelimit-reset` or
  `retry-after` and retried; a response that says nothing about a budget means nothing, not zero.
  Progress, including `waitingUntil`, is on the `note:offline` answer the panel already polls.
- **What could not be made does not take its children with it**: a child goes under the parent that
  was actually created, else to the root. A refusal is reported in the server's own words.
- **The destination is the private root, `homeContainer`**, never the first root listed: pushed into
  a shared folder, every restored container would belong to its owner ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)).
- **Containers other people shared are restored and counted** (`inherited`). The walk follows shares,
  ownership follows the tree, so they become this person's — right when this is the last copy, and
  not a thing to arrive at silently.

## Consequences

- **What comes back:** notes, documents, tables, drawings, files, chats and drafts, in their folders,
  with their embeds intact, under the ids they had, with the configuration that says what each is for.
- **What does not:** accounts, sessions and invites; ACL grants, which are facts about a pair; plugin
  credentials and every other secret, re-entered once per account container; installed plugins,
  re-installed by URL; mirror state past what was mirrored, which re-mirrors against the restored
  rows. **The instance around your work is rebuilt, not restored.**
- **A snapshot is exactly as complete as the copy.** On "everything" that is all this account can
  read; a snapshot of a recent copy is a snapshot of a recent copy. Bytes the walk never fetched are
  not in it, and are not written as empty.
- `role` is always `content`: a blob listing does not say the role, and the only other role, `export`,
  is never in a copy.
- The Android app has no snapshot buttons: its picker hands back no path ([0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md)).
- Not built: cancelling a restore. It can be closed and run again; a push waiting out a rate limit has
  no stop button.
- **Not a substitute for a server backup** — Postgres and the object store, with accounts, grants and
  secrets, are [0122](0122-a-restore-is-a-merge-not-a-rollback.md)'s. This is what means a person is not stopped by the server being gone.

## History

- 2026-08-19 — Snapshot directory, integrity check, and an id-preserving restore through the API (was ADR 0045).
- 2026-09-05 — Snapshots carry `config`, `linkTo`, `color`, `ownerId` and files; documents absorbed before the push; 429 paced; private-root destination; shared containers counted; format version 1 (was ADR 0120).
- 2026-09-15 — The controls moved from Settings → Offline into Settings → Storage (see [0163](0163-storage-is-counted-by-triggers.md)).

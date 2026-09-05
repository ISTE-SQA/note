# 0045 — A copy you can live on

- **Status:** accepted, amended by [ADR 0120](0120-a-restore-carries-what-a-container-is.md)
- **Date:** 2026-08-19
- **Follows:** [ADR 0041](0041-the-local-copy.md), [ADR 0042](0042-the-peer-in-the-middle.md)
- **Amended by:** [ADR 0120](0120-a-restore-carries-what-a-container-is.md) — the shape below is
  right and three of its promises were not kept: the `.loro` files were written and never read back,
  the files were never uploaded, and a container was pushed as a row without the `config` that says
  what it is for. Read that one before relying on any sentence here about what comes back.

## Context

The "everything" setting was asked for with a purpose attached, and the purpose is not the one the
word _backup_ usually carries. In the user's words: **if the university server is down for days, I can
still get at my notes, and if it really comes to it, set up a new server.** Deletions propagating is
fine — a deletion is a deletion.

That is two situations, and only one of them needs anything new:

1. **The server is down for days.** Answered by the copy simply working ([ADR 0041](0041-the-local-copy.md),
   [ADR 0042](0042-the-peer-in-the-middle.md)). Nothing more is required, and the offline session
   grace period is what makes it hold for days rather than hours.
2. **The server is not coming back.** A copy has to be able to seed a new one.

## Decision

Three things, and no trash can.

### A snapshot is a directory

`Settings → Offline → Write a snapshot` writes a directory, not an archive: readable with `ls`,
restorable a file at a time, diffable. In it, `containers.json`, and per document **both**
`documents/<id>.loro` — the exact CRDT bytes, which is what restores — and `documents/<id>.md`, the
same document as text.

Writing it twice is the point. The Loro snapshot needs Loro; the markdown needs nothing, and in
twenty years that is the difference between a backup and a directory of bytes. `manifest.json` carries
a digest per file, so reading one back says which files no longer match what was written.

### An integrity check, because a backup nobody has read is a hypothesis

It opens every sealed value and loads every document, and reports what it could not. That is the only
way to find out that a keyring changed or a file was truncated _before_ the day it matters.

### A restore is a push through the ordinary API

No direct database access, no special route, the same guard as everything else (CLAUDE.md §4.2).

- **Ids are preserved**, which is the load-bearing detail: every embed, reference and link in this
  product _is_ an id, so a restore that renumbered would come back as a tree full of broken cards.
  `POST /api/containers` therefore learned to accept one. It is also what a container created while
  disconnected needs, so the change pays for itself twice.
- **Structure first, then documents.** A parent before its children; then each document goes up the
  way every other edit does — this machine is a peer, it subscribes, and the server is told what it is
  missing ([ADR 0042](0042-the-peer-in-the-middle.md)). There is no second write path to get wrong,
  and every container type restores, not only the ones whose content is markdown.
- **Resumable and idempotent.** A container that is already there is skipped and its document is still
  pushed, because "the row exists" says nothing about what is in it. Restoring tens of gigabytes over
  a home connection _will_ be interrupted.
- A container whose parent is not in the snapshot goes under the new instance's root. A flatter tree
  than the old one is not a lost container.

## Consequences

**What comes back:** your own notes, documents, tables, drawings, files, chats and drafts, in their
folders, with their embeds intact, under the ids they had.

**What does not, and why:**

- **Accounts, sessions and invites.** Not container data; the new instance seeds its own admin.
- **ACL grants to other people.** The copy holds what this account could read, and a grant is a fact
  about a pair rather than about a container.
- **Plugin credentials and every other secret.** Write-once and server-held (ADR 0010), deliberately
  never in the local copy.
- **Installed plugins.** Re-installed by URL; the registry is small.
- **Mail and RocketChat mirror state.** It re-mirrors from IMAP and from the room, which is what a
  mirror is for.
- **Other people's containers**, which were never on this machine to begin with.

Put plainly: **the instance around your work is rebuilt, not restored.**

**Still not a substitute** for backing up Postgres and rustfs (PLAN M11 item 3, unstarted) — that is
what restores an instance _with_ its accounts, its grants and its secrets, and it is a server concern.
The local copy is what means a person is not stopped by the server being gone.

**A limit worth stating.** The snapshot is built from what the copy has seen, so it is exactly as
complete as the copy is. With the setting on "everything" that is everything this account can read;
with "recent" it is the recent part, and a snapshot of a recent copy is a snapshot of a recent copy.

# 0120 — A restore carries what a container is

- **Status:** superseded by [0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-05
- **Follows:** [0045](0045-a-copy-you-can-live-on.md) — a copy you can live on, whose restore this
  amends: what it pushed was a tree of names
- **Follows:** [0042](0042-the-peer-in-the-middle.md) — the documents go up because this machine is a
  peer, which is exactly why a machine that is not one restored nothing
- **Follows:** [0010](0010-accounts-secrets-and-plugin-services.md) — credentials are write-once and
  server-held, and stay out of every copy

## Context

ADR 0045 said a snapshot is a directory holding `containers.json`, `documents/<id>.loro` — "the exact
CRDT bytes, **which is what restores**" — and `documents/<id>.md`, and that a restore is a push
through the ordinary API. It was tested against a stand-in server that accepted everything, and
against the machine that had written the snapshot. Driven end to end against two real instances, six
things were wrong, and every one of them was silent.

**The documents were written and never read.** Nothing anywhere loaded a `.loro` file back.
Content reached the new server only through `gateway.adopt`, which subscribes with _this machine's
peer_ and sends what the server is missing — so a restore worked precisely when the local copy was
still intact and did nothing when it was not. A fresh installation with a snapshot on an external
drive — a new laptop, a reinstall, the case the feature exists for — created every container empty
and reported `created=29, 0 failed, 0 damaged`.

**Files never came back at all.** The walk copies blob bytes into the store; the restore uploaded
nothing, on any machine. Every attachment, image and PDF came back as a name.

**A container was restored as a row.** `Snapshots.harvest` kept six fields, so `config` was dropped —
and `config` is not a detail. A `mediawiki-site` came back with no address, a `rocketchat-server`
with no server, a `mail-account` with no host. A `calendar-event` came back with **no date**, and
because `readEvent` tolerates a container that has never been configured, it did not come back blank:
it read as today at the next full hour, and moved every time anybody looked at it. `linkTo` was
dropped too, so every `link` container failed with "A link needs something to point at", and `color`
with it.

**And the mirrors doubled.** `WikiMirror.readTree` keys the pages it already has by `config.pageId`
(RocketChat by `channelId`, and its messages by the upstream message id). A restored page has no
config, so the next pass recognises nothing and makes a **second** row for every page — while the
restored one, which is the id every embed and link points at, is never refreshed again. Measured on a
five-page wiki: ten pages, "Main Page" twice.

**It stopped at six hundred containers, for ever.** A `429` was recorded as a failure. Worse, the
retry could not help: a second attempt spends the same per-account write budget being told the first
six hundred already exist. Measured, three runs against the same snapshot: `600/0/201`, `0/600/201`,
`0/600/201`.

**And what failed said only its status code**, which is the one thing a person cannot act on.

Underneath all of it is one reason: the restore was written as _structure_, and the parts of a
container that are not structure had nowhere to travel.

## Decision

**A snapshot holds what a container is, and a restore sends it.**

`StoredContainer` carries `config`, `linkTo`, `color` and `ownerId`. Credentials are not in it and
never were — the platform strips every secret out of `config` before it answers anybody (ADR 0010),
so what travels is a wiki's address and username and never its password. **The password is the one
thing a person has to type again**, and after they do, the mirror recognises its own pages, because
`pageId` came back with the row.

**A snapshot holds the files**, in `blobs/<blobId>` with a `blobs.json` naming the container each one
belongs to, taken from the two URLs the copy already holds — the container's blob listing and the
bytes. The restore uploads them through the same two-step upload a browser uses, so a run that is
repeated sends no bytes for a digest the instance already has.

**`Snapshots.absorb(directory)` takes the documents into this machine's peer before the push.** That
is the whole fix for the missing content and it is deliberately not a second write path: the bytes go
into the peer, and the peer does what it always does (ADR 0042). It is a merge, so absorbing twice —
or absorbing onto a copy that has moved on — converges rather than chooses.

**The server's budget is the pace.** A `429` is waited out, using `retry-after` or
`x-ratelimit-reset`, and retried; a response that says nothing about a budget says nothing, rather
than zero. A restore of seven thousand containers therefore takes eleven minutes instead of failing
at six hundred. What it has done so far is reported on the `note:offline` answer the settings panel
already polls, because a push that runs for an hour behind a spinner is indistinguishable from one
that has hung — and because a bridge method would have cost a raised `nativeContract`, which is a new
installer for everybody.

**What could not be made does not take its children with it.** The parent a child is filed under is
the parent that was actually created; anything else goes to the root. That covers a refused parent
and a loop in the copy alike, both of which used to answer `404` and lose the subtree.

**A refusal is reported in the server's own words**, which are written to be acted on: "A Wiki page
cannot be put inside a Directory."

**Containers other people shared are restored, and said out loud.** A copy holds what the account
could read, ownership follows the tree (ADR 0116), and a restore therefore makes them this person's.
That is the right answer when the server is gone and this is the only copy of them left — it is not a
right answer to arrive at silently, so the snapshot records which account it is a copy of and the
restore reports how many containers were somebody else's. ADR 0045 said these "were never on this
machine to begin with", which was true before ADR 0108 taught the walk to follow shares and has not
been true since.

**And the destination is the private root**, `homeContainer`, not the first root the server happens to
list. `state/containers.ts` already says that order is not a contract; here the cost of relying on it
is a whole snapshot pushed into a folder somebody shared, where — ownership following the tree — every
container of it would belong to them.

## Consequences

What comes back is now what ADR 0045 said comes back: notes, documents, tables, drawings, **files**,
chats and drafts, in their folders, with their embeds intact, under the ids they had, and with the
configuration that says what each one is for.

What still does not, and why, is unchanged: accounts, sessions and invites; ACL grants, which are
facts about a pair rather than about a container; **plugin credentials and every other secret**
(ADR 0010), which have to be re-entered once per account container; installed plugins, re-installed
by URL; and mail and RocketChat mirror state past what was mirrored, which re-mirrors — now against
the rows that came back rather than beside them.

Three things worth stating plainly:

- **A snapshot is exactly as complete as the copy is.** With the setting on "everything" that is
  everything this account can read; a snapshot of a recent copy is a snapshot of a recent copy. The
  files follow the same rule: bytes the walk never fetched are not in it, and are not written as
  empty.
- **A restore cannot yet be cancelled.** It can be closed and started again — it is idempotent — but
  a push that is waiting out a rate limit has no stop button. The progress line at least says what it
  is waiting for.
- **`role` is not recoverable.** A blob listing does not say which role a container references a blob
  in, so everything is restored as `content`. The only other role is `export`, and exports are not in
  a copy: they are made on demand and belong to the job that asked.

**The snapshot format is version 1, and what came before it is not version 0.** Writing `version: 2`
and keeping a reader for the old shape would have been ceremony: the buttons are desktop-only, they
are gated on an OS keyring, and nothing had ever written a directory anybody kept — the restore those
fed could carry neither a document nor a file nor a wiki's address, so a "compatible" read of one
would recover a tree of names and call it a recovery. This is therefore the first format there has
been, and the number is written for the **next** change rather than the last one. It earns its place
by being checked: a version this app does not know is refused, in a sentence that says so, and so is
a directory that is not a snapshot at all — the two are different mistakes and get different answers.

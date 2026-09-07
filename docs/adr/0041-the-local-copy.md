# 0041 — The local copy is a sealed cache of what the server answered

- **Status:** accepted
- **Date:** 2026-08-19
- **Follows:** [ADR 0039](0039-the-desktop-app-is-a-local-origin.md)
- **Amended by:** [ADR 0061](0061-the-local-copy-is-a-database.md) (2026-08-24) — the store
  becomes relational and the whole of it is sealed; the native-module constraint behind
  per-value encryption no longer holds
- **Superseded in part by:** [ADR 0135](0135-a-container-read-is-a-query.md) (2026-09-07) — container
  reads leave the response cache and become queries over rows. The key-by-URL decision below stands
  for what is left in it: blob bytes, plugin assets, and the handful of answers whose URL is the whole
  question. It does not stand for containers, where the caller's page size, ordering and filter are
  all in the key and none of them is a fact about the answer.

## Context

The desktop app is asked to keep part of the instance on the machine, in an amount the user chooses:
nothing, the recent part up to a size, or everything. The purpose is not a trash can — a deletion on
the server is a deletion here — it is to keep working while a server is unreachable, and to be able to
seed a new one if the old is not coming back.

The tempting design is a second implementation of the platform: a local container table, a local ACL,
a local search index. It is also the wrong one. Two copies of the rules is two things to keep in step,
and the one that is wrong is the one the user is looking at.

## Decision

**The local copy is a durable, sealed cache of the responses the platform gave**, sitting in the
loopback origin ADR 0039 built. Every `GET /api/…` that succeeds is written to it; every one that
fails _because the network did_ is answered from it.

There is therefore no local ACL, no local container service and nothing that can disagree with the
server about what a container is. The honest limit of the model is stated plainly: **it can only
answer a request it has already seen.** "Everything" is a walk that asks for the same URLs the client
would, not a special export, and a page of children nobody has ever paged to is not there.

### `node:sqlite`, and what that decides

The store is SQLite through Node's built-in binding. Every other binding is a native module, and a
native module in an Electron app must be rebuilt per ABI _and per platform_ — which the Windows build
cannot do, because it runs on Linux and `@electron/rebuild` for win32 needs Windows. A store the build
image cannot build is a store that does not ship.

That rules out SQLCipher, so **encryption is per value rather than per file**: AES-256-GCM with a
random key held in the session file under the operating system's own encryption (`safeStorage` —
DPAPI, Keychain, libsecret). Sealed: bodies and content types. In the clear: the path, the size and
the timestamps. Someone with the file learns which paths this account fetched — which does leak
container ids — and nothing about what came back. The line is there because eviction and the size
limit have to be answerable without a key.

**No keyring means no copy.** If the OS offers no place to hold the key, the app runs online-only and
says so in the settings section. An unencrypted store would be a silent downgrade of the one thing the
user asked for when they chose to keep one.

### What is never kept

- Anything but a `GET`: a write is not an answer.
- `/api/auth/*`: a session is the one thing a copy must not outlive. Answering a refresh from a cache
  would be this machine deciding, on its own, that somebody is still signed in.
- Anything at all, when the setting is "nothing".

### What is kept even when online

A content-hashed plugin asset. Its name cannot describe two different files, so a stored copy is as
good as a fetched one — the rule `packages/client/public/sw.js` already follows, and the reason a
large plugin bundle is not re-fetched on every launch.

## Consequences

**What this makes easy.** Offline reading, in one mechanism, for containers, text, blobs and plugin
assets alike. A size limit that is a real number of bytes rather than a guess. A setting with three
values that mean exactly what they say.

**What it costs.**

- **Staleness is possible and is visible rather than hidden**: an answer from the copy carries
  `x-note-offline: 1` and the time it was fetched, so the shell can say what it is showing.
- A response is buffered on the way past in order to be stored, so there is a ceiling (64 MB) above
  which a body is streamed and not kept. The thing you cannot read offline is a video you watched once.
- Eviction is a sort over the whole table, so it runs on a timer and after a backfill rather than per
  write.
- **This is not yet offline _editing_.** Editing needs the CRDT peer in the main process, which is the
  next phase; what is here is the read path and the setting that governs it.

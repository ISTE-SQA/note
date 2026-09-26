# 0158 — What a row does not say still reaches the copy

- **Status:** superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-13
- **Follows:** [ADR 0135](0135-a-container-read-is-a-query.md) — the copy answers container reads
  from rows; [ADR 0137](0137-containers-are-pushed.md) — rows are pushed when `rev` moves;
  [ADR 0140](0140-files-ride-the-same-socket.md) — listings ride the container push

## Context

The desktop copy answers reads from rows (ADR 0135), and the server re-sends a row only when its `rev`
moves (ADR 0137). An audit found facts that change on the server without moving the `rev` of the row
that carries them. The copy kept the old value and answered offline with it.

- **A file's safety flag.** `setSafety` updated the blob row only. The flag is inside every listing
  that names the blob, and the copy answers `GET /api/blobs/:id` from those listings before the
  response cache. A file marked safe online was blocked again offline.
- **A removed last attachment.** `dereference` touched the container, but `BlobPush.announce` sent
  nothing for a container with no files. The copy kept the removed file.
- **A listing never received.** The model answered `[]` for any container whose row it held. Under
  "What you have opened" pushed listings are not kept, so every attachment read as removed.
- **A share given, widened, narrowed or left.** `permission` is per reader and a grant is not a
  container row. A copy that was not connected when the `aclChanged` push went out kept its old level.
- **`hasChildren`.** The server computes it live and does not re-send a parent when a child is made or
  removed.
- Three places where the model answered a different question from the server: a cursor from another
  level (server: 400; copy: page one again), `includeDeleted=true` (the copy never keeps the trash),
  and the order of the roots.

## Decision

1. **`setSafety` touches every container that references the blob**, in the same transaction, and
   announces them. Listings are re-sent. The copy also takes a `GET` or `PATCH /api/blobs/:id` answer
   into `container_blob.body` for every listing naming that blob.
2. **The blob push sends an empty listing** for a readable container with no files
   (`listEachContainer`).
3. **The copy records which listings it was given** (`container_blob_listed`). `containerBlobs` falls
   through when there is no mark. The table is added idempotently on every open rather than by bumping
   the PGlite schema version: a bump discards the checkpoint, and pushed rows are not in the response
   cache it would be rebuilt from.
4. **A grant change touches the granted container only** (`replaceGrants` when the set of grants
   actually changed, `removeGrantsFor` when it removed something). The desktop compares each pushed
   row's level with the one it holds. When it moved, the desktop reads everything it holds beneath that
   container again through `GET /api/containers/batch` (`store/permission-refresh.ts`).

   One row is enough. A level is the strongest grant on the chain above a container, so if a reader's
   level on the granted container did not change, no level beneath it changed either.

   The subtree is not touched. The `container_rev` trigger moves `updated_at` with `rev`, so a subtree
   touch would mark every page in a shared home directory as modified, and re-send the whole subtree to
   every reader, the owner included.

5. **`hasChildren` is read off the rows.** A level held in full answers from its live children. A
   level not held in full keeps the server's column, and a child that has arrived since can only turn
   it on.
6. **The model declines** (falls through to the cache, then 503) a cursor that is not a child of the
   level, and `includeDeleted=true`. **Roots** put the home first (the oldest top-level directory the
   account owns, as `ensureUserRoot` picks it), then every other root by sort key.

## Consequences

- Marking a file safe or unsafe changes the modification time of each container that holds it, as
  attaching one already did (ADR 0140).
- Changing a share changes the modification time of the shared container. Saving the dialog without a
  change does not.
- A first copy sends one listing entry per readable container, empty ones included. That is a few
  dozen bytes each, in frames of a hundred.
- The permission refresh needs the server and a bearer. If the batch read fails, the refresh stops and
  the next level change starts it again. A row the batch leaves out is not forgotten here: a withdrawn
  share keeps its own path (ADR 0125).
- A level not held in full can still claim children after its last child went. The copy was never
  told about that child, so it cannot say.
- **Not fixed: `containerText`.** The copy stores the text the server last composed. A document edited
  since answers offline with older text. Declining would not help, because the response cache holds
  the same body, and composing text locally would mean deriving a budget and a plugin's `toText`.
  Nothing in the shell reads this route. The limit is recorded in `store/offline.ts`.
- **Release.** Items 1 (server half), 2 and 4 (server half) reach copies when the platform is
  deployed. Everything under `packages/desktop/src` reaches nobody until a desktop installer ships
  (CLAUDE.md, "Releasing the desktop app"). An installed app older than that release still answers
  `[]` for unseen listings, still takes stale flags, and does not refresh a subtree on a level change.
  The server changes cost those apps nothing.

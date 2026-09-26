# 0069 — The RocketChat mirror follows the socket, imports each room in order, and never makes a message wait for a pass

- **Status:** accepted
- **Date:** 2026-08-26
- **Revised:** 2026-09-21
- **Absorbs:** 0154, 0178, 0191, 0207
- **Related:** [0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md), [0179](0179-a-transcript-is-a-bounded-window-held-by-a-row.md), [0025](0025-an-unsent-message-is-a-container.md), [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), [0122](0122-a-restore-is-a-merge-not-a-rollback.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)

## Context

`Note.md` §7.7 mirrors a RocketChat server into the tree, bounded — never a sync-all — and says to follow
"the official apps' API usage (REST + realtime DDP)". The first mirror polled every thirty seconds:
up to half a minute of latency on a quiet instance, and a listing plus a request per opened room every
tick on a busy one, whether anybody spoke or not.

RocketChat limits every REST endpoint to **about ten calls a minute per account** by default. Every rule
below exists because something collided with that limit, with the order of the tree, or with the one
queue that serialises an account's writes:

- A send ran a full pass to read its message back, hit a 429 partway, and reported a sent message as
  failed; the rooms after the 429 kept a stale `lastAt` in the rail, pass after pass.
- The mirror appends: `createContainer` has no position. Backfilled history was written _after_ the newer
  messages mirrored first, and on an 8,281-message room two months of live messages sat behind nine years
  of backfill, past the transcript's read cap. No children order fixes that; the key the transcript needs
  is the message's own timestamp.
- Everything for one account ran in one queue, and a realtime event waited behind a full pass or a whole
  room's history fetch — messages arrived three minutes late.
- Every realtime event spent the same `chat.syncMessages` budget as the pass.

## Decision

### 1. One socket per server says what happened

`service/ddp.ts` speaks DDP: one WebSocket per `rocketchat-server`, `login` by `{ resume: <authToken> }`
(the account's own credential, [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)), ping/pong, and a jittered reconnect that never gives up.
Three subscriptions carry what a mirror needs:

- `stream-room-messages` / `__my_messages__` — every message in every room the account is in, over one
  subscription;
- `stream-notify-user` / `<uid>/subscriptions-changed` — unread counts, and a room just joined;
- `stream-notify-user` / `<uid>/rooms-changed` — a room renamed, re-topiced, archived.

`service/realtime.ts` keeps one connection per server and rebuilds one whose credential changed.
`ROCKETCHAT_REALTIME=off` turns all of it off, and the mirror polls as before.

**DDP has no replay, so every connection — including the first — reconciles that server in full.** The
first connection replaces the startup pass rather than adding to it.

**The poll stays.** The tick runs every `ROCKETCHAT_POLL_MS` (30 s); a server with a live socket is
skipped except every `ROCKETCHAT_FULL_PASS_MS` (15 min), when it is read in full anyway — a rename while
the socket was down, a picture, a status, or a proxy that has gone silent with the socket still open
arrive no other way. A server without a socket is polled every tick. A room the tree has no container
for costs a full pass: only a listing knows which section it belongs in.

### 2. A message frame is written from its payload

The frame **is** the REST document (verified against RocketChat 8.8.1): same fields, EJSON dates
(`fromEjson` in `ddp.ts`). `messageFromFrame` feeds `toMessage`, the one reader of a message document, and
`writeRoom` — the same loop a read uses — writes it in a `now` turn. **There is still one piece of code
that turns a message into a container**; only its source differs.

- **The mark does not move for a frame.** `lastSync` means "everything before this has been read", and a
  frame can be lost on an open socket. The next read asks from the old mark and writes nothing for
  messages already stored.
- **A burst is one turn, without a timer**: frames for a room whose turn is waiting join it, each message
  kept as its last frame said.
- **Room and subscription frames write what they say** — the unread count and last activity, after a
  400 ms coalescing window — **and read only what nothing explains**: a room frame costs a
  `chat.syncMessages` only when no message frame for that room arrived within a second of it (a deleted
  last message). An unread count alone never does.
- **A room's container is remembered** by upstream id, checked on use (same `channelId`, not trashed).
- **A container is created with its text** (`content` on `POST /api/containers`, `document@1` types
  only), written before the change event, so a window never reads an empty new message. An edit writes
  its text before its config.
- **A quote arrives as an embed**: `bodyOf` rewrites a quote link whose message the mirror holds into
  `!embed[<id>]`, on both paths. The server's `Site_Url` is mirrored onto the `rocketchat-server`
  container's config as `siteUrl` (with the editing and upload policies, written from the `meetSpeakers`
  line), because the composer needs it to write a quote back and may not ask the server itself
  ([0032](0032-somebody-elses-quote-is-our-embed.md)).

Measured on one stack: one message, posted to stored, 580–800 ms → 180–420 ms; nine from three people,
the last, 2.8 s → 1.2 s — with no REST call at all, where the old path also waited out the limit.

### 3. The REST client waits out the limit, and a pass cannot be stopped by one room

- **The client reads `X-RateLimit-Remaining` and `X-RateLimit-Reset`** per server, account and endpoint,
  waits before a call it knows would be refused, and retries a 429 twice; no single wait exceeds a minute.
- **A pass writes every room's row before reading any messages**, and a room that fails is logged and
  skipped.
- **A pass skips a room whose last message has not moved** since this service last read it, for up to an
  hour (in memory; a restart reads every room once).
- **An action reads back only its own room** (`send`, `edit`, `react`), waits at most five seconds, and
  never fails the action.
- **The platform waits two minutes for a plugin service** (`rpcTimeoutMs`), and the desktop proxy gives
  `POST /api/plugins/:id/rpc` just over that before counting silence as evidence the server is gone.

### 4. Only writing messages holds the queue, and waiting people go first

The per-account queue (`serialize` in `service/mirror.ts`) has **two lanes**: `now` — an event, a room
being opened, a search hit — and `later` — a pass and the first pages it queues. The next turn is always a
`now` turn if there is one; a turn is never interrupted.

- **A pass is many turns**: the listing, then one per room, each re-reading its container.
- **Faces, people and server settings run in a line of their own** (`meetSpeakers`) and write no
  message; forty `users.info` calls behind the limit are three minutes that no longer hold the queue.
- **An import collects outside the queue and writes in one turn.** Before writing, it catches up on what
  happened meanwhile — when the room's mark moved, or when the socket wrote into the room (counted per
  room, since frames leave the mark alone). Without that, the import's discard removed a message the
  socket had just stored.
- **First pages run one room after another in their own line**, each writing in a `later` turn.

An incoming message waits for at most one turn: one room's read or one import's writing.

### 5. A room is imported in order, and never backfilled into

- **Every room gets its window in the background** (`recent`, 100 by default): rooms queued one at a
  time, newest first, behind the pass; a room already read is left alone.
- **A room's messages are written in ascending time order, so tree order _is_ chronological.** Nothing
  gains a position and nothing is moved; the import is ordered before it is written.
- **Reaching further back is a re-import** (`reimport`, `full` for the whole room, paced as a `BulkJobs`
  job, [0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md)): the mirrored messages are dropped and the room is written again, ascending.
  **There is no operation that inserts an older message beside a newer one**, because that is the
  operation that broke the order. Live messages keep appending, which stays chronological by itself.
- **Scrolling up is not an import.** The transcript's top offers one ([0179](0179-a-transcript-is-a-bounded-window-held-by-a-row.md)); a reader pulling a
  scrollbar is not consent to read a company's chat back to 2017.
- The room's context menu offers "Import the whole history" (`fetchAll`, 🟡 `confirm`, which says it
  replaces the mirrored messages) and "Stop fetching this room". The transcript's own `reimport` RPC is
  not in the manifest — it costs `edit` and the agent cannot reach it. The `history` RPC is a no-op on a
  room that already holds messages, so a pull can never cost somebody a room.

**A plugin service may destroy the children it mirrored**: `POST /api/containers/:id/discard`, service
principals only, scoped to the types the plugin declared. A destroy, not a soft delete — nobody can change
their mind about a copy that is about to be rewritten, and a week of trash would hold a second copy of the
room. Its own route, not a flag on `DELETE`, because the desktop's offline map answers per route name and
`containerDelete` is `outbox`: a destroy that replays off a queue cannot be taken back
(`containerDiscardCreate` is `server`). Not `purgeSubtree` with a flag either: a purge stops at anything
alive beneath it, a discard takes the subtree whole. They share one private method for the links,
documents, blobs, tombstones ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)) and events.

## Consequences

- A message posted upstream is here in well under half a second; an idle account costs an idle socket and
  a full pass every fifteen minutes, where it used to cost a listing and a request per opened room every
  thirty seconds.
- **Existing rooms mirrored before ordered import stay wrong until re-imported**: the right order is not
  recoverable from the rows.
- **A room holds its window, not its history.** Full history is deliberate and slow — 8,000 messages is
  forty pages and most of an hour behind the limit. Adding an account with a hundred rooms costs a
  hundred history requests, over about ten minutes.
- A message that arrives out of order (an upstream clock going backwards) is drawn out of order until the
  room is re-imported; the transcript sorts only its window.
- An edit or reaction made while the socket was down can take up to an hour to arrive in a quiet room. A
  deletion of a message that is not the room's last sends no frame and waits for the next read.
- A deleted thread parent (`t: "rm"`) still shows its old text: the write loop skips every message with a
  `t` as a system notice, on both paths.
- A status or face can lag a message by a people refresh. Two imports of one room can collect at once;
  the later write wins whole.
- A plugin service that really hangs takes two minutes to surface as an error.
- **Open (security review 2026-09-17, L21):** a re-import's discard destroys every descendant of the
  room's messages, including a `file` or `table` a person filed under one, past the trash. Sparing those
  types would keep every message with an upload alive and duplicate it on re-import; a correct fix needs a
  marker the server can read saying which children the mirror made.
- **The server must be released before the plugin service**: a server without `content` on its create
  schema drops the field silently and every mirrored message arrives blank. The desktop proxy's timeout
  reaches installed apps only with the next installer.
- **Mail is not this.** IMAP's `IDLE` is per folder per connection; it stays owed work, and mail polls.

## History

- 2026-08-15 — Rooms listed by the pass, fetched on open a page at a time, backfilled on scroll; a bulk
  "fetch the whole history" (from ADR 0023).
- 2026-08-26 — One DDP socket per server; a frame names the room to read; the poll kept as a fallback
  and a fifteen-minute full pass (was ADR 0069).
- 2026-09-13 — The REST client waits out the rate limiter; rows before messages; quiet rooms skipped;
  every room gets its newest page (was ADR 0154).
- 2026-09-16 — Rooms imported in ascending order and re-imported rather than backfilled; the `discard`
  route (was ADR 0178).
- 2026-09-16 — Two queue lanes; people in their own line; imports collect outside the queue (was ADR
  0191).
- 2026-09-21 — A message frame is written from its payload; the mark does not move for it; containers
  created with their text (was ADR 0207).

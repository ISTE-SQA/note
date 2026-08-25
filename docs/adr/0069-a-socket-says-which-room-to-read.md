# ADR 0069 — A socket says which room to read

- **Status:** accepted
- **Date:** 2026-08-26
- **Follows:** [ADR 0023](0023-a-mirror-lists-by-itself-and-fetches-when-asked.md) — the mirror's bounds
  are unchanged; this only changes what wakes it
- **Related:** [ADR 0010](0010-accounts-secrets-and-plugin-services.md) — the session the socket resumes
  is the one the account's own credential issues

## Context

The RocketChat mirror polled. Every thirty seconds each configured server was listed
(`subscriptions.get` plus `rooms.get`) and every room somebody had opened was asked for what had
changed since its mark. `Note.md` §7.7 says the plugin should follow "the official apps' API usage
(REST + realtime DDP)", and the DDP half had never been built; `rocketchat.ts` said so in a comment
and `PLAN.md` §13.2 item 10 carried it as owed work.

Two costs, on opposite ends of the same trade:

- **On a quiet instance, latency.** A message took up to the poll interval to appear. Half a minute is
  a long time in a chat client, and shortening the interval is the wrong fix.
- **On a busy one, traffic.** An account in ninety rooms with forty of them opened is one listing plus
  forty history requests every thirty seconds, for ever, whether or not anybody said anything —
  a hundred and twenty listings an hour against somebody else's server for an account nobody is
  looking at.

### What RocketChat's own clients do

RocketChat is a Meteor application, and Meteor's wire protocol is **DDP**: a JSON message stream over a
single WebSocket at `/websocket`. The web client, the desktop app and both mobile apps all open exactly
one, sign it in with `login` carrying `{ resume: <authToken> }` — the same token `/api/v1/login`
returns — and then subscribe. Nothing in any of them polls for messages.

Three subscriptions carry what a mirror needs, and were verified against RocketChat 7.10.15 on
2026-08-26 before any of this was written:

- `stream-room-messages` with `__my_messages__` — **every** message in **every** room the account is
  subscribed to, over one subscription. The server has a special case for that name; without it this
  would be a subscription per room.
- `stream-notify-user` / `<uid>/subscriptions-changed` — unread counts, and a room this account has
  just been added to.
- `stream-notify-user` / `<uid>/rooms-changed` — a room renamed, re-topiced, archived.

The frames carry the whole record. A message event holds the message itself: `_id`, `rid`, `msg`,
`u`, and EJSON dates (`{"$date": 1787700412166}`) where REST sends ISO strings.

## Options

### Store from the frame, or fetch on the frame

**Write the message straight out of the DDP payload.** Rejected, and it is the tempting one: the
payload is the message, so a mirror could store it with no HTTP at all. It would also be a _second
writer_. `mirror.ts` is a thousand lines that turn a RocketChat message into containers — threads,
quotes as embeds (ADR 0032), attachments fetched to blobs, reactions diffed pair-by-pair, titles,
dedupe, workflow triggers — and a second path into all of that, fed by a differently-shaped record,
is two implementations of the same job that will disagree within a month. It also has to re-solve
deletion and editing, which arrive as different frames.

**Let the frame name the room, and read that room.** Chosen. An event is reduced to a room id; the
mirror asks that one room what has changed since the mark it already holds — one request, through the
same writer, in the same per-server queue as a polled one. The socket decides _when_ to look and never
_what_ to write, so there is still exactly one piece of code that turns a message into a container.

The cost is one HTTP request per burst of activity in a room, which is what the poll spent anyway, on
rooms where nothing had happened.

### What replaces the poll

**Nothing: delete it.** Rejected. A socket is a thing that can be up while being wrong. A room renamed
while it was down and not spoken in since is a room whose title is stale for ever; a picture changed,
somebody's status, a room this account was removed from — none of those arrive as a message. And a
proxy that has stopped forwarding leaves a socket _open_ and silent, which to a mirror is
indistinguishable from a quiet afternoon.

**Keep it, and let a live socket skip it.** Chosen. The tick still runs every `ROCKETCHAT_POLL_MS`;
a server with a live socket is skipped, except every `ROCKETCHAT_FULL_PASS_MS` (fifteen minutes), when
it is read in full anyway. A server without a socket — misconfigured, refusing the login, on a network
that eats WebSockets — is polled exactly as it was before this ADR. That is what makes the change safe
to ship: realtime is an optimisation on top of a mirror that still works without it.

Two listings an hour instead of a hundred and twenty, and every message in the time a round trip takes.

### Missed events

DDP has no replay. Anything that happened while the socket was down is simply gone, so **every**
connection — including the first — is a gap, and each one begins by reconciling that server in full.
That is `onResumed`, and it is why the first connection replaces the pass the service used to make on
startup rather than adding to it.

## Decision

1. `service/ddp.ts` speaks the protocol: connect, `login` by resume, the three subscriptions, ping and
   pong, and a jittered reconnect loop that never gives up. It knows nothing about containers.
2. `service/realtime.ts` keeps one connection per `rocketchat-server` container, rebuilds one whose
   credential has changed, and coalesces a burst of events in one room into a single read (400 ms).
3. `ChatMirror.syncOneRoom(serverId, roomId, hints)` is the targeted read, serialized on the same
   per-server queue as everything else. A room with no `lastSync` is still not fetched — §7.7's rule
   holds however the news arrives — and an unread count that came in a frame is written straight
   through, guarded, because it is the one fact realtime knows without asking.
4. A room the tree has no container for is the one event that costs a full pass: which section it
   belongs under and what it is called are things only a listing knows.
5. `ROCKETCHAT_REALTIME=off` restores the previous behaviour exactly.

## Consequences

- A message posted upstream is a container here in well under a second — measured at **762 ms** end to
  end on 2026-08-26, against the dev RocketChat, with a 400 ms coalescing window inside it.
- An idle account costs an idle socket and two listings an hour, instead of a listing and a request per
  opened room every thirty seconds.
- Unread badges move as they move in RocketChat's own sidebar, and cost nothing: the count is in the
  frame.
- The socket is a new failure mode with an old fallback. A server that refuses the DDP login is logged
  and retried on backoff, and its mirror keeps running on the poll.
- **Mail is not this.** IMAP's equivalent is `IDLE`, which is a per-folder command on a per-connection
  socket rather than one stream per account, and the mail service's shape is different enough that
  nothing here transfers. It stays owed work.

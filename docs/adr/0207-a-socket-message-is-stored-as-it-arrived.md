# 0207 — A message off the socket is stored as it arrived

- **Status:** superseded by [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-21
- **Amends:** [ADR 0069](0069-a-socket-says-which-room-to-read.md) — a message frame is now written, not
  only a reason to read the room
- **Follows:** [ADR 0191](0191-an-incoming-message-does-not-wait-for-a-pass.md) — the queue and its lanes
  are unchanged; an import's catch-up gains a second trigger

## Context

ADR 0069 turned the socket into an alarm. A message frame carries the whole message, but the service
kept only its room id and asked RocketChat what had changed in that room (`chat.syncMessages`). The
reason was sound: storing from the frame looked like a second writer beside `mirror.ts`. The ADR put
the cost at "one HTTP request per burst of activity in a room", measured 762 ms end to end, and accepted it.

That cost was measured before the rate limit was understood. RocketChat allows about ten calls a minute
per REST endpoint (ADR 0154). Every realtime event in every room spent the same `chat.syncMessages`
budget as the full pass. The test server only started enforcing the limit on 2026-09-16, so no measurement
before that date could see it.

Two more delays sat on the same path:

- **The room was found by a walk.** Every event listed every section of the server and every room in each.
- **The text came after the event.** A message was created and then its text was written, in two
  requests. The change event went out between them, so a window reading the new message found an empty
  body and asked again two seconds later.

### What the frame is

Captured from RocketChat 8.8.1 on 2026-09-21. A post, a thread reply, an edit, a reaction and a delete
were each compared against what `chat.syncMessages` returned for the same messages:

- **The frame is the REST document.** Same fields, same nesting. The only difference is dates: Meteor
  sends `{"$date": 1789974557541}` where REST sends `"2026-09-21T07:09:17.541Z"`.
- **Edits, reactions and a parent's reply count** arrive on the same stream as the edited message.
- **A plain delete is not on the stream.** REST reports it in `deleted`. The socket reports it only on
  `stream-notify-room` `<rid>/deleteMessage`, a per-room subscription this service does not make.
- **A deleted message that has thread replies** stays, rewritten as `t: "rm"` with an empty `msg`, both on
  the socket and in REST's `updated`.

## Decision

1. **A message frame is written from its payload.** `ddp.ts` decodes EJSON dates (`fromEjson`).
   `rocketchat.ts`'s `toMessage`, the one reader of a message document, reads the payload
   (`messageFromFrame`). `mirror.ts`'s `writeRoom`, the loop `syncRoom` used to contain, writes it, in a
   `now` turn of the server's queue. There is still one piece of code that turns a message into a container.
   Only where the message comes from differs.
2. **The mark does not move for a frame.** `lastSync` means "everything before this has been read", and
   a socket cannot promise that: a frame can be lost on an open socket. The next read asks from the old
   mark, finds these messages already stored, and writes nothing for them.
3. **A burst is one turn, without a timer.** Frames for a room that arrive while its turn is waiting join
   that turn. Each message is kept as its last frame said.
4. **Room and subscription frames write what they say, and read only what nothing explains.** The unread
   count and the room's last activity are written as before, after the 400 ms coalescing window. A room
   frame costs a `chat.syncMessages` only when no message frame for that room arrived within a second of
   it. A new message sends both kinds, in either order. A deleted last message sends only the room frame,
   and that is the case that still needs the read. An unread count alone never does.
5. **A room's container is remembered** by upstream id. It is checked on the way out (same `channelId`,
   not trashed), and walked for again when the check fails.
6. **An import catches up on what the socket wrote.** Before this, an import collecting a room's pages
   caught up only when the room's mark had moved. Frames leave the mark alone, so the mirror now counts
   the socket's writes per room, and a changed count also triggers the catch-up. Without this, the
   import's discard removed a message the socket had just stored. The first end-to-end run against a real
   server found that.
7. **A container can be created with its text** (`content` on `POST /api/containers`, `document@1` types
   only). `ContainerService.create` writes the text before the change event goes out. The mirror creates
   every message this way. An edit writes its text before its config change, which is what an open
   conversation listens for.

## Consequences

- Measured on the dev stack against RocketChat 8.8.1, posting as a non-admin, A/B on one stack:

  |                                                       | before     | after      |
  | ----------------------------------------------------- | ---------- | ---------- |
  | one message, posted to stored with its text           | 580–800 ms | 180–420 ms |
  | nine messages from three people at once, the last one | 2.8 s      | 1.2 s      |

  Neither run met the REST limit. On a busy account the old path waits out the limit on top of this
  (up to a minute), and the new one makes no request at all.

- **A deletion is still only as fast as a room frame explains it.** Deleting a message that is not the
  room's last one sends no frame, so it waits for the next read: the full pass or an unexplained room
  frame. That is unchanged from ADR 0069.
- **A deleted thread parent (`t: "rm"`) is still shown with its old text.** The write loop skips every
  message with a `t` as a system notice, on both paths. This predates the ADR and is not fixed by it.
- **The server has to be released before the plugin service.** A server without `content` on its create
  schema drops the field silently, and every mirrored message would arrive blank.
- `ROCKETCHAT_REALTIME=off` still turns the socket off entirely, and with it all of the above.

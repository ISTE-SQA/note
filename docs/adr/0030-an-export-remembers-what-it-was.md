# 0030 — An export remembers what it was, so nothing has to travel with the message

- **Status:** superseded by [0025](0025-an-unsent-message-is-a-container.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-17

## Context

ADR 0025 settled what happens to a container put into a message: it cannot go as itself, so it is
**rendered and attached**, with a link beside it back to the thing. Two of those three parts are
right. The link is not.

The recipient is somebody on a chat server or at a mail address. They have no account here, quite
possibly have never heard of this product, and what arrived in their message is
`https://note.example/c/019ff718-…` under a picture. At best it is noise; at worst it reads as an
invitation to sign up for something to see the rest. The same applies to an appointment: an invitation
carried the event's URL on its own line, and the person being invited cannot open it.

The link was not decoration. It was load-bearing, and this is the part that had to be replaced rather
than deleted: it is what let the copy of the message **inside Note** still be the container. A message
is mirrored back from whatever it was sent through, and what comes back is the text that went out —
`!embed[019ff718-…]` cannot survive that round trip, but a URL can, and `nodes.ts` draws a `/c/<id>`
link as the container it names. Delete the link and the sender's own copy of their message becomes a
picture of a diagram and a file called `Architecture sketch.png`.

Three ways out were considered.

- **A marker in the text that is not a URL.** Anything the reader can see is something the recipient
  can also see, and anything they cannot is something the far end is free to strip. RocketChat rewrites
  message text; so does every mail client that has ever quoted a reply.
- **A record on the message container.** The chat plugin knows what it sent and could write it onto
  the mirrored message afterwards. But the mirror owns that container's config and rewrites it
  wholesale on the next change (a reaction, an edit), so the note would have to be defended against the
  mirror for ever — and the mail side has no equivalent moment at all.
- **The bytes themselves.** Blobs in this product are content-addressed and deduplicated by digest
  (ADR 0005). The picture that comes back through the mirror is byte-for-byte the one that went out, so
  it is _the same blob row_, now referenced a second time by the attachment. And that row already
  carries the `export` reference the render service wrote when it made it (`ExportService.complete`).

The third is not a mechanism that had to be built. It is a fact that was already true and unread.

## Decision

**An export knows which container it is an export of, and a reader may ask.**
`GET /api/blobs/:id/source` answers with that container, or with `null`. Both permission questions are
asked through the one guard: may you read this blob through the container you are holding it by, and
may you read the container it came from. A source the caller may not see answers `null`, which is the
same answer as "not an export" — a reader that could tell those apart would learn that a container
they cannot see exists.

**Therefore nothing about this instance travels with a message.** `exportEmbeds` puts the picture in
the attachment and leaves _nothing_ in the text where the embed was; a reference — which is a link by
definition (ADR 0012) — becomes the container's title as plain words. An invitation is the appointment
in a sentence and the `.ics` beside it, and no more.

**And the copy in here is still the container.** The chat and mail readers ask `exportSources` about
each attachment and draw what they get back, leaving out the file pill for it: the sender sees their
diagram, live; the recipient got the picture. An invitation needs none of this — an `.ics` already
names its event in the `UID` (ADR 0029) — which is the shape of the same idea a standard got to first.

## Consequences

- The rule degrades in exactly the right direction. A recipient inside this instance who may read the
  container sees the container; one who may not sees the picture that was sent to them, which is what
  they were sent. No branch in the reader says so — it is the ACL answering.
- It survives things a marker could not: a mirror rewriting the message text, a client stripping
  markup, the message being edited, the container being renamed.
- It depends on the far end returning the same bytes. A chat server or mail store that re-encodes an
  attachment breaks the link between the two references, and the reader falls back to showing the file.
  That is a silent degradation to the previous behaviour, not a failure.
- `blob_reference` rows are now read for meaning rather than only counted for the collector. The
  `export` role is load-bearing: whatever writes one is claiming provenance.
- A container link written _before_ this — or by a person, deliberately — still renders as the
  container, because that rule is a good one on its own. What changed is that nothing generates one on
  the way out, and a link whose container has gone falls back to being a link (`EmbedHost`).

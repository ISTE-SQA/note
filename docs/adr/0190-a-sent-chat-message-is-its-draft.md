# 0190 — A sent chat message is its draft, shown at once and as written

- **Status:** superseded by [0025](0025-an-unsent-message-is-a-container.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16
- **Follows:** [ADR 0025](0025-an-unsent-message-is-a-container.md),
  [ADR 0043](0043-an-unsendable-message-waits.md)

## Context

Two reports about sending a RocketChat message with a table in it:

- **After sending, Note showed the translation, not the message.** RocketChat cannot hold a table
  container, so the composer renders every embed to a file and uploads it. The mirror then read the
  message back from RocketChat and stored exactly that: the text in RocketChat's dialect, with the table
  as a file attachment. Each attachment after the first is a RocketChat message of its own, so a
  message with two tables came back as two or three entries. What was written was gone from Note.
- **Nothing appeared until everything was done.** Send kept the box busy while each embed was rendered
  by the render service, uploaded and posted, and cleared it only at the end. For a table that took
  seconds, with nothing in the conversation to show anything had happened. The same code needs the
  server before the send can start at all, so the desktop app's queue for offline sends
  ([ADR 0043](0043-an-unsendable-message-waits.md)) never got a message with an embed in it.

## Decision

**The draft is the message from the moment Send is pressed. Once RocketChat has the message, the
service turns the mirrored message into what was written.**

1. **Send is instant.** The composer writes `sending: { at, state }` onto the draft container, puts the
   draft in a per-window store (`src/lib/outgoing.ts`) and opens a fresh draft. The conversation draws
   each sending draft under the transcript as a message row with "Sending…" beside it. The rendering,
   uploading and RPC run behind that row (`deliver`).
2. **The state lives on the draft**, not in a window. So a reload, a second window or a window opened
   later all draw the same row. `state` is `sending`, `queued` (the desktop app holds it) or `failed`
   (with the error, and whether the network was the cause). A failed row offers **Retry** and **Edit**,
   which puts it back in the box. A `sending` row that no window is running, older than a minute, with
   nothing posted yet, is drawn as failed so it can be retried. A failure caused by the network is
   retried when the network returns.
3. **The service adopts the draft** (`sendDraft` in `service/main.ts`). After posting, it writes the
   upstream message ids onto the draft _before_ the read-back. The conversation hides mirrored messages
   with those ids, so the translation never shows beside the row. Then, on the message the mirror
   created for the first id, it:
   - writes the draft's text as the body;
   - moves the draft's children (the table) under it;
   - deletes the exported pictures, and the extra messages created by further uploads;
   - records `written`, `sent` (the translated text) and `alsoMessageIds` in its config;
   - deletes the draft. Deleting the draft is what removes the pending row.
4. **Sending is once per draft.** The service lets only one delivery per draft run at a time. A draft
   that is already gone answers "sent". A draft that already has upstream ids is only adopted, never
   posted again. The browser merges its state writes over the draft's current config, so recording a
   failure cannot erase the ids.
5. **The mirror keeps what was written.** A later pass (a reaction, for example) keeps `written` and
   `hasFile: false`. An absorbed upload id maps to the message that absorbed it, so it is never stored
   as a message again. An upstream edit replaces the words, unless RocketChat's text still equals `sent`:
   an edit made from Note updates `written` and `sent` before the read-back. A full import sets aside
   each written message and its children, then puts them back.

A correction (↑) of a written message sends RocketChat the words only: an embedded message becomes a
quote, a reference becomes its title, an embed is dropped because its picture is already in the room.
It also sends the as-written body, which the service stores.

## Consequences

- **What Note shows is what was written:** a table container, not a PNG under a paragraph. RocketChat
  still receives the translation, as before.
- **A table can now live under a `rocketchat-message`.** The message type's `contains` and the table's
  `creatableIn` both name the other, because the move needs both halves of the containment rule.
- **Adopted messages keep extra config** (`written`, `sent`, `alsoMessageIds`). These keys are what
  every later pass and every import has to preserve. The mirror tests cover each rule, and each test
  fails without its rule.
- **An edit made in RocketChat's own client wins**, silently, as for every mirror (D3). The table stays
  a child of the message but is no longer in its body.
- **Offline is only partly covered.** A plain-text message goes into the desktop app's queue and shows
  "Waiting to send". A message with an embed still needs the render service first, so offline it shows
  "Not sent" and is retried when the network returns. It is not sent by the desktop app with no window
  open.
- **Not changed:** a send with no draft (other callers of the `send` action) works as before.

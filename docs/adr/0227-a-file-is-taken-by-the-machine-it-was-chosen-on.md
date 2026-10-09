# 0227 — A file is taken by the machine it was chosen on, and delivered from there

- **Status:** accepted
- **Date:** 2026-10-09
- **Related:** [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md), [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md), [0226](0226-a-video-streams-by-range-and-keeps-a-still-beside-it.md)

## Context

Reported on 2026-10-09: "when I insert an image, it shows uploading for a while, then it flickers
between two sizes for 2s until the actual one shows. On desktop/android, this is not acceptable — the
image should 'upload' near instant to the local stuff, and then sync from there (of course sending via
RC is only possible when it finally uploaded). The same should go for all the other file upload
functionality."

Two faults, measured in a browser against the dev stack (`.measure/upload-flicker.mjs`, a 1600×900
picture pasted into a page, every size the landing spot took frame by frame):

- **The flicker was four different boxes, not a slow one.** The stand-in drawn while uploading was a
  faded thumbnail capped at 24rem × 16rem (455×241). The embed that replaced it was first the shell's
  loading card — a grey bar 56px tall across the page, because the card's shape is looked up
  asynchronously — then 16px: the file's view held the picture's space open with a box of
  `width: 100%` inside a card that is `fit-content` (`embedSize: "natural"`), which is a box of no width
  and so no height. Then the view asked the server for the blob's row and **downloaded the bytes it had
  just uploaded**, and only then drew the picture at 839×472. On a phone each step is a round trip.
- **The desktop and Android apps uploaded exactly as a browser does.** `POST /api/blobs` and the
  `PUT` of the bytes were forwarded through the local origin to the server, synchronously, so the
  picture was "uploading" for as long as the network took to carry it — and with no network it could
  not be pasted at all (`blobCreate` and `blobContentSet` were `server` in `store/offline.ts`).

The second has a constraint the first does not. Whatever needs the server to hold the bytes — a chat
message carrying the picture, a mail with it attached, a render of the container it is in — is done
by a service **on the server**, reading the blob there. Making the upload local must not let any of
those go first.

## Options

- **Keep the upload synchronous and only fix the drawing.** Fixes the flicker and leaves the apps as
  slow as a browser and unable to take a file offline. Rejected: that is half the report.
- **A pending-upload flag that every caller checks before acting on a blob** ("is it on the server
  yet?"). Rejected: it puts the knowledge in every plugin that sends anything, and with no server the
  answer is "wait", which a caller can only express by inventing a queue of its own.
- **The server waits for a blob that is still pending.** Rejected: an app that went offline after
  queuing the upload leaves the service holding a request open for hours.
- **The app keeps the bytes, answers at once, delivers from its outbox, and holds any call that names
  the blob until the blob is delivered** — chosen. The outbox already orders and survives; a call
  queued behind an upload goes after it by construction.

## Decision

### The bytes are taken by the app

In the desktop and Android core (`packages/desktop/src/store/uploads.ts`, `LocalOrigin.takeUpload`),
for an installation that keeps a copy:

- **The ticket** (`POST /api/blobs`) is asked of the server when there is one — the server decides
  quota and access and should be the one to refuse, and its id is valid on every server version. With
  no server the id is decided **here** and the ticket call is queued carrying it.
- **The bytes** (`PUT /api/blobs/:id/content`) are never forwarded. They are hashed, written into the
  copy under the URL they are read back from (`/api/blobs/<id>/content?containerId=<id>`, which the
  copy already serves ahead of the network because a blob's bytes never change), the blob's row is
  written beside them, and the `PUT` goes into the outbox with a **stored body**: the outbox item names
  where in the copy the bytes are, not the bytes. The window has its answer at once; the courier
  delivers when it can, with a deadline proportional to the size.
- Until delivered, the blob's row, its source and its bytes (ranged, or as a download) are answered
  from the copy (`answerWaitingUpload`) — the server answers 404 for a blob whose bytes have not
  arrived. The copy's size limit does not evict those bytes (`LocalStore.keepWhile`): like a document's
  offline edits, they exist nowhere else.

`BlobApi.upload` therefore resolves once the bytes are **held** — verified by the platform in a
browser (`status: "ready"`), kept by the machine in the apps (`status: "pending"`). The id is final
either way. Every upload in the product goes through it — a picture or video pasted or dropped into a
page or a chat composer, a file dropped on the sidebar or shared to the Android app (`file.create`), a
file container's drop zone, a mail attachment and a mail's large HTML body, a drawing's images, a
video's still ([0226](0226-a-video-streams-by-range-and-keeps-a-still-beside-it.md)) — so all of them
are local-first without any of them changing.

### A call that acts on the bytes goes after them

A **pointer** may go ahead of its bytes: a container's config naming the blob is a row, and another
device that reads it early sees a file still on its way (the file view asks for the row again when the
container moves, which the platform does when the bytes arrive). An **action on the bytes** may not:

- A plugin call (`POST /api/plugins/:id/rpc`) whose body names a waiting upload — by its blob id or by
  the container it was stored through, which is how a chat send (`attachments[].blobId`) and a mail
  send (`attachmentIds`, `htmlBlobId`) name them — first asks the courier to deliver it, and is
  forwarded once it is gone. If it cannot go (no server), the call takes the offline path it always
  had: a deferrable send is queued, and the outbox's order puts it behind the upload; anything else is
  told it needs the server.
- A render of a container (`POST /api/containers/:id/export`) and a change to a waiting blob's flag
  (`PATCH /api/blobs/:id`) get one delivery attempt in front of them.

Plugins name the blob in the call; nothing waits by hand.

### The platform honours a name the client chose

`CreateUploadRequest.id` is optional. For bytes the instance has never had, the row is created under
that id. For bytes it already holds under another id the name becomes a row in `blob_alias`, resolved
at every public door of `BlobService` (`canonical`) — the same idea as a client-chosen container id
([0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md)), with the difference that blobs are
deduplicated by digest, so the id cannot always be the row's. An id that names different bytes is
refused (409). An alias grants nothing: reading still needs a verified reference, which only the bytes
earn. The ticket's upload URL names the id the caller asked by.

### The picture is drawn at its final size from the first frame

- **The stand-in** is a block widget on the line the embed will be written on, drawn as the picture
  embed will be — its own width capped at the column's, the embed's padding, the caption laid over it
  rather than under it (`UploadingWidget`, `.cm-note-uploading`). A video gets the same, as a muted
  `<video>`.
- **The card that replaces it is primed** (`primeEmbed`): its height is held open at the stand-in's
  while the file's view mounts, and the shape the shell will give it (no card, natural size, aspect
  kept) is set before the shell has looked it up, so the grey loading card is never drawn.
- **The stand-in is released in the same task the embed is written**, not moved under it: CodeMirror
  reused the card's element across those updates while destroying the widget that had mounted the
  container into it, which left a card mounted to nothing.
- **A copy of the stand-in's picture is laid over the new card** until the card's own picture has
  pixels (or 1.5 s), so the frames in which the file's view mounts and decodes are not a blink.
- **The file view holds the picture's own size in pixels**, capped at what it is offered, for the box
  it draws while the row is on its way and for the `<img>` before it has decoded — never `100%` of a
  `fit-content` card.
- **The shell keeps what this tab just uploaded** (`recentUploads` in `lib/blobs.ts`): the row and the
  file, through the container it was uploaded into, for five minutes and at most 64 MB. The file view's
  `get` and `bytes` for a fresh paste are answered from it, so the picture is drawn in the frame its
  view mounts instead of after two round trips and a download of what was just sent. This is the part
  that also helps a browser, where the upload itself still takes the network's time.

## Consequences

- In the apps a pasted picture is on screen at its final size at once and is never resized; it is
  readable, offline and after a restart, before the server has it. Measured through the real core in
  front of the dev server (`.measure/desktop-upload.mts`): the stand-in was up for ~0.4 s online (the
  container create, the ticket and the config write, each a round trip) and ~0.1 s offline, and the
  four queued calls went out in order when the network came back.
- In a browser the upload still takes the network's time, but the picture holds one size and one
  place from paste to final (`.measure/upload-flicker.mjs`).
- A send with an attachment made just after the attachment waits for its upload — "Sending…" for as
  long as the file takes. That is the honest duration of a send that needs the server to have the file.
- **Two halves, released separately.** The id and alias are a **server** change (migration
  `0012_blob_alias`); the local upload, the ordering and the copy's answers are in
  `packages/desktop/src`, and reach nobody until a new installer and APK are built; the drawing and
  `recentUploads` are in the shell and plugins, fetched by every app on its next launch. An app with
  the new core against a server without the migration still works online — the ticket comes from the
  server — and a file taken **offline** is then refused when delivered, because an old server ignores
  the id: the outbox shows it as failed.
- An installation that keeps no copy (the "nothing" setting) uploads as a browser does.
- A file whose container is deleted before its bytes are delivered fails in the outbox (404) and is
  shown there; nothing removes it automatically.

## History

- 2026-10-09 — Written with the change it describes.

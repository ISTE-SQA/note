# 0226 — A video is a file that streams by range, and keeps a still of itself beside it

- **Status:** accepted
- **Date:** 2026-10-09
- **Related:** [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md), [0221](0221-a-dropped-file-becomes-the-type-that-can-read-it.md)

## Context

A picture dropped, pasted or uploaded into a page becomes a `file` container embedded where it
landed, drawn without a card at its own size and resized by its handles (`embedShape`). A video took
the same path and arrived as a typed card with a download button — in a page and in the file's own
pane alike. Reported as "document and file are missing video capabilities".

Three things make a video unlike a picture, and each one narrowed the design:

- **Size.** A picture is read whole through `ctx.blobs.bytes` and shown from an object URL, so that a
  revoked permission stops the next render. A video read that way is hundreds of megabytes in the
  tab before its first frame.
- **Seeking is a protocol.** Chromium seeks a `<video>` by asking for `Range: bytes=N-`, and finds an
  MP4's index by asking for its tail. The server passed `Range` through (ADR 0005); the desktop and
  Android origin answered every file it held whole, with a 200, so a video held on the device could
  not be seeked past what had arrived.
- **Nothing to show until it plays.** A `<video>` draws nothing until part of the file is decoded,
  the Android WebView draws a grey play button there instead, and the render service — which holds a
  render token, not the media cookie — cannot fetch the film at all.

## Options

- **A `video` container type of its own.** Rejected: everything else about a video is a file — the
  upload, the safety gate, the download, the mail attachment, the export as itself — and a second
  type would restate all of it for a different viewer.
- **Markdown `![](clip.mp4)` in the page.** Rejected for the reason pictures are not done that way
  either: the bytes have to be a blob with an ACL, which a URL in text is not.
- **Read the video whole into an object URL, like a picture.** Rejected for size, above.
- **Stream it from `ctx.blobs.contentUrl`, the still taken at upload and kept as a second blob** —
  chosen.

## Decision

**A video is a `file` container the file plugin draws with the browser's player**: `<video controls
preload="metadata" playsinline>`, never autoplay. It is recognised by a `video/*` type, or by its
extension when the type is empty or `application/octet-stream` (`isVideo`). `embedShape` answers for a
video exactly as for a picture — no card, natural size, aspect kept — so the editor's grips, the
selection ring and `{width=…}` work unchanged. A video is drawn without the
unsafe gate wherever it is drawn — in its own pane, where opening it is the asking, as for a picture,
and embedded in a page or a message too, because its play button is the asking. An embedded video
nobody vouched for is drawn with `preload="none"` and no still, so its player reads nothing of it until
that button is pressed (`lib/gate.ts`). A video the browser cannot decode falls back to the card with
a download.

**The player streams from the platform's own URL.** `ctx.blobs.contentUrl` is authenticated by the
media cookie in a browser and by the bearer the origin holds in the desktop and Android apps, and the
platform checks the ACL on every range request. **The local origin answers `Range`** for a blob it
holds (`packages/desktop/src/byte-range.ts`), with the parse the server uses for compressed objects:
206 with `content-range`, 416 past the end, the whole file for a header it does not interpret.

**A still is taken when the file is uploaded**, by the browser that has it in hand (`video.ts`): the
frame a tenth of the way in and never past a second, at most 1280 pixels on its long side, as a JPEG.
It is uploaded with the same `ctx.blobs.upload` as the video, under the role `poster`, and named by
`posterBlobId` in the config beside the video's `width` and `height`. The viewer reads it as a picture
(object URL) for `poster`; the export draws it instead of the film. Measuring never fails an upload:
a video the browser cannot read has no size and no still.

The shell's CSP gains `media-src 'self' blob:`, for the measuring and for the faded preview the editor
draws where an uploading video will land. The Android window implements the WebView's full-screen
callbacks and a transparent default poster, which a page cannot do for itself.

## Consequences

- A video embedded in a page, quoted in a message or opened on its own plays and seeks on the web,
  in the desktop app and on Android — the last two only from the installer and APK that carry
  `byte-range.ts` and the full-screen callbacks; older apps play from the start and cannot seek
  content they hold locally.
- Videos uploaded before this have no still and no size: they are drawn at the player's default size
  until their header arrives, and export as the card.
- A document's export names its embeds and mounts none, so a video there is named, as a picture is.
- An image OCR sidecar, where configured, reads the still, so words on a video's opening frame are
  searchable under the file.

## History

- 2026-10-09 — Written with the change it describes.
- 2026-10-10 — The unsafe gate no longer applies to a video embedded in a page or a message
  (reported: "videos are not properly embedded in documents, I want to be able to play these inline").
  Embedded, an unvouched video was the panel with "Show it anyway" rather than a player, and the flag
  belongs to the bytes, so a clip a chat or a mail had mirrored first stayed that panel when it was
  pasted into a page. Its play button is the asking, and `preload="none"` without the still keeps the
  player from reading any of it before then.

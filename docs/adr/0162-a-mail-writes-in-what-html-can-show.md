# 0162 — A mail writes in what HTML can show

- **Status:** superseded by [0025](0025-an-unsent-message-is-a-container.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-15
- **Amends:** [0114](0114-an-export-is-a-mime-type-the-type-offers.md) (an embed in a mail is no longer
  always an export), [0025](0025-an-unsent-message-is-a-container.md) (an embed no longer always leaves
  as a file)

## Context

A test mail with every kind of formatting in it needed the render service to send. Everything in it was
markdown except the table, and the table was an embed: the document editor has no markdown tables, on
purpose (`table/src/lib/model.ts`), so a table in a document is always a `table` container.

On send, `exportEmbeds` took every embed out of the body and exported it. A table offers nothing of its
own, so the default won: a headless Chromium opened an export page, drew the grid and printed a **PDF**,
which went at the bottom of the mail. A pasted screenshot was no better: a `file` offers its own bytes,
but that offer is still a job on the export page — Chromium started to read a blob the platform already
stored — and the picture arrived as an attachment rather than where it had been pasted.

Both are things an HTML mail body has natively. The pipeline had one answer, "export and attach", and it
was the wrong one here — the same shape ADR 0114 fixed for events and files, one level up.

## Decision

**A container type may write itself into a message body; a composer that can carry HTML asks.**

```ts
toMessage?(ctx: ContainerContext): Promise<MessagePart | undefined>;   // ContainerTypeImpl
messagePartFor(containerId: string): Promise<MessagePart | undefined>; // ctx.exports
interface MessagePart { html: string; text: string; files?: { cid; blobId; filename; contentType }[] }
```

- **`exportEmbeds({ inline: true })`** asks each embed's type first. A part is written into an HTML body
  built by `astToHtml` at the embed's own node (a new `embed` option, so there is still one markdown→HTML
  projection); its `text` stands in the plain-text body; its `files` are copied under the draft and
  reported with their `cid`. Anything that answers `undefined` — or cannot be asked — is exported and
  attached exactly as before.
- **A table** answers from `readGrid`: a `<table>` with a `thead` for the header row, column shares as a
  `colgroup`, inline styles only, cell text escaped and newlines as `<br>`. Always, when it can be asked.
- **A file** answers only for `image/png`, `image/jpeg`, `image/gif` and `image/webp`: an
  `<img src="cid:…">` with `max-width:100%` and a `width` capped at 640 for Outlook. An SVG can carry
  script and half the clients refuse one; everything else is not a picture. Those attach as themselves.
- **A format chosen on the card wins.** `{export=…}` is a request for a file, so that embed is not asked.
- **Mail asks; RocketChat does not.** A room draws neither an HTML table nor a `cid:` image, so the chat
  composer passes no `inline` and nothing about chat changed. The mail service takes `html` and an
  `inline` list of `{id, cid}` beside `attachmentIds`; the inline files go through `mayAttach` like any
  attachment, and nodemailer puts parts with a `cid` in a `multipart/related`.

Neither the mail plugin nor `exportEmbeds` knows what a table or a picture is. That is ADR 0114's test,
and it still passes.

## Consequences

- A mail with tables and screenshots in it sends with no export job at all, so it sends when the render
  service is down, and in milliseconds rather than a browser launch per embed.
- **This runs in the sending tab, not on the export page.** D13's reason for the export page — an export
  must work with nobody watching — is about exports, and this is not one: only the two composers call
  `exportEmbeds`, and both have a person pressing Send. A workflow that mails a report one day would have
  to decide whether it wants this, and would need a server-side way to ask a type for its part.
- A `{width=…}` on an embedded picture is not carried into the `<img>`; the picture is at most the reading
  pane's width. Carrying it would be a percentage of a box the recipient's client decides.
- Other types can join by implementing `toMessage` — a citation as a formatted reference is the obvious
  next one — without either composer changing.

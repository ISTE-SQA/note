# 0025 — An unsent message is a container, and it leaves as what the far end can hold

- **Status:** accepted
- **Date:** 2026-08-15
- **Revised:** 2026-09-16
- **Absorbs:** 0030, 0162, 0190
- **Related:** [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), [0164](0164-drafts-and-deletion-reach-the-server.md), [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md), [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)

## Context

Mail and chat compose kept what you had typed in view state — a string scoped to one pane of one tab.
Closing the tab threw the reply away, and three things turned out to be the same missing noun: a draft
could not hold a container (an embed needs an id to hang its rendered copy off), could not be seen or
searched, and could not be written by the agent — `Note.md` §8 lets the agent _draft_ mail and chat and
never send, and the only thing the agent can create is a container.

Then a message leaves for somebody with no account here. A container cannot go as itself; the far end
holds text, HTML, files. And whatever the sender wrote has to survive the round trip back through the
mirror, which returns what the far end holds — not `!embed[…]`.

## Decision

### 1. A draft is a container

`mail-draft` under the conversation it answers (or in the account's drafts folder, [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)),
`rocketchat-draft` under the channel. Both are `crdt: { schema: "document@1" }`, so **the composer is the
document editor bound to the draft's own document**: `/embed`, `/reference`, drops from the sidebar, live
card previews. The container commands and drop handler live in `@note/editor-document`
(`editor/containers.ts`), shared.

- **The agent may draft and never send.** Both draft types are `offered`, so `create_container` makes
  one and `edit_container` writes its body. There is no send tool and no send capability; mail's `send`,
  chat's send and `contacts.sendInvitation` are pushes a person presses ([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)).
- **Nothing exists until somebody engages.** A mail draft is made by pressing Reply or Write. The chat
  box is inert until focused, and an empty chat draft is removed when the room closes. After a chat
  send a fresh draft is made at once, so Enter-and-keep-typing is unchanged.
- **A draft is a real container with real permissions**: somebody with `view` on a folder sees that a
  reply is being written in it.
- Mail drafts are also kept in the server's `\Drafts` mailbox ([0164](0164-drafts-and-deletion-reach-the-server.md)).

### 2. Nothing about this instance travels with a message

`exportEmbeds` (`@note/editor-document`, `editor/outbound.ts`, shared by both composers) turns the body
into what goes out:

- **An embed leaves as its file and nothing else** — exported in a format the type offers
  ([0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md)) and attached — **or, where the composer carries HTML, written into the body** (§3).
  No link back to this instance is left beside it: to a recipient with no account, `https://note…/c/…`
  under a picture is noise, or an invitation to sign up.
- **A reference leaves as the container's title in plain words** — except a reference to a `file`,
  which is the file being handed over: it is exported and attached exactly as an embedded file is, and
  its name stays in the text only where it is a word in a sentence (`exportEmbeds`).
- **Widths do not travel**: the outbound text is stripped of `{width=…}` (`stripWidths`,
  [0001](0001-a-document-is-markdown-source-in-one-dialect.md)).
- **An embedded chat message leaves as RocketChat's quote link** (`asQuotes` in
  `plugins/rocketchat/src/lib/outgoing.ts`), before the embeds are exported; an edit of a sent message
  goes through the same function ([0032](0032-somebody-elses-quote-is-our-embed.md)).
- **An invitation is the appointment in a sentence and the `.ics`** beside it; the `.ics` already names
  its event in its `UID`.

**The copy in here is still the container.** Blobs are content-addressed ([0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)), so the
picture that comes back through the mirror is the same blob row, and that row already carries the
`export` reference the render wrote. `GET /api/blobs/:id/source` answers with the container a blob is an
export of, or `null`; the chat and mail readers ask about each attachment (`exportSources`) and draw the
live container in place of the file pill. Both permission questions go through one guard — may you read
the blob through the container you hold it by, and may you read its source — and **a source you may not
see answers `null`**, the same as "not an export", so the answer cannot reveal that it exists.

Rejected: a marker in the text (the far end is free to strip or rewrite anything, and a visible one is
visible to the recipient) and a record on the mirrored message (the mirror owns and rewrites that
config; mail has no such moment).

### 3. A mail writes in what HTML can show

```ts
toMessage?(ctx): Promise<MessagePart | undefined>;          // ContainerTypeImpl
messagePartFor(containerId): Promise<MessagePart | undefined>; // ctx.exports
interface MessagePart { html: string; text: string; files?: { cid; blobId; filename; contentType }[] }
```

`exportEmbeds({ inline: true })` asks each embed's type first. A part is written into the HTML body
built by `astToHtml` at the embed's own node (one markdown→HTML projection); its `text` stands in the
plain-text body; its `files` are copied under the draft with their `cid`. `undefined`, or a type that
cannot be asked, is exported and attached as before.

- **A table** answers from `readGrid`: a `<table>` with `thead`, a `colgroup` for column shares, inline
  styles only, cell text escaped.
- **A file** answers only for PNG, JPEG, GIF and WebP: `<img src="cid:…">`, `max-width:100%`, `width`
  capped at 640 for Outlook. An SVG can carry script and half the clients refuse one.
- **A format chosen on the card (`{export=…}`) wins**; that embed is not asked.
- **Mail asks; RocketChat does not** — a room draws neither an HTML table nor a `cid:` image. Inline
  files go through `mayAttach` like any attachment, and nodemailer puts them in `multipart/related`.

A part's `html` is passed through an allowlist sanitiser at the splice: the contract is prose, and a
plugin's markup must not reach a sent mail unchecked. Neither the mail plugin nor `exportEmbeds` knows
what a table or a picture is. **This runs in the
sending tab, not on the export page**: only the two composers call it, and both have a person pressing
Send.

### 4. Sending mail files an exact copy

The mail service composes MIME **once**, with its own `Message-ID`, and hands the same bytes to SMTP and
to `APPEND` on `\Sent` with `\Seen` (`service/imap.ts`). A second composition would be a second
`Message-ID` — a copy resembling the sent mail rather than being it. **A refused `APPEND` is logged, not
raised**: the mail was delivered, and saying otherwise invites a second send. The sent draft is deleted,
here and from the server's drafts mailbox; the record is the copy in `Sent`.

**The service sends it, as it sends a chat message (§5)** (`mail/service/courier.ts`, 2026-11-06). The
composer prepares — the quote, the body's HTML, the embeds exported to files under the draft — and makes
one `send` call. The service checks everything that decides whether the mail _may_ go (the draft is in
the account, each attachment is the sender's, a stored body is this draft's), records the request on the
draft sealed as in §5.4 (a body over 32 KB is stored as a file under the draft rather than in the
config), and answers. Submitting, retrying and the tidying are its own from then on, and a sweep picks up
what a restart interrupted. The composer is locked while the service holds the mail ("Sending", or "Not
sent yet, trying again" with **Stop**), the Drafts listing says "Sending" or "Not sent", and a refusal
leaves an editable draft with the reason and **Send again**.

SMTP has no "did you get this one?", so a mail is tried again only when it **certainly did not go**: a
4xx reply, or a connection that never got as far as speaking — the dial, the greeting or the TLS
handshake timing out or being refused. A connection that broke once open is never retried, because
nodemailer reports a socket error the same way before `MAIL FROM` and after the final `.`; it is said
as "it may have gone, look in Sent". The `Message-ID` is chosen at acceptance and kept by every attempt.
The draft is marked `sent` the moment SMTP has taken the mail, before the copy is filed and before the
draft is deleted, so a crash after submission leaves a draft over rather than sending a second mail; a
window writing an older copy of the draft back over that mark is caught by the process's own memory of
what it submitted. **Stop** ends an attempt still reaching the server by closing its socket, which
before the body's final `.` delivers nothing.

### 5. A sent chat message is its draft, shown at once and as written

RocketChat cannot hold a table, so it is sent a translation — its dialect, every embed as an uploaded
picture, each upload after the first a message of its own. The mirror would read that translation back
and replace what was written.

1. **Send is instant.** The box empties at once and the conversation draws the draft under the
   transcript with "Sending…".
2. **The window prepares; the service sends** (`service/courier.ts`, 2026-11-06). The window translates
   the text, renders and stores the embeds' pictures, and makes one `send` call, which the service
   answers as soon as it has recorded the request on the draft. Posting, retrying and the hand-over are
   the service's from then on, whether or not any window is still open, and a sweep at startup and every
   minute picks up whatever a restart interrupted. A window closed while still _preparing_ has asked
   for nothing, and its draft is a draft again. There is no state in which a send belongs to a window,
   so there is no "this window stopped before it was sent".
3. **The state lives on the draft and the service writes it.** `state` is `sending`, `queued` (the
   desktop app holds the request, [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md))
   or `failed`. A failure that passes (the network, RocketChat down or rate-limiting, an expired
   session) keeps `sending` with `error` and `retryAt`, drawn as "Not sent yet, trying again", and is
   retried with backoff (5 s up to every 15 min). A refusal is `failed`, with **Retry**, **Edit** (back
   into the box, which also stops the courier) and **Delete**. A window writes the state only for a
   request it could not even make, and never over one the service accepted.
4. **Sealed, once, and resumable.** The agent can write a draft's config, so a request is accepted only
   through the `send` action (a person's push) and recorded with an HMAC under the service's secret. The
   sweep delivers only requests whose seal verifies. A plain message is posted under an id derived from
   the draft; when a post fails, RocketChat is asked whether that id exists before anything is called a
   failure, so a lost answer or a second request for the same draft is never a second message. Uploads
   cannot carry an id, and RocketChat posts a second confirmation of one stored file twice (measured on
   8.9.0), so each upload's file id is recorded once stored (`stored`); a retry looks for a message
   carrying that file (`chat.syncMessages`) before confirming it, and resumes after the last posted
   upload. After posting,
   the service writes the upstream ids onto the draft _before_ the read-back, so the conversation hides
   the translation. Then, on the message the mirror made for the first id, it moves the draft's children
   (the table) under it, writes the draft's text as the body, records `written`, `sent` and
   `alsoMessageIds`, deletes the exported pictures and the extra upload messages, and deletes the draft,
   which removes the pending row. The sweep finishes a hand-over the mirror was too slow for.
5. **The mirror keeps what was written.** Later passes keep `written` and `hasFile: false`; an absorbed
   upload id maps to the message that absorbed it; an upstream edit replaces the words unless RocketChat's
   text still equals `sent`; a full import sets written messages and their children aside and puts them
   back. A correction (↑) sends RocketChat the words only and stores the as-written body.

`rocketchat-message` and `table` name each other in `contains`/`creatableIn`, because the move needs
both halves of the containment rule.

## Consequences

- A reply survives everything, is in the tree with a "Draft" badge, is searchable, and can carry a
  table or a diagram. The agent can draft.
- Writing a message creates a row; a chat room clicked into and abandoned writes and deletes one.
- The export link degrades the right way with no branch saying so: a reader here who may see the source
  sees the live container; one who may not sees the picture they were sent. It survives the far end
  rewriting text, a client stripping markup, an edit, a rename. It depends on the far end returning the
  same bytes; a store that re-encodes attachments falls back silently to showing the file.
- `blob_reference` rows are read for meaning now: whatever writes an `export` reference claims
  provenance.
- A container link written by a person still renders as the container; nothing generates one on the
  way out.
- A mail with tables and screenshots sends with no export job — when the render service is down, and
  in milliseconds. A `{width=…}` on a picture is not carried into the `<img>`. A workflow that one day
  mails a report would need a server-side way to ask a type for its part.
- Mail sent from a window closed while it was still _preparing_ was never asked for; the draft stays a
  draft. Once the service has it, no window is needed.
- A mail whose connection broke once open is reported as "may have gone" and left to the person, never
  retried; a Stop that lands in the milliseconds between the server taking the final `.` and its answer
  arriving stops nothing.
- Chat shows a table container, not a PNG; RocketChat still receives the translation. An edit in
  RocketChat's own client wins silently (D3), leaving the table a child but not in the body.
- Offline chat is only partly covered: plain text queues in the desktop app ("Waiting to send"); a
  message with an embed needs the render service to prepare it, shows "Not sent" and is prepared again
  when the network returns. Once a request has reached the service, no window is needed for anything.
  Adoption runs outside the mirror's queue, so one landing during an import's writing turn can still
  race it.
- A stored upload is found by its file id among the room's changes from a minute before it was stored,
  a page of 100; a room with more traffic than that in those minutes could hide it and post it twice.

## History

- 2026-08-15 — A draft is a `document@1` container; embeds exported and attached with a link back;
  answering a lone mail promoted it into a thread (was ADR 0025).
- 2026-08-17 — The link is dropped; an export remembers its source and the readers ask
  `/api/blobs/:id/source` (was ADR 0030).
- 2026-08-29 — Mail is a conversation from the first message; the promotion on reply is gone (see
  [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)).
- 2026-09-15 — A type may write itself into an HTML mail body (`toMessage`) (was ADR 0162).
- 2026-09-16 — A sent chat message is its draft: instant send with state on the draft, and adoption of
  the mirrored message (was ADR 0190).
- 2026-10-15 — A referenced `file` leaves as the file, not as its name.
- 2026-11-06 — The service is the courier: the window prepares and asks once, the request is sealed on the
  draft, retried by the service and swept up after a restart; Delete on a message that did not go.
- 2026-11-06 — Mail is sent by its service too: sealed request on the draft, retried only when it
  certainly did not go, Stop, "Not sent" in the Drafts listing. A chat upload records its stored file so
  a retry finds it rather than posting it twice.

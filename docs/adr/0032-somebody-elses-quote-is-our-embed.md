# 0032 — Somebody else's quote is our embed

- **Status:** accepted
- **Date:** 2026-08-18
- **Related:** [0001](0001-a-document-is-markdown-source-in-one-dialect.md), [0025](0025-an-unsent-message-is-a-container.md), [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), [0083](0083-an-embed-is-the-thing-itself.md)

## Context

RocketChat has a quote: point at what somebody said, and answer it. Note mirrored those messages and
drew the quote as what it is on the wire — a link with an empty label in front of the reply — so a
reader saw a naked URL where every other client shows a card with the author, the time and the words.
Nor could one be made: the composer could embed a table, a drawing or a page, but not a message.

Underneath is a question every mirror will ask again: **when the other system has a construct we also
have, do we keep theirs or map it onto ours?**

What RocketChat does, measured against a 7.x server:

- A quote is a **link to a message** whose label is a single space. There is no quote object, field or
  reply-to id.
- The server recognises one on the way in and hangs a `message_link` attachment off the message — but
  only when the link is built on the server's own `Site_Url` **exactly**. The same link against
  `127.0.0.1` where the setting said `localhost` posted as a plain link.
- **The path is ignored.** `/channel/wrongname?msg=…`, `/direct/nonsense?msg=…` and `/?msg=…` all
  became the same quote. Only the host and the `msg` parameter are read.

## Decision

**A quote is an embed of the message container, in both directions.** Both halves are pure functions
in `packages/plugins/rocketchat/src/lib/quote.ts`.

- **Inbound**, the mirror (`service/mirror.ts`, `bodyOf`) rewrites every quote link whose message it
  holds into `!embed[<id>]{mode=embed}`. What arrives is the message itself: it draws with its author
  and reactions, opens, has a real `container_reference`, and drags into a page like anything else.
- **Outbound**, `asQuotes` (`src/lib/outgoing.ts`) turns an embedded `rocketchat-message` back into the
  link RocketChat expects before the embed renderer sees it, so it arrives as a quote in every client
  rather than as a picture of one (D13's rendering is for things chat has no word for). An edit of a
  sent message goes through the same function ([0025](0025-an-unsent-message-is-a-container.md)).
- The server's `Site_Url` is mirrored onto the server container's config as `siteUrl`, beside its
  editing policy, because the browser may not ask a host it is not allowed to talk to (D4) and the link
  cannot be guessed.

**Only what is here is resolved.** A quote of a message in another room, or of one older than the
history fetched, stays the link it arrived as — honest, and it works. When a newly mirrored message
quotes one outside the window just read, the mirror reads the room's stored messages once to find it;
it never re-reads the upstream room to fix up quotes that may never be looked at.

## Consequences

- Quoting is the same act as embedding, so it inherited everything embeds have — the ⋯ menu, the
  selection ring, the drag handle, the backlink, the width control ([0001](0001-a-document-is-markdown-source-in-one-dialect.md)) — none of it
  written for it.
- A quoted message is a **live** container. If it is edited upstream the quotation in the reply
  changes with it, where RocketChat's client keeps the copy it made at the time. That is the meaning
  every mirror here already has (D3, one-way last-write-wins): what the server says now is what this
  shows.
- Without a `siteUrl` — a server that would not answer the settings read — an embedded message goes out
  as a rendered picture with the other embeds (`readSiteUrl` answers `""`). Worse than a quote, much
  better than a link built on a guess.
- Nothing stores "this message quotes that one" apart from the text. The embed _is_ the record —
  [0001](0001-a-document-is-markdown-source-in-one-dialect.md)'s rule holding for something that arrived from somewhere else.

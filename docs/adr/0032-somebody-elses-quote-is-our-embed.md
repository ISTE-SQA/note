# 0032 — Somebody else's quote is our embed

- **Status:** accepted
- **Date:** 2026-08-18

## Context

RocketChat has a quote. It is one of the two or three gestures a chat client is _for_: point at what
somebody said, and answer it. Note mirrored those messages faithfully and drew the quote as what it
literally is on the wire — a link with an empty label, sitting in front of the reply. A reader saw a
naked URL where every other client on that server shows a card with the author, the time and the
words.

There was no way to make one, either. The composer could embed a table, a drawing, a page — anything
in the tree — and the one thing you cannot embed in a chat message is the thing chat is mostly about.

Underneath is a question that will be asked again by every mirror this product grows: **when the
system on the other side has a construct we also have, do we keep theirs or map it onto ours?**

What RocketChat actually does, measured against a 7.x server rather than read anywhere:

- A quote is a **link to a message** whose label is a single space. There is no quote object, no
  quote field, no reply-to id.
- The server recognises one on the way in and hangs a `message_link` attachment off the message. That
  recognition requires the link to be built on the server's own `Site_Url` **exactly** — the same link
  written against `127.0.0.1` where the setting said `localhost` posted as a plain link and no quote
  at all.
- The **path is ignored**. `/channel/wrongname?msg=…`, `/direct/nonsense?msg=…` and bare `/?msg=…`
  were all expanded into the same quote. Only the host and the `msg` parameter are read.

## Decision

**A quote is an embed of the message container, in both directions.**

- **Inbound**, the mirror rewrites every quote link whose message it holds into `!embed[<id>]{mode=embed}`
  (`service/mirror.ts`, `src/quote.ts`). What arrives is not a picture of a quotation but the message
  itself: it draws with its author and its reactions, it opens, it has a real `container_reference`
  behind it, and it can be dragged into a page like anything else in the tree.
- **Outbound**, the composer turns an embedded `rocketchat-message` back into the link RocketChat
  expects, before the embed renderer sees it — so it arrives as a quote in every client on that
  server, rather than as a PNG of one (D13's rendering is for things chat has no word for).
- The server's `Site_Url` is mirrored onto the server container beside its editing policy, because
  the browser may not ask a host it is not allowed to talk to (D4) and the link cannot be guessed.

**Only what is here is resolved.** A quote of a message in another room, or of one older than the
history that has been fetched, stays the link it arrived as. It is honest — the link works — and the
alternative is re-reading every message in the room on every pass to fix up quotes that may never be
looked at.

## Consequences

- Quoting is now the same act as embedding, which means it inherited everything embeds already have:
  the ⋯ menu, the selection ring, the drag handle, the backlink, the width control. None of that was
  written for it.
- A quoted message in a Note document is a **live** container. If the message is edited upstream, the
  quotation in the reply changes with it — where RocketChat's own client would keep the copy it made
  at the time. That is a real difference in meaning, and it is the same one every mirror in this
  product already has (D3, one-way last-write-wins): what the server says now is what this shows.
- Without a `Site_Url` — a server that would not answer the settings read — an embedded message goes
  out as a rendered picture with the rest of the embeds. Worse than a quote, much better than a link
  nobody's client will draw.
- Two systems, one fact: nothing here stores "this message quotes that one" separately from the text.
  The embed _is_ the record, which is ADR 0001's rule holding for something that arrived from
  somewhere else.

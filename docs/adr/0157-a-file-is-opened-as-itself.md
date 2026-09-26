# 0157 — A file is opened as itself, and an open is not captured into the view it came from

- **Status:** superseded by [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-13
- **Amends:** [ADR 0087](0087-opening-is-a-gesture-a-container-can-capture.md) — capture stays the
  default; two cases stop being captured

## Context

ADR 0087 resolves capture in `openContainer` for every open, and asks predictable call sites to pass
`exact`. Several call sites that name one container ("Open X") did not pass it:

- An embed's caption strip and a reference badge (`EmbeddedContainer.vue`).
- A chip in the agent's transcript (`EmbedChip.vue`).
- The start page's "Jump back in" list.
- The workflow editor's "Open it" for a container dragged in from the tree.
- "Open the whole document" on a section or code block view.

What that did:

- **A file under a chat message.** The chat client's `reveal` declined after waiting on a settle, so
  the client opened and then the file opened too: two tabs, and slowly.
- **A mail attachment.** The mailbox opened on the mail, and the file never opened.
- **A file pasted into page A and embedded in page B.** Page A opened, scrolled to the card.
- **An event's notes document.** Opening it from a section, a caption or a chip opened the calendar.
- **A captioned embed inside the page that holds its target.** Capture resolved to that page, which
  was already open, and `reveal` scrolled to the card that had been clicked. Nothing visible happened.

ADR 0087 already said that a file under a message and a mail attachment should pass `exact`. The
chat and mail views do that. Every other surface that can show those files does not.

## Decision

Two rules in `capturedOpen`, one for each failure, instead of `exact` at each call site.

**1. A container of type `file` is never captured.** A file under a capturing container is an
attachment. The container above it can show a card for it at best. The file's own viewer is where it
is read, and where a locator into it (a page of a PDF) means anything. Checking this in one place also
covers every surface that has not been written yet: a pill, a notification, a plugin's `ui.open`.
Otherwise each of those would have to remember the file case. That is the kind of rule ADR 0087 says
fifteen call sites will get wrong somewhere.

This also applies to search hits. A hit on a file opens the file, not the page or mail it is attached
to.

**2. An open is not captured into the view it came from.** `OpenOptions.from` is the view key of the
surface that asked. `EmbeddedContainer` passes its own. If the capturing container is the target's
**parent** and is mounted anywhere along that key, the target opens as itself. That covers the tab's
container and every embed between the tab and the caller. The reader is already looking at that
container, so a reveal into it can only scroll to what they clicked.

Only the parent. A capturing container further up is a different place inside the same view: a quote
of a message from another room, clicked in the chat client, switches room, and a plugin's own opens
inside its application (the calendar opening an event) are what capture is for. `UiApi.open` does
not pass `from` for that reason.

**Call sites that name one specific container pass `exact`:**

- The start page's suggestions. The shortlist is recorded after capture, so every entry was opened as
  itself.
- The workflow editor's "Open it".
- "Open the whole document" on sections and code blocks.

Embeds and chips stay captured for everything else. An embedded message, mail, event or section still
opens in its application, which is what ADR 0087 wanted.

## Consequences

- An attachment opens as a file from every surface, including search. A search hit on text inside a
  PDF attached to a page no longer lands on the page scrolled to the card. It lands in the PDF, which
  can reveal the page of the match.
- A table from page A embedded in page B still opens page A at the table. A table is part of a page,
  like a section, not a thing with its own life.
- `from` is only passed by embeds. A plugin's own "open" of a direct child of the container it is
  showing is still captured into that view, which is what the plugin asked for or it would pass
  `exact`.
- A future capturing type whose files really are better read in context would need a type-level
  opt-out. None of the four capturing types has one today.

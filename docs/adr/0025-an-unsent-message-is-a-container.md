# 0025 — An unsent message is a container

- **Status:** accepted; the link beside an export is superseded by [ADR 0030](0030-an-export-remembers-what-it-was.md)
- **Date:** 2026-08-15

## Context

Mail compose (§7.6) and chat compose (§7.7) both kept what you had typed in **view state** —
`ctx.view.ref("draft", "")`, a string in memory scoped to one pane of one tab. That is exactly as much
persistence as the name suggests. It survived a pane being split, which is what it was introduced for,
and nothing else: closing the tab threw the reply away, the same account opened on another machine had
never heard of it, and there was no way to look at what you were in the middle of writing except by
being in the middle of writing it.

Three separate things turned out to be the same missing noun.

- **A draft could not hold a container.** The composer was already the real editor, but in `v-model`
  mode with no `embed` renderer and no container commands, so `!embed[…]` in a reply rendered as the
  words "Embedded container" and there was no gesture that could put one there. Fixing that needs a
  container id to hang the embed's rendered copy off, and a draft had no id.
- **A draft could not be seen.** "I started answering that on Tuesday" had nowhere to be — not the
  tree, not search, not the folder listing.
- **The agent could not write one.** §8 is explicit that the agent may _draft_ mail and chat messages
  and may never send them. The second half was enforced (there is no send tool); the first half was
  not implemented at all, because the only thing the agent can create is a container.

## Decision

**A draft is a container**: `mail-draft` under the conversation it answers, `rocketchat-draft` under
the room it is going to. Both carry `crdt: { schema: "document@1" }`, like every message in this
product, so the composer is the document editor bound to the draft's own document.

What follows from that:

- **The composer gains everything the editor has**, because it is the editor over a real document:
  `/embed`, `/reference`, drag-and-drop from the sidebar, live preview of the card. The commands and
  the drop handler moved out of the document plugin into `@note/editor-document` (`editor/containers.ts`)
  the moment there were three callers.
- **An embed is exported on the way out** (`editor/outbound.ts`, shared by both): the container is
  rendered to a picture by the platform (D13), attached, and replaced in the text by a link to the
  container. Mail stores each picture as a `file` container under the draft and sends ids, because its
  service reads the bytes server-side; chat uploads against the room and sends blob ids. That is the
  only difference between the two.
- **Answering a lone mail promotes it into a thread first.** A conversation is something that happens
  to a mail, and it happens when somebody replies — which is precisely what the mirror does when the
  reply arrives from the far end. The draft then lives in the conversation, and the reader is taken
  there because the mail they were looking at has moved.
- **The agent's half of §8 is now real, and its limit is unchanged.** Both draft types are `offered`,
  so `create_container` can make one and `edit_container` can write its body. There is still no send
  tool, no send capability, and the only path to SMTP or to RocketChat's API is a button a person
  presses.
- **Nothing exists until somebody engages.** Mail's draft is made by pressing Reply. Chat's composer
  is an inert box until it is clicked or tabbed into, and an empty draft is removed again when the room
  is closed — the same bargain as ADR 0024's prose. After a message is sent a fresh draft is made at
  once, so Enter-and-keep-typing is unchanged.

## Consequences

**What this makes easy.** A reply survives everything, is in the tree with a "Draft" badge on it, is
findable by search because its body is `document@1`, and can carry a table, a diagram or a whole page
of somebody else's work as a picture with a link back to the original. The agent can draft. Two
plugins share one composer's worth of behaviour instead of two half-implementations.

**What this costs, and is therefore owed.**

- **Writing a message now creates a row in the database**, where it used to create nothing. Chat pays
  this once per engagement rather than once per keystroke, and takes it back when the box is left
  empty; but a room opened, clicked into and abandoned still writes and deletes a container.
- **A sent draft is deleted, not archived.** The record of what was sent is the copy that comes back
  through the mirror — the Sent folder, the room's own transcript — and keeping the draft as well
  would be a second copy that silently stops matching. What that costs is the send-then-delete window:
  a failure after the message left but before the delete leaves a draft that looks unsent. It is
  visible, and pressing Send again would send twice.
- **A draft is a real container with real permissions.** Somebody with `view` on a folder sees that a
  reply is being written in it. That is right for a shared mailbox and would be wrong for a private
  one, and this product has no notion of a private child inside a shared parent yet.
- **Promotion happens in the browser.** `MailActions` creates the thread and moves the message, using
  the same `threadKey` the mirror does, so a reply arriving later finds the conversation rather than
  starting a second one beside it. Two people answering the same lone mail at the same moment would
  make two threads; the mirror's own collapse pass is where that would be repaired.

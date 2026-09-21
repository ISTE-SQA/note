# 0204 — The assistant's write into a document you have open is yours to take back

- **Status:** accepted
- **Date:** 2026-09-21
- **Follows:** [ADR 0203](0203-undo-is-a-stack-in-the-window.md) — undo is a stack in the window, and
  the server holds no state for it
- **Follows:** [ADR 0084](0084-a-block-of-a-page-belongs-to-the-page.md) — one undo stack per page,
  across every document on it
- **Follows:** [ADR 0035](0035-what-the-agent-may-do.md) — what the assistant may change, and what it
  asks about first
- **Plan:** [an operation can be taken back](../proposals/an-operation-can-be-taken-back.md), phases 3
  and 4

## Context

ADR 0203 built the window's undo stack and left one thing out of it, on purpose and with a note
saying so: **an edit the assistant made cannot be taken back**, in either half of the product.

- **Text.** A Loro `UndoManager` is per peer by construction — it records the local peer's operations
  and deliberately leaves everybody else's alone, which is the whole reason two people can type in one
  paragraph. The assistant writes through the server, as the server's peer, so its edit is somebody
  else's as far as that manager is concerned.
- **Structure.** The stack holds calls this window made, and the window made none of these.

What was asked for is narrower than "undo the assistant's turn", and better:

> undoing what the assistant did was never really the goal, only if the thing is open (and then the
> regular undo redo log should capture)

An edit you watched arrive in a document you had open is part of the sequence of things that happened
to that document in front of you, and Ctrl-Z is what walks back through that sequence. An edit into
something you never opened is not in that sequence, and a keystroke that reached it would be a
different feature wearing the same key.

## Decision

### 1. One rule, and the whole feature is it

**A write the assistant made for _you_, into a container this window has open, is a step on that
page's stack — like the sentence you typed before it, and in the same order.**

Every clause is load-bearing:

- **The assistant's**, not the server's in general. A mail mirror filling a message it just fetched, a
  wiki sync, a projection writing a derived title: all of those are the server writing, none of them
  is a thing a person did and none is offered.
- **For you.** A document two people share can be written by _their_ assistant on _their_ instruction,
  and that is their work. Ctrl-Z reaching it is the one thing per-peer undo exists to prevent.
- **Open.** The step is captured by the editor that draws the change. Nothing open, nothing captured —
  which is the "only if the thing is open" that was asked for, expressed as where the code lives
  rather than as a condition somebody has to remember to check.

### 2. The server says whose write it is, and that is the only thing it does

An update the server writes has always carried `origin: server:<instanceId>`, so a browser can tell
relayed bytes from the echo of its own. It now carries `server:<instanceId>:assistant:<userId>` when
the assistant wrote it (`serverWriteOrigin` in `@note/protocol`, `ContentWriter.apply`/`edit`).

**This is a label on a frame, not state.** Nothing is stored, nothing is remembered between calls,
nothing is keyed to a connection, and a window that never reads it is unaffected — so ADR 0203's
constraint holds exactly as written: a client connecting, disconnecting or never coming back costs the
server nothing, because there is nothing there.

It has to come from the frame, because **the bytes cannot say it**. Loro raises an imported change
with `by: "import"` and an empty origin, and there is no argument to `import` that would fill one in;
the CRDT records which _peer_ committed an operation and knows nothing about whose behalf that was on.
So the shell holds the answer for the duration of the import (`asIncoming`), which is exactly the
moment the editors bound to that document are drawing the change.

It names the person rather than saying `assistant` because "was that mine" is the question actually
being asked. Nothing is disclosed that presence does not already carry: the frame only reaches
subscribers of the document, and a presence frame names the userId of everyone editing it.

### 3. The step is built from the change, anchored, and checked before it runs

The editor takes the arriving change — what it put in, and what stood there before, which is in the
view's own text a moment before it is redrawn — and keeps each replacement on a Loro `Cursor`, the
same instrument the caret uses. When it runs it resolves the cursors, **checks that what it is about
to remove is still there, character for character**, and then deletes and re-inserts as this peer's
own operations. So the undo is an ordinary edit: shipped, merged, and seen by everybody.

The check is what makes it safe rather than tidy. Two windows of the same account both hold a copy of
the step; whoever presses first takes the sentence back, and the other's copy finds it gone, answers
`false` and is walked past. A colleague editing the same sentence has the same effect, and a refusal
is the right answer there — **structure and text cannot be merged into "take back half of it"**.

### 4. One order per page, whatever the step is made of

`PageScope` held `UndoHub`s. It now holds an `UndoStep` — `run(action, scope): boolean` — which the
hub implements and the incoming step implements too. Ctrl-Z in the prose takes back the last thing
that happened on that page whether it was typed in a cell, typed here, or written by the assistant,
and a step that can no longer be run is dropped and the one below tried, exactly as before.

That interface is the seam phase 3 of the plan described, extracted because phase 4 needed it and no
further: it costs the scope nothing to hold something that is not a Loro manager.

### 5. What is deliberately not here

- **The structural half.** The assistant renaming, moving or deleting a container is not on the tree's
  stack. "Open" has no meaning there — the tree is always on screen — so the rule that keeps this
  narrow has nothing to attach to, and what would be left is "undo the assistant's turn", which was
  explicitly not the goal.
- **A colleague's typing**, for the same reason as ever.
- **Anything a person did not watch happen.** The capture is in the editor, so a document that was not
  open has no step and nothing to offer when it is opened later.

## Consequences

- **Ctrl-Z in a document now reaches three kinds of thing**: what you typed here, what you typed in a
  cell on the same page, and what the assistant wrote into either. In one order, most recent first.
- **The undo is a real edit**, not a local view state. It goes to the server, to every other window
  and to the offline copy like any other keystroke — which is also what makes it testable: the proof
  that it worked is the document's source on the server afterwards.
- **A reload forgets it**, like the rest of undo (ADR 0203), and for the same reason: the step lives
  in the page's scope in memory. An assistant's edit from before a reload is simply somebody else's
  writing, which is what it is to a new window.
- **A second window of your own can hold the same step twice.** It refuses rather than doubling, and
  the same is true of one document drawn twice on one page.
- **The mock provider gained `append <id> <text>`** so that this path can be driven in a browser test
  without a model in the loop — for the same reason it gained `create ` when approvals arrived.
- **A view that is re-mounted starts a new order, and that is older than this ADR.** `PageScope` is
  keyed by the page's **element** (ADR 0084), so anything that rebuilds the view — opening the
  assistant beside a document does exactly that, since it puts the document in a column — leaves the
  steps recorded before it in a scope nothing points at any more. The document's own manager still
  holds them and Ctrl-Z can no longer reach them. Found while writing `e2e/undo.spec.ts` for this, not
  caused by it; worth fixing on its own terms (the key would have to be the page's container, not its
  element) and not fixed here.
- **If the label is ever dropped from the frame, the feature silently stops**, and nothing else
  breaks. That is the shape to keep: everything here degrades to "the assistant's edit is somebody
  else's", which is what the product did before this ADR.

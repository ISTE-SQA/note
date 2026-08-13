# 0012 — One drag, many drop targets

- **Status:** accepted
- **Date:** 2026-08-13

## Context

Three things in the shell can be picked up, and until now each had its own drag with its own rules:

- a **row** in the hierarchical sidebar, which moves a container in the tree, and links it where
  containment refuses (§6.2);
- a **tab**, which moves one place a container is open between panes and splits them (§6.3);
- a **task item** inside a document, which reorders lines of markdown (`task-drag.ts`).

They share nothing. A tab cannot be dropped into a document, a task cannot leave its list, and a
heading cannot be picked up at all. The three also disagree on what a drag _means_: the sidebar's is a
move, the tab strip's is a move of something else, and the document's is a text edit.

The requirement is that these become one gesture. Anything that names a container — a row, a tab, a
block in a page — should be draggable to anything that takes one: another document, a tab strip, an
empty pane, the border of a pane, the file tree. What each drop _does_ should depend on where it
lands, not on where it started.

## Options

1. **Keep three drags and add the missing pairs.** Nine combinations of source and target, each
   written where it lands. It is how the code got here, and the cost is that every new target has to
   learn three payloads and every new source has to be taught to every target.

2. **One payload, targets decide.** A single drag flavour carrying "which container, and where it came
   from"; every drop target reads that one flavour and decides its own outcome. Sources stop knowing
   about targets entirely.

3. **A drag manager.** A central object that both ends register with, resolving source/target pairs
   through a table. More machinery than the problem has: the pairs are not arbitrary, they are
   "somebody dropped a container here".

## Decision

**Option 2.** One MIME flavour, `application/x-note-container`, is what a drag carries, and it names a
container plus the **origin** it was picked up from: `tree`, `tab`, or `block` (a range of a document).
Origin is carried because a drop sometimes has to undo what the drag implied — a block dragged out of
a document and dropped elsewhere has to be removed from the page it left — and never so that a target
can refuse a source.

What each target does with it, once and for all:

| Target                      | Outcome                                                          |
| --------------------------- | ---------------------------------------------------------------- |
| the file tree               | a **link**, always — never a move of content into the hierarchy  |
| a tab strip                 | opens it as a tab, at the insertion point                        |
| the border strip of a pane  | splits and opens it there                                        |
| the middle of a document    | an **embed** where the pointer is, or a **link** with shift held |
| the middle of anything else | opens it as a tab in that pane                                   |
| a chat                      | a **reference**, always — see below                              |

Two rules cut across the table:

- **Shift means "the smaller version of this."** Wherever a drop would embed, holding shift leaves a
  link instead. It is one modifier with one meaning everywhere it applies, and the pointer says which
  is on offer before the mouse comes up (`copy` for an embed, `link` for a reference), because a
  modifier whose effect you can only discover by letting go is a modifier nobody presses.
- **A message is a record of what was said.** A container dropped into a chat — the agent's, and by
  the same rule a mail being composed or a RocketChat message — is _always_ a reference, never an
  embed and never a move. A sent message is not a page that can be re-rendered later: embedding a
  container in one would mean the message silently changes after it was sent, and moving a container
  into one would mean sending something took it out of somebody's tree.

**A split never opens on the side the container is already on.** Dropping on the left border of a pane
showing the container you are dragging would put the same thing beside itself in the direction you
dragged it away from, which reads as an accident. That edge falls through to the pane's other
behaviour instead of offering a split.

## Consequences

**Easy.** A new draggable thing implements one `dragstart`. A new drop target reads one flavour. The
combinations that nobody wrote — a tab onto the file tree, a heading into another document — exist
because they are the same two halves as everything else.

**Hard.** The payload is now read by plugin code (the document editor's drop handler is in the
document plugin), so its shape is part of the plugin contract in `@note/protocol` and cannot be
changed without a version. The `origin` field in particular is a commitment: a target that acts on it
is coupled to how the drag started, which is the coupling this ADR otherwise removes, so it is used in
exactly one place — removing a moved block from its source document — and reviewed whenever a second
use appears.

**A drop that crosses documents is two edits, not one.** Moving a block from A to B inserts into B and
deletes from A, in two CRDT documents, with no transaction across them. A failure between the two
leaves the block in both places rather than in neither, which is the safe direction and is why it is
ordered that way.

## Amendment, 2026-08-13: a drag never moves content between documents

The decision above is unchanged in shape — one payload, targets decide — and one row of it was wrong.

It had a block dragged from one document into another _move_ the text: insert there, delete here, two
CRDT documents, no transaction across them, with the consequence written down at the bottom of this
record. That is now withdrawn. **A block dropped into another document is an embed, or a link with
shift held, exactly like a row or a tab.** The original stays where it was, and moving text between
documents is what cut and paste is for.

Three things follow, and all three are why the amendment is an improvement rather than a retreat:

- **The two-edit problem disappears.** There is no cross-document write any more, so there is no
  half-completed move to reason about and nothing that can leave a block in both places or neither.
- **`origin` loses its only dangerous reader.** It was carried so a drop could undo what the drag
  implied; now it is only ever read by the _source_ — a block dropped in the document it came from is
  a reorder, anywhere else it is an embed — which is a source recognising its own drag, not a target
  discriminating by where a drag began.
- **It agrees with the block model.** Every draggable block is a container already (ADR 0011): a
  heading is a section, a table is a table, an embed is what it embeds. "Drag it somewhere and it is
  embedded there" is the same sentence for all three, and for a sidebar row, and for a tab.

The consequence at the bottom of this record — "a drop that crosses documents is two edits, not one" —
no longer applies to anything.

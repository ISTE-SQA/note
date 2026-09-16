# ADR 0176 — A document makes references again

- Status: accepted; the Context below is **corrected by
  [ADR 0177](0177-a-link-to-a-container-is-drawn-as-a-badge.md)** — this ADR says nothing was recorded
  about what did not work, and the report was in fact restated the same day and was the opposite of
  what ADR 0159 implemented. The decision here stands; its reasoning was luckier than it was right.
- Date: 2026-09-16
- Supersedes: [ADR 0159](0159-the-agent-edits-a-document-as-markdown.md) §4 (a document has no
  references). The rest of ADR 0159 — `read_document`, `edit_document`, edits as splices — stands
  unchanged and is not touched here.
- Keeps: [ADR 0012](0012-one-drag-many-drop-targets.md) (one drag, many drop targets) and
  [ADR 0025](0025-an-unsent-message-is-a-container.md) (references in messages), which ADR 0159 had
  narrowed to messages only
- Changes: what a document offers of `!embed[…]{mode=link}` (Note.md §7.1)

## Context

ADR 0159 removed the reference from a document on 2026-09-15. Its own account of why is one sentence:

> the user reported that reference embeds (`{mode=link}`, drawn as a badge) did not work in documents.
> They asked for them to be removed there, and for the agent not to create them.

A day later the same person asked for the gesture back — "I want my special hold shift pressed while
dropping to paste as badge" — having found the page still full of the thing the removal left behind: a
stored reference drawn as an underlined link, which reads as an odd syntax nobody chose rather than as
a decision.

Two things are worth writing down, because they are the reason this ADR exists rather than a revert
commit.

- **Nothing was ever recorded about what did not work.** Not the ADR, not `docs/STATUS.md`, not
  Note.md. The e2e specs that ADR 0159 rewrote had asserted the opposite: a badge with the right
  title, visible, that opened its container on click. So the removal was made against a report nobody
  reduced to a reproduction, and there is now no way to tell from the repository what the defect was.
- **What replaced it was not the same gesture.** ADR 0159 offered `[title](/c/<id>)` as the way to
  name a container inside a sentence. That is a thing to type, after finding an id; the reference was
  a thing to drop, with one modifier, from the sidebar row already on screen. "Put this container in
  this sentence" had no gesture left.

The removal also cost more than the drop. `/reference` went from the slash menu. A container dropped
into its own page stopped degrading to a badge and started refusing with a toast — a gesture that used
to do a smaller version of what was asked now does nothing. The agent could no longer write a chip
into a page it was editing, and `edit_document` refused an edit that would introduce one, so a model
asked to turn an embed into a badge had to be told no by a rule rather than by the product.

## Decision

1. **A document makes references again**, by the same gestures every other editor has. The
   `references` option on `@note/editor-document`'s container gestures is gone rather than defaulted:
   there is one set of gestures and every editor gets all of it.
   - Shift held over a drop writes `{mode=link}`, and the `dragover` says so before the mouse comes up
     — the drop effect changes to `link` and the block rule gives way to the caret.
   - `/reference` is back in a document's slash menu, searching from inside it.
   - A container dropped into its own page **degrades to a reference** again, with the "Added as a
     reference instead" toast, rather than being refused.
2. **The badge is the shell's to draw.** `plugins/document/src/lib/references.ts` is deleted and
   `DocumentView` hands a `reference` render mode to `ctx.ui.embed` like every other host. A page drew
   its own link-shaped reference for a day; that was a second kind of reference in a product that has
   one, and it is why a reference in a shared page a reader may not open said "a container you cannot
   open" instead of the shell's "Not shared with you".
3. **The agent writes what a person can drop.** The prompt tells it the chip works in a document as
   well as in an answer, and to prefer it to a markdown link to `/c/<id>`. `withoutReferences` is gone
   from `create_container` and `edit_container`, and `edit_document` no longer refuses an edit whose
   result holds one more reference than its source.
4. **Stored references need no migration, in either direction.** They were never rewritten on the way
   in, so every page written before ADR 0159 and during it holds exactly the source its author left.
   What changes is only how it is drawn.

## Consequences

- The gesture is back, and so is the thing it produced: one syntax, one backlink table, one badge,
  drawn the same way in a page, a mail reply and a chat answer.
- **The original complaint is unreproduced and unrecorded.** If the badge in a page is wrong in some
  way, it is wrong again now. That is a deliberate trade: a defect nobody can name is worth less than
  a gesture somebody uses, and this time the defect has to be described before anything is removed for
  it.
- A document dropped into itself is a badge again, so the toast text "Not embedded" no longer appears
  anywhere. The dead-tab failure it was guarding against is still guarded — by the degrade, which is
  what guarded it before ADR 0159.
- Three e2e specs go back to what they asserted before ADR 0159, and one of them (a reference to a
  section, followed) loses the admin-API walk it needed to write a reference a document would not
  make.

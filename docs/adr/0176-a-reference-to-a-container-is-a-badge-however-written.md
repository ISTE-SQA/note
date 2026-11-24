# 0176 — A reference to a container is a badge wherever it is written, in a document too

- **Status:** accepted
- **Date:** 2026-09-16
- **Revised:** 2026-09-16
- **Absorbs:** 0177
- **Related:** [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), [0025](0025-an-unsent-message-is-a-container.md), [0159](0159-the-agent-edits-a-document-as-markdown-in-place.md), [0001](0001-a-document-is-markdown-source-in-one-dialect.md)

## Context

A **reference** is `!embed[<id>]{mode=link}`: a badge inside a sentence that names a container and
opens it ([0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), §7.1). It mounts nothing, so it may point anywhere, including at the page it
is in.

The user reported that container references in documents "did not work" and asked for them to be
removed. [0159](0159-the-agent-edits-a-document-as-markdown-in-place.md) did so for one day: no `/reference`, shift no longer changed a drop, a
self-embed was refused, stored references were drawn as underlined links, and the agent was told to
write `[title](/c/<id>)` instead. The same person then asked for the shift-drop back, and restated the
original report:

> I have links (underlined text) that go to some container in the system. I do not want that. I want
> these badges instead.

The complaint was the **opposite** of what had been built. The user was seeing underlines where a
badge belonged. Those links come from three places: a `/c/` URL pasted from the address bar; a
mirrored message, because an embed cannot leave the building and goes out as a link
([0025](0025-an-unsent-message-is-a-container.md)); and the agent, for the day it was told to write them. `render/nodes.ts` had always
drawn such links as badges; the **editor** never did, so the same page was a badge when read and an
underline when edited.

## Decision

1. **A document makes references by the same gestures every editor has.** The `references` option on
   `@note/editor-document`'s container gestures is gone rather than defaulted: one set of gestures,
   every editor gets all of it.
   - A plain drop into a page writes `{mode=link}` and shift writes an embed (swapped on 2026-11-24,
     [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)); the `dragover` says which before release: the drop effect is `link` and the caret
     shows for a reference, `copy` and the block rule for an embed.
   - `/reference` is in the slash menu.
   - A container dropped into its own page **degrades to a reference** with the "Added as a reference
     instead" toast, rather than being refused. That degrade is what guards against a page mounting
     itself.
2. **The badge is the shell's to draw.** Every host, the document plugin included, hands a `reference`
   render mode to `ctx.ui.embed`. There is one kind of reference, and one "Not shared with you".
3. **A link to this instance's `/c/<id>` is a reference in all three spellings** — `[label](/c/<id>)`,
   a bare `https://…/c/<id>` that GFM linkifies, and `<https://…/c/<id>>` — drawn in the editor by the
   same `EmbedWidget` an `!embed[…]{mode=link}` gets (`editor/live-preview.ts`).
   - **Always a badge, never a block card.** This is the one place the editor differs from
     `render/nodes.ts`, where a link alone in a paragraph becomes a full embed: a link can be typed,
     pasted or arrive in a mirrored message with nobody to ask `canEmbed`, and a page holding a lone
     link to itself would mount itself for ever.
   - **The source comes back on the line being edited**, like a picture's, because a link has a label
     somebody may want to change.
   - `containerIdOfLink` lives in `editor-document/src/container-link.ts`, a module with no imports,
     because the Vue renderer and the editor's hot path both need it and cannot share a file.
   - An external link, and a link to another instance's `/c/`, stay underlined. That is asserted,
     because the rule is easy to widen by accident.
4. **A URL that is its own text stays on screen.** `HIDDEN_MARKS` hides the `URL` inside a `Link` or
   `Image`, whose label is shown instead; a bare URL has no label, so hiding it drew
   `Bare https://example.com/x here.` as `Bare  here.`. `spelledOut` keeps it, styled `cm-note-link`.
5. **The agent writes what a person can drop.** The prompt tells it the chip works in a document as in
   an answer and to prefer it to a markdown link to `/c/<id>`. `create_container`, `edit_container` and
   `edit_document` do not rewrite or refuse references.
6. **Nothing stored is rewritten**, in either direction. A link stays a link in the source and is drawn
   as a badge; the source is one edit away from either spelling.

## Consequences

- Every road a container reference travels ends in the same badge: the drop, `/reference`, the
  agent's `{mode=link}`, a pasted `/c/` link, and a mirrored message quoting one back. The pages the
  agent wrote during [0159](0159-the-agent-edits-a-document-as-markdown-in-place.md)'s day need no migration.
- **A defect must be described before anything is removed for it.** The removal was made against a
  report nobody reduced to a reproduction, and it produced more of what was complained about.
- GFM only linkifies a bare URL whose **domain has a dot**, so `http://localhost:4242/c/<id>` stays
  plain text while `http://127.0.0.1:4242/c/<id>` becomes a badge. That is markdown's rule; a unit test
  passed against nothing until jsdom was pointed at a dotted origin.

## History

- 2026-09-15 — A document stopped making references: no `/reference`, no shift-drop, self-embed
  refused, stored references drawn as links, the agent writing `[title](/c/<id>)` (was ADR 0159 §4).
- 2026-09-16 — References restored in documents with the shared gestures; the badge drawn by the
  shell.
- 2026-09-16 — A link to a container is drawn as a badge in the editor too, and a bare URL is no longer
  hidden (was ADR 0177).
- 2026-11-24 — A plain drop into a page leaves the reference and shift embeds.

# 0083 — An embed is the thing itself: typed in, drawn without its editor, holding its place

- **Status:** accepted
- **Date:** 2026-08-27
- **Revised:** 2026-08-29
- **Absorbs:** 0089, 0096
- **Related:** [0001](0001-a-document-is-markdown-source-in-one-dialect.md), [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), [0052](0052-a-platform-type-can-have-a-plugins-face.md), [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)

## Context

An embed is a line of the page that mounts another container ([0001](0001-a-document-is-markdown-source-in-one-dialect.md)). Three things went
wrong with that, each from treating the embed as something other than the container in a page.

- **An embedded document was a rendering.** `DocumentView` showed its editor only in `full` mode, on
  the belief that two editors must not bind one `LoroText` in a page. Binding two does not corrupt
  anything — `ctx.document` is reference-counted and the CRDT merges them like two people; measured,
  the word landed once. What broke was that the second editor never _saw_ it, because `SyncBinding`
  skipped every `local` event (reported 2026-08-27: "document embeds should be editable").
- **A workflow quoted in a page got the whole editor** — the Add/Step/Runs panel in a card three
  hundred pixels wide, run history polling every five seconds, Delete wired to the selection, a
  container dropped on the canvas becoming a node — and `h-full` against a card with no height left the
  canvas a sliver (reported 2026-08-29).
- **Scrolling up a page of embeds threw the reader back down**, about a thousand pixels per pass on a
  page of nine (reported 2026-08-28). CodeMirror gives an undrawn widget the height its
  `estimatedHeight` claims, which was one line, so every card shrank to 56px as it left the drawn
  range; a redrawn card was empty for ~100ms while its container mounted. CodeMirror's own scroll
  anchoring does not run here: this editor scrolls in the pane's `ScrollArea`, not `.cm-scroller`, a
  reader has not focused it, and a container mounting a beat after the wheel misses the 100ms window.

## Decision

### 1. An embedded document is a document, and can be typed in

- `DocumentView` is editable in `embed` as well as `full`, permission allowing. `sidebar` and export
  stay read-only: a two-line preview and a snapshot.
- Embedded, it mounts the editor **without a scroller of its own** — the page already scrolls, which
  is what `paned` means in `plugins/document/src/views/DocumentView.vue`.
- `SyncBinding` asks "did _I_ write it", not "did this peer": each binding stamps its own commit
  origin and skips only that; an undo is told apart through `undoingIn` ([0001](0001-a-document-is-markdown-source-in-one-dialect.md)).
- Undo across the page and its embedded documents is one page-scoped order ([0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)).

### 2. An embed draws the thing, not the editor

`ContainerTypeImpl.render()` returns **one** component for every mode, and `ctx.mode` says which.
That stands: a second, smaller drawing is a second thing to keep true, and it is the one that quietly
stops being true ([0052](0052-a-platform-type-can-have-a-plugins-face.md)).

**The rule:** `ctx.mode !== "full"` drops the _chrome around_ the thing — panels, pickers, histories,
dialogs that compose — keeps the thing itself, and keeps the controls that read or drive it. The test
is one question: _does this change what the container says?_

For the workflow canvas (`plugins/workflow/src/views/WorkflowView.vue`, `quoted`):

| Kept in an embed                         | Only in the editor                     |
| ---------------------------------------- | -------------------------------------- |
| Pan, zoom, Fit                           | The Add / Step / Runs side panel       |
| The On/Off switch                        | A step's properties                    |
| Run (and the trigger simulator it opens) | Drawing, re-routing and cutting wires  |
| Tidy — ELK re-columns the graph          | Dropping a container in to make a node |
| Dragging a box somewhere it reads better | Delete, and undo/redo                  |

Layout is not content, and Run and the switch are what a reader of a page about a pipeline most wants
to do to it; none of them changes a step.

**The height is the view's to supply.** `h-full` inside a card resolves against nothing, so a canvas
claims an aspect ratio (`aspect-[16/10]`, clamped by `max-h-[70vh] min-h-56`); the width is the page's.

A view that cannot be drawn without its chrome should look wrong in a card — a design problem, not a
mode problem.

### 3. The editor holds the reader's place

**An embed remembers how tall it was drawn.** `EmbedWidget.estimatedHeight` answers with the height
last measured for that container, mode and width (`drawnSizes` in `editor/widgets.ts`), so a card
outside the drawn range keeps its space in the height map. A measurement counts once the card has held
still for 300ms (`SETTLED`), because a card climbs to its height (46px, 325, 340) and remembering a
step remembers the collapse. Until then the largest reading so far is kept provisionally, upwards
only; the settled reading overwrites it, so a card that really shrank gives the space back.

**A redrawn card keeps its old size as a floor** (`min-block-size` on the host) while its container
comes back, released after the same 300ms. Never releasing it leaves a hole for a container that is now
shorter or never answers.

**The editor anchors its own scrolling** (`editor/scroll-anchor.ts`). It marks what is at the top of
the window on every scroll and puts it back when the content changes height, from each card's resize
observer (same frame) and one on the content as a catch-all. Two details are load-bearing:

- **The anchor is a drawn element found by document position**, not CodeMirror's line block. Where a
  line is can only be asked in a `requestMeasure` read, which runs after heights were re-read, so every
  correction measured zero. A position resolves to whatever is drawn there now and survives the redraw
  a scroll causes; an element held by identity does not.
- **The correction is a position, not a delta.** When the editor has focus and CodeMirror has already
  put the page back, the answer is zero, so the two mechanisms cannot double it.

An editor that scrolls itself — the composer — is left to CodeMirror.

## Consequences

- A document embedded in a page is typed in where it stands and the text reaches the document itself,
  including the same document embedded twice.
- One component, one file: `quoted` is a handful of `v-if`s and guards, not a second view. The polling
  stops in an embed (six quoted pipelines were six polls). A run started from a page has no Runs list,
  so it says so with a toast — the only thing an embed says that the editor does not.
- A plugin that wants "cannot edit" rather than "is quoted" reads `ctx.permission`, which the shell
  forces to `view` for a read-only mount (`client/src/state/plugins.ts`).
- Scrolling a page of embeds moves the reader by exactly what they asked for, in both directions, and
  anything late — a picture loading above, a collaborator's paragraph, a container mounting — gets the
  same treatment.
- What is inside a card is the card's business: an embedded page virtualises its own text, so its card
  settles by a couple of hundred pixels on first read, and a reader inside it sees the text move. A
  nested view holding its reader's place is that view's job.
- The height memory lives for the page's session, keyed by what the source says. The same embed at the
  same width in two panes of different widths can hand the other a stale first guess; the first
  measurement corrects it.
- **The redo chord trap:** Playwright's `Control+Shift+z` sends `key: "z"`, which no keyboard produces
  with Shift, and CodeMirror finds `Ctrl-z` and undoes. `Control+Shift+Z` redoes;
  `packages/editor-document/test/crdt.test.ts` holds it, with both `key` and `keyCode`.

## History

- 2026-08-27 — an embedded document became editable, and `SyncBinding` skips only its own origin.
- 2026-08-28 — embeds remember their height and the editor anchors its own scrolling (was ADR 0089).
- 2026-08-29 — an embed draws the thing and not the editor; the workflow canvas split (was ADR 0096).
- 2026-09-01 (undated in the records) — a provisional, upwards-only height is kept before a card settles.

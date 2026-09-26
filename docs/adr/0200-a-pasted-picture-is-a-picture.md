# 0200 — A pasted picture is a picture, not a file in a box

- **Status:** superseded by [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-21
- **Follows:** [ADR 0084](0084-a-block-of-a-page-belongs-to-the-page.md) — which split "what kind of
  thing is this" from "where is this one filed"; this is the second half of that split applied to
  appearance rather than to behaviour
- **Follows:** [ADR 0001](0001-document-editor-core.md) — the width a picture is dragged to is
  written into the document, like every other property of an embed

## Context

Pasting a screenshot into a page has made a **file container** under that page and embedded it since
2026-09-13. What was drawn was a file: a bordered card with a caption strip naming it
`Pasted image 2026-09-21 01.08.52.png`, its type, and the path it lives at — which is the page the
reader is already on.

That frame is right for what it was built for. An embed is normally a window onto a container with a
life of its own, and the card is the sentence that says so: _here is a different thing, it is called
this, it lives there, and you can open it_. A pasted picture is none of that. It was made by the
gesture that put it there, it is filed under the page, it appears nowhere else, and everything the
caption says is either visible already or of no use to anybody.

Reported as: _images which are pasted directly in the document (and thus contained there) should not
be rendered like regular embeds, but just as the image itself._

The same file embedded on a **second** page is the other case, and there the card is exactly right:
that page is quoting something that lives elsewhere, and the reader needs to be told where.

## Decision

1. **A type gets the last word about one embedded instance**, through a new optional hook on
   `ContainerTypeImpl`:

   ```ts
   embedShape?(instance: { container: Container; contained: boolean }): EmbedShape | undefined;
   ```

   `EmbedShape` is a partial of the three questions a host asks — `chrome`, `size`, and the new
   `keepsAspect` — and anything it leaves out falls back to the type's own `embedChrome` and
   `embedSize`. `embedShape` is asked in `UiApi.embed`, which is the only place both halves of the
   answer exist: the container row, and the page it is being drawn on.

   It exists because `embedChrome` and `embedSize` are properties of a _kind of thing_, and for a file
   that is not enough — what a file container holds was decided by whoever uploaded into it. The same
   reasoning `exportFormats` is a function for.

2. **`contained` is the host's answer, from the DOM.** It is the second half of ADR 0084's split, and
   asked the same way: the nearest container above this embed, compared with the container's own
   `parentId`. The DOM because that is where "the page it is on" is a fact rather than an inference.
   A surface that names no container answers `false`, which draws the card — the behaviour everything
   had before this.

3. **The file type answers `{ chrome: "none", size: "natural", keepsAspect: true }` for a contained
   image**, and nothing for anything else. Not a PDF, which has pages rather than proportions; not a
   spreadsheet, which is drawn as a typed card; not an empty container, whose drop zone needs a frame
   to be a file at all; and not the same picture embedded somewhere it does not live.

4. **A picture is resized from any of three handles**, because `keepsAspect` says its height is its
   width. The side handle takes the pointer's horizontal travel, the bottom edge takes the vertical
   travel through the proportions measured when the pointer went down, and the corner projects the
   travel onto the diagonal it is being dragged along. All three write the same thing — a width, as a
   percentage of the column, into the source (ADR 0001) — and the height follows from the picture.
   The two new handles are drawn for every block embed and shown only where the host published
   `data-note-embed-aspect`, because that answer arrives asynchronously and a control that appears a
   beat after the thing it belongs to is a control nobody trusts.

5. **`--note-embed-inline-size` is how a chosen width reaches the drawing.** A container that sizes
   itself draws at its own width, which is right until somebody chooses one — and the width is set on
   the card, outside the container's shadow root. A custom property is the one thing that crosses that
   boundary, as `--cm-note-embed-drawn-*` and `--cm-note-embed-menu-shown` already do. It is written
   by the editor's `showWidth` and by `EmbedHost`, so a width dragged in a document is honoured when
   that document is read, quoted, mailed or exported.

6. **Everything else about the embed is unchanged.** It is still a block: the drag grip in the margin
   still picks it up, the ⋯ menu still removes it, the selection ring still traces it — and because
   the card is now `fit-content`, the ring, the handles and the ⋯ land on the picture instead of on a
   page-wide box with a picture in the corner of it. No new chrome was written for any of that.

## Consequences

- Removing a pasted picture through the ⋯ menu takes it out of the **text**, as it always has. The
  file container stays under the page, where the sidebar shows it. That is unchanged and deliberate —
  nothing is destroyed by an edit — but a page pasted into many times collects rows.
- `keepsAspect` is a promise about behaviour as well as appearance: a type that says yes must fill the
  width it is given, or the handle on its edge is attached to nothing.
- A host that draws embeds and does not ask `embedShape` keeps the old rendering. The render service
  and rendered markdown both go through `UiApi.embed`, so both follow.

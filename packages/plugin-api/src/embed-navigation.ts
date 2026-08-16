/**
 * How the caret gets in and out of an embedded container (§3.3, §7.1).
 *
 * A container embedded in a document is part of the text around it, and arrow keys should treat it
 * that way: pressing ↓ into a table lands in its first cell, and ↓ again from the last cell comes
 * back out below it. Neither side can do that alone — the host owns the caret in the text, the
 * container owns the caret inside itself — so this is the seam, and it is deliberately made of two
 * plain DOM facts rather than of an API call:
 *
 * - the container **marks** the elements that are its first and last caret stop, and
 * - it **announces** that the caret is leaving, as an event that crosses the shadow boundary.
 *
 * A DOM contract rather than a method on {@link ContainerTypeImpl} because the two ends are not in
 * the same tree, are mounted at different times, and neither holds a reference to the other: a
 * CodeMirror widget has an element, and an element is the only thing it can hand a container.
 * Implementing it is optional — a container that marks nothing is stepped over as it was before.
 */

/**
 * Marks a container's first and last caret stop: `data-note-embed-entry="start"` on the element the
 * caret should land on when entering from above, `"end"` for entering from below.
 *
 * The marked element is focused if it can be; otherwise the first focusable element inside it is. A
 * table therefore marks the `<td>` and needs to know nothing about what a host considers focusable.
 */
export const EMBED_ENTRY_ATTRIBUTE = "data-note-embed-entry";

/**
 * Marks how far the container's drawing actually reaches, when that is smaller than the frame it was
 * given: `data-note-embed-extent` on the element whose edges are the real edges of the thing.
 *
 * A host frames an embed at the width of the page, because the alternative — a frame that measures
 * what is inside it — makes a document as wide as the widest table in it (see `contain: inline-size`
 * in `editor-document`'s stylesheet). Most containers fill that frame and there is nothing to say. A
 * table does not: three short columns are three short columns, and the space to the right of them is
 * empty. Everything the host drew against the frame was therefore out in that empty space — a table's
 * ⋯ button a hand's width from the grid it belonged to, and the ring around a selected table a
 * page-wide rectangle with a table in one corner of it.
 *
 * Optional, and marked twice over, because the host is asking two questions that have different
 * answers wherever a container has controls of its own:
 *
 * - **`data-note-embed-extent`** — the *outermost* thing drawn, the grid **and** the grips beside it.
 *   This is what the host keeps its own chrome clear of, so that a ⋯ button does not land on a
 *   control of yours.
 * - **`data-note-embed-extent="content"`** — what a reader would draw a line around, which for a
 *   table is the cells and nothing else: the strip of column grips above them and the column of row
 *   grips beside them are invisible until the pointer is on them, and a ring around them is a ring
 *   around empty space. The selection ring traces this. It may be on **several** elements — the union
 *   of them is the region — because the thing meant is often not an element: a table marks its two
 *   opposite corner cells rather than restructuring its grid around the host's ring.
 *
 * Either mark alone means the same thing by both. A container that marks nothing keeps the frame's own
 * edges, which is the old behaviour and the right one for anything that fills the width.
 */
export const EMBED_EXTENT_ATTRIBUTE = "data-note-embed-extent";

export type EmbedEdge = "start" | "end";

/**
 * Fired by an embedded container when the caret walks off one of its edges: `start` when it left
 * upwards, `end` when it left downwards. It must be `composed` — otherwise it stops at the shadow
 * root the container is mounted in — and `cancelable`, because the host calls `preventDefault()` when
 * it has taken the caret and the container then leaves the keystroke alone.
 */
export const EMBED_EXIT_EVENT = "note:embed-exit";

export interface EmbedExitDetail {
    edge: EmbedEdge;
}

/** Builds the event of {@link EMBED_EXIT_EVENT} with the flags it has to have. */
export function embedExitEvent(edge: EmbedEdge): CustomEvent<EmbedExitDetail> {
    return new CustomEvent<EmbedExitDetail>(EMBED_EXIT_EVENT, {
        detail: { edge },
        bubbles: true,
        composed: true,
        cancelable: true
    });
}

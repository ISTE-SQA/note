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
 * Marks how far the container's drawing actually reaches, when that is narrower than the frame it was
 * given: `data-note-embed-extent` on the element whose right-hand edge is the real edge of the thing.
 *
 * A host frames an embed at the width of the page, because the alternative — a frame that measures
 * what is inside it — makes a document as wide as the widest table in it (see `contain: inline-size`
 * in `editor-document`'s stylesheet). Most containers fill that frame and there is nothing to say. A
 * table does not: three short columns are three short columns, and the space to the right of them is
 * empty. The host's own chrome was pinned to the frame, so a table's ⋯ button sat a hand's width away
 * from the grid it belonged to, pointing at nothing.
 *
 * Optional, and it should mark the **outermost** thing that is drawn — the grid *and* the controls
 * beside it, not the grid alone — since what the host wants to know is where its own controls stop
 * colliding. A container that marks nothing keeps the frame's corner, which is the old behaviour and
 * the right one for anything that fills the width.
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

/**
 * Which rows of a listing are worth drawing, as arithmetic rather than as measurement.
 *
 * A pane's listing is windowed: the rows are absolutely positioned inside a box whose height is the
 * whole list's, and only the ones near the viewport exist in the DOM. That is one formula, and it is
 * here rather than inside {@link ContainerList} because a formula in a component is a formula with no
 * test — this one went wrong in a way nothing could have caught, and the way it went wrong is the
 * reason `listTop` is a parameter.
 *
 * **`scrollTop` measures the scroller; the rows do not start at the top of it.** Above them sits the
 * padding, and now whatever a caller puts in the `lead` slot — a wiki category's description, which
 * is a paragraph or several. Without subtracting where the list actually begins, the window is
 * computed for a scroll position the list never had: scroll far enough into a category with prose at
 * the top and the rows drawn are the ones from further down than the ones on screen. The padding
 * alone was small enough to hide inside `overscan`, which is a tolerance, not a subtraction.
 */
export interface ListWindow {
    /** How far the scroller is scrolled. */
    scrollTop: number;
    /** Where the rows begin inside the scrolled content, measured from its top. */
    listTop: number;
    /** How tall the scroller is. */
    viewportHeight: number;
    /** Every row is this tall — which is what makes this arithmetic rather than measurement. */
    rowHeight: number;
    /** How many rows there are in total. */
    count: number;
    /** Rows drawn beyond each edge, so a scroll does not have to paint before it can show. */
    overscan: number;
}

/** The half-open range of rows to draw: `[first, last)`. */
export function visibleRange(window: ListWindow): { first: number; last: number } {
    const { scrollTop, listTop, viewportHeight, rowHeight, count, overscan } = window;
    // A viewport of zero is one that has not been measured yet — a first paint, or a pane opening.
    // Guessing tall is the safe direction: too many rows is a wasted paint, too few is a blank list.
    const height = viewportHeight || 800;
    const fits = Math.ceil(height / rowHeight) + overscan * 2;
    const wanted = Math.floor((scrollTop - listTop) / rowHeight) - overscan;
    // Held to the last screenful rather than allowed past it. A scroll position can outlive the rows
    // it belonged to — a search narrows a thousand matches to three while the scroller is still where
    // it was, and the browser only clamps `scrollTop` on the frame *after* the render — and a `first`
    // beyond the end makes the slice empty, which draws a listing with matches in it as blank.
    const first = Math.max(0, Math.min(wanted, count - fits));
    return { first, last: Math.min(count, first + fits) };
}

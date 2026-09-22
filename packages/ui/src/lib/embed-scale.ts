/**
 * How wide a picture embedded in a page is: **a share of the column, never a number of pixels.**
 *
 * A drawing and a diagram both have a size of their own, and both used to be drawn at it — at most
 * 1:1, smaller when the column was narrower. That made the size of the picture a fact about the
 * screen: the same class box was a third of the page on a monitor and nine tenths of it on a phone
 * (reported 2026-09-22, "the size should not be sth absolute in pixels, but more in screen size").
 *
 * So the picture is given the share of the column it would have on a page `PAGE_WIDTH` pixels wide,
 * on every screen, and scaled to fill it. A drawing half that width is half the column everywhere —
 * smaller in pixels on a phone, and the same page in proportion. Somebody who wants it bigger drags
 * the handle, which writes a percentage too (`embed-resize.ts`).
 *
 * The height is capped the same way: at `MAX_HEIGHT` of the column's *width*, rather than a length or
 * a share of the viewport, either of which would again make a tall picture a different shape of page
 * on a tall phone than on a wide monitor.
 */

/** The page width a picture's own pixels are measured against. */
export const PAGE_WIDTH = 960;

/** The tallest a picture may be, as a fraction of the column's width. */
export const MAX_HEIGHT = 0.75;

/**
 * The inline size for a picture of this natural size, as a CSS value whose percentages resolve
 * against the column. Put it on the box that carries `aspect-ratio`; the picture fills that box.
 */
export function embedInlineSize(width: number, height: number): string {
    const share = Math.min(1, width / PAGE_WIDTH);
    const ratio = height > 0 ? width / height : 1;
    return `min(${(share * 100).toFixed(2)}%, ${(MAX_HEIGHT * ratio * 100).toFixed(2)}%)`;
}

/**
 * A wheel turned down a row that only scrolls sideways.
 *
 * Most mice have one wheel, and it points the wrong way for a tab strip: there is nothing above or
 * below a row of tabs to scroll to, so the only movement there is the one the gesture cannot ask for.
 * Reaching a tab that had run off the edge meant dragging the thin bar under the strip or knowing
 * that shift turns the wheel sideways, which is a thing a browser does and not a thing a product
 * should rely on being known.
 */

/** A wheel notch in Firefox is three lines, not three pixels; this is what a line is taken to be. */
const LINE_HEIGHT = 16;

/**
 * Run `viewport` sideways by a vertical wheel, and say whether it went anywhere.
 *
 * Nothing happens — and nothing is cancelled — when the gesture already has a horizontal component,
 * or when the row is at that end of itself. A trackpad swipe is the first case: the browser scrolls
 * the viewport with it natively, and moving it again here would move it twice. The second is what
 * makes the strip's edges pass the gesture on to whatever is behind it, rather than a row with two
 * tabs in it quietly swallowing every wheel that crosses the window.
 */
export function scrollSideways(viewport: HTMLElement, event: WheelEvent): boolean {
    if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) {
        return false;
    }
    // A delta is not always in pixels: lines (Firefox) and screens (rare, but specified) would crawl
    // by three at a time if taken literally.
    const unit = event.deltaMode === 1 ? LINE_HEIGHT : event.deltaMode === 2 ? viewport.clientWidth : 1;
    const furthest = viewport.scrollWidth - viewport.clientWidth;
    const to = Math.max(0, Math.min(furthest, viewport.scrollLeft + event.deltaY * unit));
    if (Math.round(to) === Math.round(viewport.scrollLeft)) {
        return false;
    }
    event.preventDefault();
    viewport.scrollLeft = to;
    return true;
}

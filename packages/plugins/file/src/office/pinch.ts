import type { Shown } from "./runtime";
import { fingers, type Fingers } from "../lib/fingers";
import { scrollersUnder } from "./scrollbars";

/** What the library's page and slide viewers offer: a scale, and a zoom about a point of the view. */
export interface Zoomable extends Shown {
    getScale(): number;
    setScale(scale: number): void;
}

/**
 * **A two-finger pinch on a touch screen**, for a viewer that zooms (ADR 0225).
 *
 * The library zooms on Ctrl+wheel, which is what a trackpad pinch arrives as, and on nothing a touch
 * screen sends — so on a phone a pinch inside the frame went to the browser, which scaled the whole
 * application around it. The shell now forbids that (`index.html`, and `touch-action` here), and this
 * is the pinch the viewer gets instead.
 *
 * Each frame of the gesture is one `setScale`, about the point between the fingers. That is the same
 * path the library's own Ctrl+wheel takes: the pages already drawn are stretched while the scale moves
 * and every visible one is drawn again at the new scale once it has been still for a moment, so what
 * is left under the fingers is sharp rather than the old pixels made bigger. Moving both fingers
 * pans, as every pinch on the phone does. One finger is left to the scroller.
 *
 * The pinch is measured from where it began rather than frame to frame, so a scale the library clamps
 * at its limits does not drift the gesture away from the fingers.
 */
export function withPinch(host: HTMLElement, viewer: Zoomable): Shown {
    const scroller = scrollersUnder(host)[0];
    if (!scroller) {
        return viewer;
    }

    const state: PinchState = { viewer, scroller, pinch: undefined, latest: undefined, frame: 0 };
    const start = (event: TouchEvent): void => pinchStart(state, event);
    const move = (event: TouchEvent): void => pinchMove(state, event);
    const end = (event: TouchEvent): void => pinchEnd(state, event);

    // Non-passive, or `preventDefault` does nothing and the scroller pans under the fingers.
    host.addEventListener("touchstart", start, { passive: false });
    host.addEventListener("touchmove", move, { passive: false });
    host.addEventListener("touchend", end);
    host.addEventListener("touchcancel", end);
    return {
        destroy() {
            cancelAnimationFrame(state.frame);
            host.removeEventListener("touchstart", start);
            host.removeEventListener("touchmove", move);
            host.removeEventListener("touchend", end);
            host.removeEventListener("touchcancel", end);
            viewer.destroy();
        }
    };
}

/** One {@link withPinch} installation: the viewer and its scroller, the pinch under way and its pending frame. */
interface PinchState {
    readonly viewer: Zoomable;
    readonly scroller: HTMLElement;
    /** Where the pinch began: the fingers' distance and midpoint, and the viewer's scale then. */
    pinch: { distance: number; scale: number; x: number; y: number } | undefined;
    latest: Fingers | undefined;
    frame: number;
}

/** One frame of the gesture: pans by how far the fingers moved, and zooms about the point between them. */
function applyPinch(state: PinchState): void {
    state.frame = 0;
    const { pinch, latest, scroller, viewer } = state;
    if (!pinch || !latest || !scroller) {
        return;
    }
    // Moving both fingers pans: the point that was under them follows them.
    scroller.scrollLeft += pinch.x - latest.x;
    scroller.scrollTop += pinch.y - latest.y;
    pinch.x = latest.x;
    pinch.y = latest.y;
    const box = scroller.getBoundingClientRect();
    zoomAbout(viewer, { x: latest.x - box.left, y: latest.y - box.top });
    viewer.setScale(pinch.scale * (latest.distance / pinch.distance));
}

/** A second finger landed: the pinch begins from here, and the scroller no longer has the gesture. */
function pinchStart(state: PinchState, event: TouchEvent): void {
    const pair = fingers(event);
    if (!pair || pair.distance < 1) {
        return;
    }
    // The second finger: from here the gesture is the pinch's, and not the scroller's.
    if (event.cancelable) {
        event.preventDefault();
    }
    state.pinch = { distance: pair.distance, scale: state.viewer.getScale(), x: pair.x, y: pair.y };
    state.latest = pair;
}

/** The fingers moved during a pinch: the next frame applies where they are now. */
function pinchMove(state: PinchState, event: TouchEvent): void {
    const pair = fingers(event);
    if (!state.pinch || !pair) {
        return;
    }
    if (event.cancelable) {
        event.preventDefault();
    }
    state.latest = pair;
    state.frame ||= requestAnimationFrame(() => applyPinch(state));
}

/** A finger lifted: the pinch ends, its waiting frame applied first. */
function pinchEnd(state: PinchState, event: TouchEvent): void {
    if (!state.pinch || event.touches.length >= 2) {
        return;
    }
    // The last frame of the gesture, if one was waiting, so the scale is where the fingers left it.
    if (state.frame) {
        cancelAnimationFrame(state.frame);
        applyPinch(state);
    }
    state.pinch = undefined;
    state.latest = undefined;
}

/**
 * Where the next `setScale` zooms about, in the scroller's own coordinates.
 *
 * The library's Ctrl+wheel handler leaves the pointer on the viewer's zoom controller for `setScale` to
 * read, and there is no public way to pass one: `setScale` alone zooms about the top of the view.
 * `@silurus/ooxml` is pinned exactly, and `test/office-pinch.test.ts` fails the version that stops
 * reading it — without it the pinch still zooms, only no longer under the fingers. (Up to 0.88 the
 * field was the viewer's own `_pendingZoomAnchor`; 0.89 moved zooming into the shared controller.)
 */
function zoomAbout(viewer: Zoomable, point: { x: number; y: number }): void {
    const zoom = (viewer as unknown as { _zoom?: { pendingAnchor: { x: number; y: number } | null } })._zoom;
    if (zoom) {
        zoom.pendingAnchor = point;
    }
}

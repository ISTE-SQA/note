import type { Shown } from "./runtime";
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

    let pinch: { distance: number; scale: number; x: number; y: number } | undefined;
    let latest: Fingers | undefined;
    let frame = 0;

    function apply(): void {
        frame = 0;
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

    const start = (event: TouchEvent): void => {
        const pair = fingers(event);
        if (!pair || pair.distance < 1) {
            return;
        }
        // The second finger: from here the gesture is the pinch's, and not the scroller's.
        if (event.cancelable) {
            event.preventDefault();
        }
        pinch = { distance: pair.distance, scale: viewer.getScale(), x: pair.x, y: pair.y };
        latest = pair;
    };
    const move = (event: TouchEvent): void => {
        const pair = fingers(event);
        if (!pinch || !pair) {
            return;
        }
        if (event.cancelable) {
            event.preventDefault();
        }
        latest = pair;
        frame ||= requestAnimationFrame(apply);
    };
    const end = (event: TouchEvent): void => {
        if (!pinch || event.touches.length >= 2) {
            return;
        }
        // The last frame of the gesture, if one was waiting, so the scale is where the fingers left it.
        if (frame) {
            cancelAnimationFrame(frame);
            apply();
        }
        pinch = undefined;
        latest = undefined;
    };

    // Non-passive, or `preventDefault` does nothing and the scroller pans under the fingers.
    host.addEventListener("touchstart", start, { passive: false });
    host.addEventListener("touchmove", move, { passive: false });
    host.addEventListener("touchend", end);
    host.addEventListener("touchcancel", end);
    return {
        destroy() {
            cancelAnimationFrame(frame);
            host.removeEventListener("touchstart", start);
            host.removeEventListener("touchmove", move);
            host.removeEventListener("touchend", end);
            host.removeEventListener("touchcancel", end);
            viewer.destroy();
        }
    };
}

interface Fingers {
    x: number;
    y: number;
    distance: number;
}

function fingers(event: TouchEvent): Fingers | undefined {
    const [a, b] = [event.touches[0], event.touches[1]];
    if (!a || !b || event.touches.length !== 2) {
        return undefined;
    }
    return {
        x: (a.clientX + b.clientX) / 2,
        y: (a.clientY + b.clientY) / 2,
        distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
    };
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

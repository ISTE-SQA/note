/**
 * The arithmetic of the full-window image viewer (`ImagePreview.vue`), kept out of the component so
 * it can be tested without a browser.
 *
 * Coordinates: the picture is centred in its frame and drawn `translate(pan) scale(scale)` about its
 * own centre, so a point of the window `w` and a point of the picture `p` (in the picture's own
 * pixels, measured from its centre) are related by `w = centre + pan + p · scale`.
 */

export interface Point {
    x: number;
    y: number;
}

export interface Size {
    width: number;
    height: number;
}

/** How far the picture may be zoomed out and in, as a multiple of its natural size. */
export const MIN_SCALE = 0.05;
export const MAX_SCALE = 8;

/** Clamps a zoom level to [{@link MIN_SCALE}, {@link MAX_SCALE}]. */
export function clampScale(scale: number): number {
    return Math.min(Math.max(scale, MIN_SCALE), MAX_SCALE);
}

/**
 * The pan that keeps the picture point under `anchor` (a point of the window) under that same point
 * once the scale goes from `from` to `to`. `centre` is the frame's centre in the window.
 */
export function panAbout(anchor: Point, centre: Point, pan: Point, from: number, to: number): Point {
    const offsetX = anchor.x - centre.x;
    const offsetY = anchor.y - centre.y;
    const pointX = (offsetX - pan.x) / from;
    const pointY = (offsetY - pan.y) / from;
    return { x: offsetX - pointX * to, y: offsetY - pointY * to };
}

/**
 * The pan for a pinch: the picture point that was under the fingers' midpoint when the pinch began
 * (`startMid`, at `startScale` and `startPan`) goes to where the midpoint is now (`mid`), at `scale`.
 * Moving both fingers therefore pans as well as zooms, which is what every pinch on a phone does.
 */
export function pinchPan(
    startMid: Point,
    startPan: Point,
    startScale: number,
    mid: Point,
    scale: number,
    centre: Point
): Point {
    const pointX = (startMid.x - centre.x - startPan.x) / startScale;
    const pointY = (startMid.y - centre.y - startPan.y) / startScale;
    return { x: mid.x - centre.x - pointX * scale, y: mid.y - centre.y - pointY * scale };
}

/**
 * Keeps the picture over the frame: no further than its edge meeting the frame's edge, and centred on
 * an axis where it is smaller than the frame. A picture that can be flung off the screen is a picture
 * that has to be found again.
 */
export function clampPan(pan: Point, natural: Size, scale: number, frame: Size): Point {
    const spareX = Math.max(0, (natural.width * scale - frame.width) / 2);
    const spareY = Math.max(0, (natural.height * scale - frame.height) / 2);
    return {
        // `+ 0` turns the -0 a clamp to zero can give into 0.
        x: Math.min(Math.max(pan.x, -spareX), spareX) + 0,
        y: Math.min(Math.max(pan.y, -spareY), spareY) + 0
    };
}

/** The scale at which the whole picture fits the frame — never above actual size. */
export function fitScale(natural: Size, frame: Size): number {
    if (natural.width <= 0 || natural.height <= 0 || frame.width <= 0 || frame.height <= 0) {
        return 1;
    }
    return Math.min(1, frame.width / natural.width, frame.height / natural.height);
}

/**
 * Where a click or a double tap on a fitted picture zooms to: actual size, when that is a real step up
 * from fit (a screenshot larger than the window); otherwise twice the fitted size, so a small picture
 * still gets closer rather than staying where it is with the cursor claiming otherwise.
 */
export function zoomInTarget(fitted: number): number {
    return clampScale(Math.max(1, fitted * 2));
}

/**
 * The factor one Ctrl+wheel event zooms by.
 *
 * A trackpad pinch arrives in Chromium as `wheel` events with `ctrlKey` set and
 * `deltaY = -100 · ln(scale step)` (`touchpad_pinch_event_queue.cc`), so `exp(-deltaY / 100)` is the
 * pinch's own scale, one to one: the picture tracks the fingers. Dividing by 400, as this used to,
 * made a pinch move the picture a quarter as far as the fingers did.
 *
 * A mouse wheel with Ctrl held sends a whole notch at a time (100 per notch on Windows, more on a
 * high-DPI screen), which through the same formula would be a jump of almost three times. Clamping one
 * event to 30 makes a notch about a third bigger, and leaves every pinch event — a few units each —
 * untouched. Lines and pages (`deltaMode` 1 and 2) are converted to pixels first.
 */
export function wheelZoomFactor(deltaY: number, deltaMode = 0): number {
    const pixels = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 800 : deltaY;
    const clamped = Math.min(Math.max(pixels, -30), 30);
    return Math.exp(-clamped / 100);
}

/** How far a pointer may move and still be a click or a tap rather than a drag. */
export const TAP_SLOP = 6;

/** The distance between two points — the span of a two-finger pinch. */
export function distance(a: Point, b: Point): number {
    return Math.hypot(a.x - b.x, a.y - b.y);
}

/** The point halfway between two points — the anchor a pinch zooms about. */
export function midpoint(a: Point, b: Point): Point {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

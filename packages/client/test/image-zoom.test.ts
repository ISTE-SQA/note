import { describe, expect, it } from "vitest";
import {
    clampPan,
    fitScale,
    MAX_SCALE,
    panAbout,
    pinchPan,
    wheelZoomFactor,
    zoomInTarget,
    type Point
} from "@/lib/image-zoom";

/** Where picture point `p` lands in the window at `scale` and `pan`, with the frame centred at `c`. */
function onScreen(p: Point, c: Point, pan: Point, scale: number): Point {
    return { x: c.x + pan.x + p.x * scale, y: c.y + pan.y + p.y * scale };
}

describe("image viewer zoom arithmetic", () => {
    const centre = { x: 500, y: 400 };

    it("keeps the point under the cursor where it is when zooming", () => {
        const anchor = { x: 700, y: 250 };
        const pan = { x: 30, y: -10 };
        const before = { x: (anchor.x - centre.x - pan.x) / 0.5, y: (anchor.y - centre.y - pan.y) / 0.5 };
        const next = panAbout(anchor, centre, pan, 0.5, 2);
        const after = onScreen(before, centre, next, 2);
        expect(after.x).toBeCloseTo(anchor.x);
        expect(after.y).toBeCloseTo(anchor.y);
    });

    it("pinch: the point under the fingers follows their midpoint as they spread and move", () => {
        const startMid = { x: 420, y: 380 };
        const startPan = { x: 0, y: 0 };
        const picturePoint = { x: (startMid.x - centre.x) / 0.4, y: (startMid.y - centre.y) / 0.4 };
        const mid = { x: 460, y: 300 };
        const pan = pinchPan(startMid, startPan, 0.4, mid, 1.6, centre);
        const landed = onScreen(picturePoint, centre, pan, 1.6);
        expect(landed.x).toBeCloseTo(mid.x);
        expect(landed.y).toBeCloseTo(mid.y);
    });

    it("a trackpad pinch zooms one to one with the fingers", () => {
        // Chromium reports a pinch step of scale s as deltaY = -100·ln(s).
        for (const s of [1.02, 1.1, 0.95]) {
            expect(wheelZoomFactor(-100 * Math.log(s))).toBeCloseTo(s, 6);
        }
    });

    it("a mouse wheel notch with Ctrl is a moderate step, not a jump of almost three", () => {
        const zoomIn = wheelZoomFactor(-100);
        expect(zoomIn).toBeGreaterThan(1.2);
        expect(zoomIn).toBeLessThan(1.5);
        expect(wheelZoomFactor(3, 1)).toBeCloseTo(wheelZoomFactor(30));
    });

    it("keeps the picture over the frame, centred on an axis where it is smaller", () => {
        const natural = { width: 2000, height: 500 };
        const frame = { width: 1000, height: 800 };
        expect(clampPan({ x: 5000, y: 300 }, natural, 1, frame)).toEqual({ x: 500, y: 0 });
        expect(clampPan({ x: -5000, y: -300 }, natural, 1, frame)).toEqual({ x: -500, y: 0 });
    });

    it("fits without enlarging, and zooming in from fit always gets closer", () => {
        expect(fitScale({ width: 4000, height: 2000 }, { width: 1000, height: 800 })).toBe(0.25);
        expect(fitScale({ width: 200, height: 100 }, { width: 1000, height: 800 })).toBe(1);
        expect(zoomInTarget(0.25)).toBe(1);
        expect(zoomInTarget(0.8)).toBeCloseTo(1.6);
        expect(zoomInTarget(1)).toBe(2);
        expect(zoomInTarget(6)).toBe(MAX_SCALE);
    });
});

// @vitest-environment jsdom
import { scrollSideways } from "@/lib/wheel";
import { describe, expect, it } from "vitest";

/**
 * The wheel a tab strip reads sideways.
 *
 * Two of these are about what it *does not* do, which is the half that is easy to lose: a strip that
 * cancels every wheel crossing it stops the window scrolling, and one that also acts on a trackpad's
 * own horizontal component moves twice as far as the fingers did.
 */

/** A scroller 300px wide holding 900px of tabs, since jsdom lays nothing out. */
function viewport(overflow = 600, scrollLeft = 0): HTMLElement {
    const element = document.createElement("div");
    Object.defineProperties(element, {
        clientWidth: { value: 300 },
        scrollWidth: { value: 300 + overflow },
        scrollLeft: { value: scrollLeft, writable: true }
    });
    return element;
}

function wheel(init: WheelEventInit): WheelEvent {
    return new WheelEvent("wheel", { cancelable: true, ...init });
}

describe("scrollSideways", () => {
    it("moves the row by a vertical wheel, and keeps the gesture", () => {
        const row = viewport();
        const event = wheel({ deltaY: 120 });

        expect(scrollSideways(row, event)).toBe(true);
        expect(row.scrollLeft).toBe(120);
        expect(event.defaultPrevented).toBe(true);
    });

    it("goes back the other way", () => {
        const row = viewport(600, 200);
        expect(scrollSideways(row, wheel({ deltaY: -120 }))).toBe(true);
        expect(row.scrollLeft).toBe(80);
    });

    it("reads a delta in lines and one in screens", () => {
        const lines = viewport();
        // Firefox's notch: three lines, which taken literally would move the strip by three pixels.
        scrollSideways(lines, wheel({ deltaY: 3, deltaMode: 1 }));
        expect(lines.scrollLeft).toBe(48);

        const screens = viewport();
        scrollSideways(screens, wheel({ deltaY: 1, deltaMode: 2 }));
        expect(screens.scrollLeft).toBe(300);
    });

    it("stops at either end", () => {
        const start = viewport(600, 0);
        expect(scrollSideways(start, wheel({ deltaY: -400 }))).toBe(false);
        expect(start.scrollLeft).toBe(0);

        const end = viewport(600, 600);
        const event = wheel({ deltaY: 400 });
        expect(scrollSideways(end, event)).toBe(false);
        expect(end.scrollLeft).toBe(600);
        // Not cancelled: a strip that has nothing left to give hands the wheel to the page behind it.
        expect(event.defaultPrevented).toBe(false);
    });

    it("leaves a row that fits alone", () => {
        const row = viewport(0);
        const event = wheel({ deltaY: 120 });

        expect(scrollSideways(row, event)).toBe(false);
        expect(event.defaultPrevented).toBe(false);
    });

    it("leaves a gesture that is already going sideways alone", () => {
        const row = viewport();
        // A trackpad swipe: the browser scrolls the viewport with this one by itself.
        expect(scrollSideways(row, wheel({ deltaX: 90, deltaY: 12 }))).toBe(false);
        expect(row.scrollLeft).toBe(0);
    });
});

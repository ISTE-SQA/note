// @vitest-environment jsdom
import { focusWasWalkedHere, lastGesture, tooltipMayOpen } from "../src/lib/gesture.js";
import { describe, expect, it } from "vitest";

/**
 * The reading a tooltip takes before it opens: did the user ask for this?
 *
 * The case the module exists for is the one at the bottom — a key that is not a navigation key, which
 * is what closes a dialog, and what therefore hands the focus back to the button that opened it. That
 * focus is indistinguishable from a Tab to anything looking at the event, and a tooltip opened by it
 * has nothing left that would ever close it.
 */

/** jsdom has no `PointerEvent`; a `MouseEvent` under the pointer's name is what the shell's own tests use. */
function pointer(type: "pointermove" | "pointerdown"): void {
    document.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true }));
}

function press(key: string): void {
    document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, composed: true }));
}

describe("the last gesture", () => {
    it("is a pointer exploring, which a tooltip may answer", () => {
        pointer("pointermove");
        expect(lastGesture()).toBe("hover");
        expect(tooltipMayOpen()).toBe(true);
        expect(focusWasWalkedHere()).toBe(false);
    });

    it("is a press, which is the user answering the tooltip's question themselves", () => {
        pointer("pointerdown");
        expect(lastGesture()).toBe("press");
        expect(tooltipMayOpen()).toBe(false);
    });

    it("is the keyboard walking the focus, which asks for the next control's label", () => {
        press("Tab");
        expect(focusWasWalkedHere()).toBe(true);
        expect(tooltipMayOpen()).toBe(true);

        press("ArrowDown");
        expect(focusWasWalkedHere()).toBe(true);
    });

    it("is not the Escape that closes a dialog, whatever that hands the focus back to", () => {
        press("Tab");
        press("Escape");
        expect(lastGesture()).toBe("type");
        expect(focusWasWalkedHere()).toBe(false);
        expect(tooltipMayOpen()).toBe(false);
    });

    it("reads Shift+Tab as the Tab, not as the modifier before it", () => {
        press("Shift");
        press("Tab");
        expect(focusWasWalkedHere()).toBe(true);
    });
});

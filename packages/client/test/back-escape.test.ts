// @vitest-environment jsdom
import { pressBack } from "@/state/back";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The phone's back over a dialog is an Escape (`state/back.ts`), and a layer that keeps back for a
 * step of its own cancels it — Settings on a phone, going from a section to the list. That only works
 * if the Escape can be cancelled: one made without `cancelable` ignored `preventDefault()`, and reka
 * closed the whole dialog (reported 2026-10-14, and again after that fix shipped on 2026-10-19).
 */
describe("pressBack over a layer", () => {
    afterEach(() => {
        document.body.innerHTML = "";
    });

    it("sends an Escape the layer can keep for itself", () => {
        document.body.innerHTML = "<div data-dismissable-layer></div>";
        let seen: KeyboardEvent | undefined;
        const listener = (event: KeyboardEvent) => {
            event.preventDefault();
            seen = event;
        };
        document.addEventListener("keydown", listener);
        try {
            expect(pressBack()).toBe(true);
        } finally {
            document.removeEventListener("keydown", listener);
        }
        expect(seen?.key).toBe("Escape");
        expect(seen?.defaultPrevented).toBe(true);
    });
});

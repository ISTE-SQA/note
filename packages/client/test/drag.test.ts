// @vitest-environment jsdom
import { leftElement } from "@/state/drag";
import { describe, expect, it } from "vitest";

/**
 * `dragleave` is `mouseout`, not `mouseleave`: it bubbles, and it fires on every step between an
 * element's own children. Every drop indicator in the shell is taken down on leave, so this one
 * predicate is what decides whether a line sits still while the pointer crosses a row or blinks all
 * the way across it.
 */
describe("leftElement", () => {
    function leave(from: Element, to: EventTarget | null): DragEvent {
        // `currentTarget` is only set while an event is being dispatched, so it is stated here the way
        // the handler would see it.
        return { currentTarget: from, relatedTarget: to } as unknown as DragEvent;
    }

    it("is not a leave when the pointer moves to a child", () => {
        const row = document.createElement("div");
        const label = document.createElement("span");
        row.append(label);
        expect(leftElement(leave(row, label))).toBe(false);
    });

    it("is a leave when the pointer moves to something outside", () => {
        const row = document.createElement("div");
        const elsewhere = document.createElement("div");
        expect(leftElement(leave(row, elsewhere))).toBe(true);
    });

    it("is a leave when there is nothing to move to — another window, or a shadow boundary", () => {
        expect(leftElement(leave(document.createElement("div"), null))).toBe(true);
    });
});

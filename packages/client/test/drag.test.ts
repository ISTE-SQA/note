// @vitest-environment jsdom
import { dragging, dropIndicator, leftElement } from "@/state/drag";
import { effectScope, nextTick } from "vue";
import { afterEach, describe, expect, it } from "vitest";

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

/**
 * The other half of taking an indicator down: `dragleave` covers the pointer moving away, and this
 * covers the drag simply ending — Escape, a drop outside the window, a drop into another application.
 * None of those reaches the target the pointer was over, which is how a folder was left wearing a blue
 * ring and a row a blue line, until something unrelated happened to send a leave.
 */
describe("dropIndicator", () => {
    afterEach(() => {
        dragging.value = false;
    });

    it("takes itself down when the drag ends, wherever it ended", async () => {
        const scope = effectScope();
        const position = scope.run(() => dropIndicator<"before" | "after" | undefined>(undefined))!;
        const ringed = scope.run(() => dropIndicator(false))!;

        dragging.value = true;
        position.value = "after";
        ringed.value = true;
        await nextTick();
        expect(position.value).toBe("after");

        // No `dragleave` and no `drop` on this target: the drag just stopped.
        dragging.value = false;
        await nextTick();
        expect(position.value).toBeUndefined();
        expect(ringed.value).toBe(false);

        scope.stop();
    });

    it("stops watching with the component that made it", async () => {
        const scope = effectScope();
        const position = scope.run(() => dropIndicator<string | undefined>(undefined))!;
        scope.stop();

        dragging.value = true;
        position.value = "after";
        dragging.value = false;
        await nextTick();
        // A row that has been scrolled out of a virtual list is not still answering for itself.
        expect(position.value).toBe("after");
    });
});

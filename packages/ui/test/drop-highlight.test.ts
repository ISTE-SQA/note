// @vitest-environment jsdom
import { useDropHighlight, type DropHighlight } from "../src/lib/drop-highlight.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref, type EffectScope } from "vue";

/**
 * The one "let go here" outline (`[data-note-dropping]`): which of nested surfaces is lit, and that it
 * always goes out again.
 */

let scope: EffectScope;
beforeEach(() => {
    scope = effectScope();
});
afterEach(() => {
    scope.stop();
    vi.useRealTimers();
});

/** A surface with the highlight, made inside the test's scope (it registers an unmount hook). */
function surface(parent?: HTMLElement): { element: HTMLElement; highlight: DropHighlight } {
    const element = document.createElement("div");
    (parent ?? document.body).append(element);
    const highlight = scope.run(() => useDropHighlight(ref(element)))!;
    return { element, highlight };
}

/** A `dragover` that bubbles from `target` through its ancestors' handlers, innermost first. */
function dragOver(...handlers: ((event: DragEvent) => void)[]): void {
    const event = new Event("dragover") as DragEvent;
    for (const handle of handlers) {
        handle(event);
    }
}

describe("a drop target's outline", () => {
    it("is lit while a drag it accepts is over it, and not for one it refuses", () => {
        const { highlight } = surface();
        dragOver((event) => highlight.over(event, true));
        expect(highlight.dropping.value).toBe(true);
        dragOver((event) => highlight.over(event, false));
        expect(highlight.dropping.value).toBe(false);
    });

    it("lights only the innermost of nested targets", () => {
        const outer = surface();
        const inner = surface(outer.element);
        dragOver(
            (event) => inner.highlight.over(event, true),
            (event) => outer.highlight.over(event, true)
        );
        expect(inner.highlight.dropping.value).toBe(true);
        expect(outer.highlight.dropping.value).toBe(false);

        // Over the outer surface only: it takes over.
        dragOver((event) => outer.highlight.over(event, true));
        expect(outer.highlight.dropping.value).toBe(true);
    });

    it("goes out when the drag leaves the surface, not when it crosses a child", () => {
        const { element, highlight } = surface();
        const child = document.createElement("span");
        element.append(child);
        dragOver((event) => highlight.over(event, true));

        element.dispatchEvent(Object.assign(new Event("dragleave"), { relatedTarget: child }));
        expect(highlight.dropping.value).toBe(true);
        element.dispatchEvent(Object.assign(new Event("dragleave"), { relatedTarget: document.body }));
        expect(highlight.dropping.value).toBe(false);
    });

    it("goes out on a drop inside it, even one an inner handler stopped", () => {
        const { element, highlight } = surface();
        const child = document.createElement("span");
        element.append(child);
        child.addEventListener("drop", (event) => event.stopPropagation());
        dragOver((event) => highlight.over(event, true));

        child.dispatchEvent(new Event("drop", { bubbles: true }));
        expect(highlight.dropping.value).toBe(false);
    });

    it("goes out on its own when the drag goes quiet", () => {
        vi.useFakeTimers();
        const { highlight } = surface();
        dragOver((event) => highlight.over(event, true));
        vi.advanceTimersByTime(2_000);
        expect(highlight.dropping.value).toBe(false);
    });
});

// @vitest-environment jsdom
import { createSizeGrip, createSizeGrips, showWidth } from "../src/editor/embed-resize";
import { describe, expect, it } from "vitest";

/**
 * Resizing a **picture**, which is the one thing in a document whose height is not its own business:
 * it is decided by its width, so the bottom edge and the corner are as meaningful to drag as the side
 * (`EmbedShape.keepsAspect`).
 *
 * All three write the same thing — a width, as a percentage of the column — because that is all the
 * document stores. What differs is how far the pointer has to travel to mean a given width, and that
 * is arithmetic on the proportions measured when the pointer went down.
 */

/** The `.cm-note-embed-block` a grip measures its 100% against, with a thing of known size in it. */
function frame(width: number, height: number): { wrapper: HTMLElement; sized: HTMLElement } {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-note-embed-block";
    wrapper.getBoundingClientRect = () =>
        ({ width: 1000, height, top: 0, left: 0, right: 1000, bottom: height }) as DOMRect;
    const sized = document.createElement("div");
    sized.getBoundingClientRect = () => ({ width, height, top: 0, left: 0, right: width, bottom: height }) as DOMRect;
    wrapper.append(sized);
    document.body.append(wrapper);
    return { wrapper, sized };
}

/**
 * Drags a handle by `(dx, dy)` and answers with the width it committed.
 *
 * jsdom has no `PointerEvent` and no pointer capture, so the events are `MouseEvent`s under the
 * pointer names and the two capture calls are stubbed. Neither is what is under test: the handle's
 * own bookkeeping is the same either way, and what this file is about is the number that comes out.
 */
function drag(grip: HTMLElement, dx: number, dy: number): number | undefined {
    Object.assign(grip, { setPointerCapture: () => {}, releasePointerCapture: () => {} });
    grip.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 400, clientY: 300 }));
    grip.dispatchEvent(new MouseEvent("pointermove", { clientX: 400 + dx, clientY: 300 + dy }));
    grip.dispatchEvent(new MouseEvent("pointerup", { clientX: 400 + dx, clientY: 300 + dy }));
    return committed;
}

let committed: number | undefined;

function handle(edge: "inline" | "block" | "corner", sized: HTMLElement, wrapper: HTMLElement): HTMLElement {
    committed = undefined;
    const grip = createSizeGrip({
        edge,
        measure: () => sized,
        preview: () => {},
        commit: (width) => {
            committed = width;
        }
    });
    wrapper.append(grip);
    return grip;
}

describe("dragging a picture by one of its three handles", () => {
    /** A 400×200 picture in a 1000px column: 40% to start with, and 4 pixels to the percent. */
    it("takes the side handle at its horizontal travel, and ignores the other axis", () => {
        const { wrapper, sized } = frame(400, 200);
        expect(drag(handle("inline", sized, wrapper), 100, -160)).toBe(50);
    });

    /**
     * The bottom edge moves the height, and the width follows it: 100px taller on a 2:1 picture is
     * 200px wider, which is 20 points of a 1000px column on top of the 40 it had.
     */
    it("takes the bottom handle through the proportions it measured", () => {
        const { wrapper, sized } = frame(400, 200);
        expect(drag(handle("block", sized, wrapper), 0, 100)).toBe(60);
    });

    /**
     * The corner projects the travel onto the diagonal the picture is being dragged along, so a hand
     * moving parallel to that diagonal moves the picture with it and a hand moving across it does
     * almost nothing. Straight down-right by (100, 50) on a 2:1 picture is exactly along the
     * diagonal — 100 pixels wider, ten points of the column.
     */
    it("takes the corner along the diagonal", () => {
        const { wrapper, sized } = frame(400, 200);
        expect(drag(handle("corner", sized, wrapper), 100, 50)).toBe(50);
    });

    it("gives the corner nothing for a drag square across that diagonal", () => {
        const { wrapper, sized } = frame(400, 200);
        // (50, -100) is perpendicular to (400, 200): the projection is zero and the width is unchanged.
        expect(drag(handle("corner", sized, wrapper), 50, -100)).toBe(40);
    });

    it("never goes below the minimum or past the column, however far the hand travels", () => {
        const { wrapper, sized } = frame(400, 200);
        expect(drag(handle("corner", sized, wrapper), 4000, 2000)).toBe(100);
        expect(drag(handle("block", sized, wrapper), 0, -4000)).toBe(10);
    });

    /** Double-clicking a handle clears the width, and that has to be true of all three of them. */
    it("clears the width on a double click, from any of the three", () => {
        const { wrapper, sized } = frame(400, 200);
        for (const edge of ["inline", "block", "corner"] as const) {
            const grip = handle(edge, sized, wrapper);
            committed = 42;
            grip.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
            expect(committed, `the ${edge} handle`).toBeUndefined();
        }
    });
});

describe("the width a host writes onto a card", () => {
    /**
     * The third property is the half of a resize that happens on the other side of a shadow boundary:
     * a container that draws itself at its own size has to be told that a size was chosen for it, or
     * the card is narrowed and the picture inside it is not.
     */
    it("is said to the container inside as well as to the card", () => {
        const card = document.createElement("div");
        showWidth(card, 45);
        expect(card.style.inlineSize).toBe("45%");
        expect(card.style.maxInlineSize).toBe("45%");
        expect(card.style.getPropertyValue("--note-embed-inline-size")).toBe("100%");
    });

    it("hands the size back when the width is cleared, rather than leaving the last one behind", () => {
        const card = document.createElement("div");
        showWidth(card, 45);
        showWidth(card, undefined);
        expect(card.style.inlineSize).toBe("");
        expect(card.style.getPropertyValue("--note-embed-inline-size")).toBe("auto");
    });
});

describe("the handles a resizable thing is given", () => {
    it("are the side, the bottom and the corner, with the corner drawn last", () => {
        const grips = createSizeGrips({ measure: () => null, preview: () => {}, commit: () => {} });
        expect(grips.map((grip) => grip.className)).toEqual([
            "cm-note-size-grip cm-note-size-grip-inline",
            "cm-note-size-grip cm-note-size-grip-block",
            "cm-note-size-grip cm-note-size-grip-corner"
        ]);
    });
});

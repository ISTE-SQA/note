import { computed, ref, shallowRef, type ComputedRef } from "vue";

/**
 * Space a container has claimed, and which the shell's floating chrome must keep out of (ADR 0016).
 *
 * The shell draws the agent's button over the bottom right corner of the panes. Inside a pane, that
 * corner belongs to whatever plugin is rendering there, and often has something in it: a composer's
 * Send button, a canvas's help button, a viewer's page controls. Nothing about a plugin's own layout
 * tells it where the shell's chrome is, and nothing about the shell tells it what a plugin has drawn —
 * so the plugin points at the element (`ctx.ui.reserve`) and this measures it.
 *
 * **Rectangles, not a height.** "Reserve 4rem at the bottom" is the wrong shape of answer: a composer
 * with a `max-inline-size` occupies the middle of the pane and leaves both corners free, and a help
 * button occupies one corner and nothing else. What the shell needs to know is the box, so that is
 * what it asks for and what it measures.
 *
 * **The box you drew, not the strip that positions it** (ADR 0017). A reservation names the thing that
 * can be seen and clicked — the card, the row, the island — never the full-width bar around it. Two
 * things follow, and both were wrong before it was written down: the corner of a wide pane stays free,
 * because a capped composer really does leave it free; and the gap kept above every reservation is one
 * distance, rather than one distance plus however much padding each author happened to point at.
 *
 * **Measured, not declared.** Every reservation is a live element. A box that grows as somebody types,
 * a control that moves when the sidebar is dragged, a panel that appears with a selection — all of it
 * is the same code path, because the answer is always `getBoundingClientRect()` at the moment it is
 * asked for. That is also why this can never drift out of step with what is on screen, which a number
 * passed once always eventually does.
 */

/** A reserved box in viewport coordinates — the only frame the shell and a shadow root share. */
export interface ReservedBox {
    top: number;
    right: number;
    bottom: number;
    left: number;
}

const elements = shallowRef<HTMLElement[]>([]);
/** Bumped whenever anything moves, so the boxes below are recomputed and nothing else is. */
const generation = ref(0);

/**
 * One observer for every reserved element. `ResizeObserver` catches the composer growing a line; a
 * pane being dragged narrower resizes the elements inside it too, so the same observer catches that.
 * What it does not catch is an element that *moves* without changing size — which is why the window's
 * own resize and the pane layout both bump the generation as well (`observeLayout`).
 */
let sizes: ResizeObserver | undefined;

function observer(): ResizeObserver {
    // Built on the first reservation rather than on import: this module is also read by a unit test
    // and by the render service's page, neither of which has a `ResizeObserver` at module scope.
    sizes ??= new ResizeObserver(() => {
        generation.value += 1;
    });
    return sizes;
}

export function reserveSpace(element: HTMLElement): () => void {
    elements.value = [...elements.value, element];
    observer().observe(element);
    generation.value += 1;
    return () => {
        observer().unobserve(element);
        elements.value = elements.value.filter((known) => known !== element);
        generation.value += 1;
    };
}

/**
 * Whether an element is actually being shown.
 *
 * `getClientRects()` is not enough here, and the reason is one of the shell's own decisions: a pane
 * hides its inactive tabs with `visibility: hidden` rather than `display: none`, precisely so their
 * layout boxes — and therefore their scroll offsets — survive being looked away from. Those boxes are
 * still measurable, so a chat left open in a background tab went on reserving the corner of a pane
 * showing a document. `checkVisibility` is the question that has the right answer, and it sees through
 * shadow roots, which `closest("[inert]")` does not.
 */
function onScreen(element: HTMLElement): boolean {
    if (!element.isConnected) {
        return false;
    }
    if (typeof element.checkVisibility === "function") {
        return element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    }
    return element.getClientRects().length > 0;
}

/**
 * Every reservation, as boxes, right now.
 *
 * A view in a background tab keeps its reservation registered — tearing it down and putting it back on
 * every tab switch would be work for no one — and is simply not measured while it is out of sight.
 */
export const reservedBoxes: ComputedRef<ReservedBox[]> = computed(() => {
    void generation.value;
    const boxes: ReservedBox[] = [];
    for (const element of elements.value) {
        if (!onScreen(element)) {
            continue;
        }
        const box = element.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) {
            boxes.push({ top: box.top, right: box.right, bottom: box.bottom, left: box.left });
        }
    }
    return boxes;
});

/** Re-measures on the next frame. For callers that changed the layout themselves. */
export function remeasureReserved(): void {
    requestAnimationFrame(() => {
        generation.value += 1;
    });
}

/**
 * Watches the things that move a reservation without resizing it: the window, and the pane area
 * (dragging the sidebar, splitting a pane, opening the agent's column). Called once by the shell.
 */
export function observeLayout(area: HTMLElement): () => void {
    const bump = (): void => {
        generation.value += 1;
    };
    const observer = new ResizeObserver(bump);
    observer.observe(area);
    window.addEventListener("resize", bump);
    return () => {
        observer.disconnect();
        window.removeEventListener("resize", bump);
    };
}

/**
 * Where a floating control of this size may sit, given what has been reserved.
 *
 * Pure, and the only geometry in here worth testing. The control wants the bottom right corner of
 * `area`; if a reservation overlaps it there, it climbs above the highest one it touches and asks
 * again, because clearing one box can move it into another. Climbing rather than sliding sideways is
 * deliberate: the corner is where the button belongs, and a control that wanders along the bottom edge
 * of the window is harder to find again than one that is simply a little higher up.
 *
 * The result is an offset from the bottom of the area, so the caller animates one number.
 */
export function clearanceAbove(
    area: ReservedBox,
    boxes: readonly ReservedBox[],
    control: { width: number; height: number; inset: number; gap: number }
): number {
    let bottom = control.inset;
    const right = area.right - control.inset;
    const left = right - control.width;
    for (let step = 0; step < 8; step += 1) {
        const top = area.bottom - bottom - control.height;
        const overlapping = boxes.filter(
            (box) => box.left < right && box.right > left && box.top < area.bottom - bottom && box.bottom > top
        );
        if (overlapping.length === 0) {
            return bottom;
        }
        const highest = Math.min(...overlapping.map((box) => box.top));
        bottom = area.bottom - highest + control.gap;
    }
    return bottom;
}

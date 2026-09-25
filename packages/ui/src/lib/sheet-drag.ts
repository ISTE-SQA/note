/**
 * A panel at the bottom edge moves with the finger, the way Android's own bottom sheets do.
 *
 * Both kinds of panel the phone has — `BottomSheet` and a menu marked `note-phone-sheet`
 * (`@note/ui/base.css`) — used to be fixed boxes: they opened at their size, a list longer than 70% of
 * the screen scrolled inside that box however hard it was pushed, and the only ways out were a tap on
 * the dim or Back. "It does not behave at all like the regular Android one" (2026-09-25). What Android
 * does (Material's modal `BottomSheetBehavior`), and what this now does:
 *
 * - **It opens at its peek height** — its natural size, capped as before — and a sheet that has more
 *   in it than that **grows first and scrolls second**: pushing the handle or the list upwards lifts
 *   the panel towards the top of the screen, and only once it is as tall as it can be (or as tall as
 *   its content) does the list scroll.
 * - **It follows the finger down.** From a list scrolled to its top, or from the handle, a drag down
 *   moves the panel with the finger. Let go and it settles to the nearest resting height — full or
 *   peek — or goes away, if it was pulled below half its peek height or flung downwards. A small pull
 *   is therefore nothing: the panel springs back, which is the "moved down a bit before hiding" a
 *   fixed box never allowed.
 * - **A fling decides**: a quick flick up opens it fully, a quick flick down goes one step down —
 *   from full to peek, from peek to gone.
 *
 * **One listener on the document**, rather than a component per panel, because half of these panels
 * are not ours to render: a `note-phone-sheet` is reka's menu content, restyled by a class, with items
 * declared wherever the menu is. Touch events are composed, so a panel inside a plugin's shadow root is
 * found through `composedPath()` from here as well. **Touch events rather than pointer events**, because
 * the choice between "move the panel" and "scroll the list" has to be made on the first few pixels of
 * the gesture and then *held*: a pointer stream is cancelled the moment the browser starts a scroll,
 * whereas a `touchmove` can still be refused (`preventDefault`) until then.
 *
 * Going away is an Escape to the panel, which every one of them already answers — reka's dismissable
 * layer closes the menu or the dialog, and Back's bookkeeping sees the same close it sees for a tap on
 * the dim.
 */

const SHEET = '.note-phone-sheet, [data-slot="bottom-sheet"]';

/** How far a finger moves before the gesture is decided, below the browser's own scroll slop. */
const SLOP = 6;

/** px/ms: faster than this on release is a fling, and decides the state on its own. */
const FLING = 0.5;

/** What a fully open panel leaves of the screen above it, so it still reads as a panel over a page. */
const TOP_GAP = 16;

const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const DURATION = 240;

/** The peek height each panel opened at, so a panel pulled to full knows where to come back to. */
const peeks = new WeakMap<HTMLElement, number>();

interface Drag {
    sheet: HTMLElement;
    /** The scroller the finger is in, whose position decides between moving the panel and scrolling. */
    scroller?: HTMLElement;
    startX: number;
    startY: number;
    mode: "pending" | "drag";
    /** How much of the panel shows, at the start of the drag and now. */
    base: number;
    visible: number;
    peek: number;
    full: number;
    /** The panel's height outside its bounded list: its handle, its title, its padding. */
    chrome: number;
    samples: { y: number; t: number }[];
}

export function installSheetDrag(root: Document = document): () => void {
    let drag: Drag | undefined;

    const start = (event: TouchEvent): void => {
        drag = undefined;
        if (event.touches.length !== 1 || !root.documentElement.hasAttribute("data-phone")) {
            return;
        }
        let sheet: HTMLElement | undefined;
        let scroller: HTMLElement | undefined;
        for (const node of event.composedPath()) {
            if (!(node instanceof HTMLElement)) {
                continue;
            }
            // The innermost panel: a submenu over its parent is the one under the finger.
            if (node.matches(SHEET)) {
                sheet = node;
                break;
            }
            scroller ??= scrollable(node) ? node : undefined;
        }
        if (!sheet) {
            return;
        }
        scroller ??= scrollable(sheet) ? sheet : undefined;
        const touch = event.touches[0]!;
        const rect = sheet.getBoundingClientRect();
        const expanded = sheet.hasAttribute("data-sheet-expanded");
        const peek = expanded ? (peeks.get(sheet) ?? rect.height) : rect.height;
        peeks.set(sheet, peek);
        // The list that bounds the panel's height: the outermost scroll area in it, or the panel.
        const body = sheet.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? sheet;
        const overflow = Math.max(
            body.scrollHeight - body.clientHeight,
            scroller ? scroller.scrollHeight - scroller.clientHeight : 0
        );
        const full = Math.max(rect.height, Math.min(rect.height + overflow, rect.bottom - TOP_GAP));
        drag = {
            sheet,
            scroller,
            startX: touch.clientX,
            startY: touch.clientY,
            mode: "pending",
            base: rect.height,
            visible: rect.height,
            peek: Math.min(peek, full),
            full,
            chrome: body === sheet ? 0 : rect.height - body.clientHeight,
            samples: []
        };
    };

    const move = (event: TouchEvent): void => {
        const current = drag;
        const touch = event.touches[0];
        if (!current || !touch) {
            return;
        }
        const dy = touch.clientY - current.startY;
        if (current.mode === "pending") {
            const dx = touch.clientX - current.startX;
            if (Math.abs(dy) < SLOP && Math.abs(dx) < SLOP) {
                return;
            }
            const atTop = !current.scroller || current.scroller.scrollTop <= 0;
            const take = Math.abs(dy) > Math.abs(dx) && (dy > 0 ? atTop : current.base < current.full - 1);
            if (!take || !event.cancelable) {
                drag = undefined;
                return;
            }
            current.mode = "drag";
            // From here, so the panel does not jump by the slop.
            current.startY = touch.clientY;
        }
        event.preventDefault();
        const now = performance.now();
        current.samples.push({ y: touch.clientY, t: now });
        while (current.samples.length > 2 && now - current.samples[0]!.t > 100) {
            current.samples.shift();
        }
        place(current, current.base - (touch.clientY - current.startY));
    };

    const end = (): void => {
        const current = drag;
        drag = undefined;
        if (!current || current.mode !== "drag") {
            return;
        }
        swallowNextClick();
        const first = current.samples[0];
        const last = current.samples.at(-1);
        const velocity = first && last && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
        const { visible, peek, full } = current;
        let target: "full" | "peek" | "gone";
        if (velocity < -FLING) {
            target = "full";
        } else if (velocity > FLING) {
            target = visible > peek + 1 ? "peek" : "gone";
        } else {
            const projected = visible - velocity * 150;
            target =
                projected < peek / 2 ? "gone" : Math.abs(projected - full) < Math.abs(projected - peek) ? "full" : "peek";
        }
        if (target === "full" && full <= peek + 1) {
            target = "peek";
        }
        settle(current, target);
    };

    root.addEventListener("touchstart", start, { capture: true, passive: true });
    root.addEventListener("touchmove", move, { capture: true, passive: false });
    root.addEventListener("touchend", end, { capture: true });
    root.addEventListener("touchcancel", end, { capture: true });
    return () => {
        root.removeEventListener("touchstart", start, { capture: true });
        root.removeEventListener("touchmove", move, { capture: true });
        root.removeEventListener("touchend", end, { capture: true });
        root.removeEventListener("touchcancel", end, { capture: true });
    };
}

function scrollable(element: HTMLElement): boolean {
    if (element.scrollHeight <= element.clientHeight + 1) {
        return false;
    }
    const overflow = getComputedStyle(element).overflowY;
    return overflow === "auto" || overflow === "scroll";
}

/** Above the peek the panel grows; below it, it slides down whole. */
function place(drag: Drag, visible: number): void {
    drag.visible = Math.max(0, Math.min(visible, drag.full));
    const height = Math.max(drag.visible, drag.peek);
    const { sheet } = drag;
    sheet.style.transition = "none";
    size(sheet, height, drag.chrome);
    sheet.style.transform = height > drag.visible ? `translateY(${height - drag.visible}px)` : "";
}

function size(sheet: HTMLElement, height: number, chrome: number): void {
    sheet.style.setProperty("max-height", "none", "important");
    sheet.style.setProperty("height", `${height}px`, "important");
    // Read by the bounded lists inside (`--scroll-area-bound`, `BottomSheet`'s body), so they grow too.
    sheet.style.setProperty("--note-sheet-body", `${height - chrome}px`);
}

function settle(drag: Drag, target: "full" | "peek" | "gone"): void {
    const { sheet } = drag;
    const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : DURATION;
    sheet.style.transition = `height ${duration}ms ${EASE}, transform ${duration}ms ${EASE}`;
    const after = (then: () => void): void => void setTimeout(then, duration + 20);

    if (target === "gone") {
        const height = Math.max(drag.visible, drag.peek);
        sheet.style.transform = `translateY(${height}px)`;
        after(() => {
            // Already off the screen: its exit animation would bring it back to slide it out again.
            sheet.style.setProperty("animation", "none", "important");
            sheet.dispatchEvent(
                new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true })
            );
        });
        return;
    }
    sheet.style.transform = "";
    if (target === "full") {
        size(sheet, drag.full, drag.chrome);
        sheet.setAttribute("data-sheet-expanded", "");
        return;
    }
    size(sheet, drag.peek, drag.chrome);
    sheet.removeAttribute("data-sheet-expanded");
    after(() => {
        if (sheet.hasAttribute("data-sheet-expanded")) {
            return;
        }
        // Back to its own size, so content that changes while it is open is measured as before.
        for (const property of ["max-height", "height", "--note-sheet-body", "transition"]) {
            sheet.style.removeProperty(property);
        }
    });
}

/** A drag that ends over a row is not a tap on the row. */
function swallowNextClick(): void {
    const swallow = (click: MouseEvent): void => {
        click.preventDefault();
        click.stopImmediatePropagation();
        release();
    };
    const release = (): void => globalThis.removeEventListener("click", swallow, true);
    globalThis.addEventListener("click", swallow, true);
    setTimeout(release, 400);
}

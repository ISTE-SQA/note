/**
 * A panel at the bottom edge moves with the finger, the way Android's own bottom sheets do.
 *
 * Both kinds of panel the phone has — `BottomSheet` and a menu marked `note-phone-sheet`
 * (`@note/ui/base.css`) — used to be fixed boxes: they opened at their size, a list longer than 70% of
 * the screen scrolled inside that box however hard it was pushed, and the only ways out were a tap on
 * the dim or Back. "It does not behave at all like the regular Android one" (2026-09-25).
 *
 * **The panel is laid out at its full height from the moment it opens, and only ever moves.** The
 * stylesheet gives it the height its content wants, up to nearly the whole screen, and pushes it down
 * (`translate`) so that at most 70% of the screen shows — its *peek*. Once dragged, a menu is moved by
 * `top` rather than translated, for the submenu's sake (`base.css` says why). Nothing about its layout changes
 * after that: the list inside is as tall as it will ever be, so its scrollbar is the same bar at peek
 * and at full height. The first version grew the box as it was pulled, which re-laid the list out on
 * every frame and made its scrollbar change size under the finger ("the place should have always been
 * there and just shown").
 *
 * **Moving the panel and scrolling its list are one gesture** — Android's nested scrolling. A finger
 * going up first lifts the panel until it is fully open and then, in the same movement, scrolls the
 * list; going down first scrolls the list back to its top and then carries the panel down. Letting go
 * while the panel is between resting places settles it: fully open, at its peek, or gone — gone when
 * it was pulled below half its peek or flung down. A small pull is therefore nothing: it springs back.
 * Letting go while only the list was moving keeps the list moving and slows it down, as a scroll does.
 *
 * **One listener on the document**, rather than a component per panel, because half of these panels
 * are not ours to render: a `note-phone-sheet` is reka's menu content, restyled by a class, with items
 * declared wherever the menu is. Touch events are composed, so a panel inside a plugin's shadow root is
 * found through `composedPath()` from here as well. **Touch events, and every vertical gesture on a
 * panel is taken** (`preventDefault`): the browser's own scroll cannot hand a gesture over to the panel
 * halfway through, and that hand-over is the whole behaviour.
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

/** The share of the screen a panel shows when it opens. Mirrors the `translate` in `base.css`. */
const PEEK = 0.7;

/** How quickly a list let go of slows down, per millisecond — a scroll's friction. */
const FRICTION = 0.997;

const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const DURATION = 240;

/** One touch on a panel, from the moment it lands until it is let go. */
interface Drag {
    sheet: HTMLElement;
    /** The list the finger is in, which takes what the panel does not. */
    scroller?: HTMLElement;
    startX: number;
    startY: number;
    lastY: number;
    mode: "pending" | "drag";
    /** The panel's height, which does not change, and how far it is pushed down now. */
    height: number;
    offset: number;
    /** The offset at which it shows its peek. */
    peek: number;
    /** Whether this gesture has moved the panel at all, or only the list. */
    moved: boolean;
    /** Nothing moved, but a list that was coasting was stopped: the lift is not a tap on a row. */
    stopped: boolean;
    samples: { y: number; t: number }[];
}

/** What one installation holds between events: the gesture under way, and a list still coasting. */
interface SheetDragState {
    drag: Drag | undefined;
    coasting: { frame: number } | undefined;
}

/**
 * The panel a touch landed in, and the list inside it the finger is on — or nothing, when the touch
 * is on no panel this handles.
 */
function sheetUnder(event: TouchEvent, root: Document): { sheet: HTMLElement; scroller?: HTMLElement } | undefined {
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
    if (!sheet || (sheet.matches(".note-phone-sheet") && !root.documentElement.hasAttribute("data-phone"))) {
        return undefined;
    }
    scroller ??= scrollable(sheet) ? sheet : undefined;
    return { sheet, scroller };
}

/** A gesture that has not been decided yet, measured from the panel as it stands. */
function pendingDrag(sheet: HTMLElement, scroller: HTMLElement | undefined, touch: Touch, stopped: boolean): Drag {
    const height = sheet.getBoundingClientRect().height;
    const view = sheet.ownerDocument.defaultView;
    // A `full` sheet opens at its full height (`base.css`), so it has no peek to come to rest at.
    const peek = sheet.hasAttribute("data-sheet-full") ? 0 : Math.max(0, height - (view?.innerHeight ?? height) * PEEK);
    return {
        sheet,
        scroller,
        startX: touch.clientX,
        startY: touch.clientY,
        lastY: touch.clientY,
        mode: "pending",
        height,
        offset: offsetOf(sheet, height, peek),
        peek,
        moved: false,
        stopped,
        samples: [{ y: touch.clientY, t: performance.now() }]
    };
}

/**
 * Decides a pending gesture once the finger has moved past the slop: `"wait"` while it has not,
 * `"drop"` when it is horizontal or the browser will not let it be taken, `"drag"` when it is ours.
 */
function decide(drag: Drag, touch: Touch, event: TouchEvent): "wait" | "drop" | "drag" {
    const dx = touch.clientX - drag.startX;
    const dy = touch.clientY - drag.startY;
    if (Math.abs(dy) < SLOP && Math.abs(dx) < SLOP) {
        return "wait";
    }
    if (Math.abs(dx) > Math.abs(dy) || !event.cancelable) {
        return "drop";
    }
    return "drag";
}

/** Keeps the last 100 ms of the finger's positions (and at least two), for the release velocity. */
function sample(drag: Drag, y: number, now: number): void {
    drag.samples.push({ y, t: now });
    while (drag.samples.length > 2 && now - drag.samples[0]!.t > 100) {
        drag.samples.shift();
    }
}

/** px/ms over the kept samples, down positive; 0 when they span no time. */
function releaseVelocity(samples: readonly { y: number; t: number }[]): number {
    const first = samples[0];
    const last = samples.at(-1);
    return first && last && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
}

/** A list keeps the speed the finger left it with, and slows down. */
function coast(state: SheetDragState, scroller: HTMLElement, speed: number): void {
    let velocity = speed;
    let then = performance.now();
    const step = (now: number): void => {
        const elapsed = now - then;
        then = now;
        const before = scroller.scrollTop;
        scroller.scrollTop = before + velocity * elapsed;
        velocity *= FRICTION ** elapsed;
        if (Math.abs(velocity) < 0.02 || scroller.scrollTop === before) {
            state.coasting = undefined;
            return;
        }
        state.coasting = { frame: requestAnimationFrame(step) };
    };
    state.coasting = { frame: requestAnimationFrame(step) };
}

/** A finger landed: stops a coasting list and, when the touch is on a panel, starts a pending gesture. */
function onTouchStart(state: SheetDragState, root: Document, event: TouchEvent): void {
    state.drag = undefined;
    const stopped = state.coasting !== undefined;
    if (state.coasting) {
        cancelAnimationFrame(state.coasting.frame);
        state.coasting = undefined;
    }
    if (event.touches.length !== 1) {
        return;
    }
    const under = sheetUnder(event, root);
    if (!under) {
        return;
    }
    state.drag = pendingDrag(under.sheet, under.scroller, event.touches[0]!, stopped);
}

/** The finger moved: decides a pending gesture, and pans the panel and its list once it is ours. */
function onTouchMove(state: SheetDragState, event: TouchEvent): void {
    const current = state.drag;
    const touch = event.touches[0];
    if (!current || !touch) {
        return;
    }
    if (current.mode === "pending") {
        const decision = decide(current, touch, event);
        if (decision === "wait") {
            return;
        }
        if (decision === "drop") {
            state.drag = undefined;
            return;
        }
        current.mode = "drag";
        // From here, so nothing jumps by the slop.
        current.lastY = touch.clientY;
        current.sheet.style.transition = "none";
    }
    event.preventDefault();
    sample(current, touch.clientY, performance.now());
    const delta = touch.clientY - current.lastY;
    current.lastY = touch.clientY;
    pan(current, delta);
}

/** The finger lifted: settles a moved panel, or lets a list that was only scrolled coast on. */
function onTouchEnd(state: SheetDragState): void {
    const current = state.drag;
    state.drag = undefined;
    if (!current) {
        return;
    }
    if (current.mode !== "drag") {
        if (current.stopped) {
            swallowNextClick();
        }
        return;
    }
    swallowNextClick();
    const velocity = releaseVelocity(current.samples);
    if (!current.moved) {
        if (current.scroller && Math.abs(velocity) > 0.05) {
            coast(state, current.scroller, -velocity);
        }
        return;
    }
    settle(current, target(current, velocity));
}

/**
 * Installs the one document listener set that moves every bottom panel (see the module comment),
 * and returns what removes it.
 */
export function installSheetDrag(root: Document = document): () => void {
    const state: SheetDragState = { drag: undefined, coasting: undefined };

    const start = (event: TouchEvent): void => onTouchStart(state, root, event);
    const move = (event: TouchEvent): void => onTouchMove(state, event);
    const end = (): void => onTouchEnd(state);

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

/** Whether the element scrolls vertically and has something to scroll. */
function scrollable(element: HTMLElement): boolean {
    if (element.scrollHeight <= element.clientHeight + 1) {
        return false;
    }
    const overflow = getComputedStyle(element).overflowY;
    return overflow === "auto" || overflow === "scroll";
}

/**
 * How far down the panel is pushed: where a drag left it, or the stylesheet's peek. Worked out rather
 * than read, because the stylesheet's is `max(0px, calc(100% - 70vh))` and a computed style hands that
 * back unresolved. A menu with a submenu open in it has no peek (see `base.css`).
 */
function offsetOf(sheet: HTMLElement, height: number, peek: number): number {
    const moved = Number.parseFloat(sheet.dataset.sheetOffset ?? "");
    if (Number.isFinite(moved)) {
        return moved;
    }
    return menu(sheet) && sheet.querySelector(".note-phone-sheet") ? 0 : Math.min(peek, height);
}

/** Whether the panel is a restyled menu rather than a `BottomSheet`. */
function menu(sheet: HTMLElement): boolean {
    return sheet.matches(".note-phone-sheet");
}

/**
 * Puts the panel `offset` pixels below where it would sit. A dialog is translated; a menu is moved by
 * `top`, because a translated menu would become the box its submenu is placed in (see `base.css`).
 */
function place(sheet: HTMLElement, offset: number): void {
    sheet.dataset.sheetOffset = String(offset);
    if (menu(sheet)) {
        sheet.style.translate = "none";
        sheet.style.top = `${offset}px`;
    } else {
        sheet.style.translate = `0 ${offset}px`;
    }
}

/**
 * One step of the finger, `delta` pixels down (negative is up), shared between the panel and its list:
 * up lifts the panel until it is fully open and scrolls the list with the rest; down scrolls the list
 * to its top and moves the panel with the rest.
 */
function pan(drag: Drag, delta: number): void {
    const { scroller } = drag;
    let rest = delta;
    if (rest < 0) {
        const lift = Math.min(-rest, drag.offset);
        drag.offset -= lift;
        rest += lift;
        if (scroller && rest < 0) {
            scroller.scrollTop -= rest;
        }
        drag.moved ||= lift > 0;
    } else if (rest > 0) {
        if (scroller) {
            const scrolled = Math.min(rest, scroller.scrollTop);
            scroller.scrollTop -= scrolled;
            rest -= scrolled;
        }
        const drop = Math.min(rest, drag.height - drag.offset);
        drag.offset += drop;
        drag.moved ||= drop > 0;
    }
    place(drag.sheet, drag.offset);
}

/** Where a panel let go of comes to rest, from where it is and how fast it was going (down is +). */
function target(drag: Drag, velocity: number): number | "gone" {
    const { offset, peek, height } = drag;
    const stops = peek > 1 ? [0, peek] : [0];
    if (velocity < -FLING) {
        return 0;
    }
    if (velocity > FLING) {
        // One step down: from above the peek to the peek, from the peek (or a panel with none) to gone.
        return peek > 1 && offset < peek - 1 ? peek : "gone";
    }
    const projected = offset + velocity * 150;
    // Pulled below half of what it shows at its peek.
    if (height - projected < (height - peek) / 2) {
        return "gone";
    }
    return stops.reduce((best, stop) => (Math.abs(stop - projected) < Math.abs(best - projected) ? stop : best));
}

/** Animates a let-go panel to its resting place, or off the screen and closed with an Escape. */
function settle(drag: Drag, to: number | "gone"): void {
    const { sheet } = drag;
    const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : DURATION;
    sheet.style.transition = `${menu(sheet) ? "top" : "translate"} ${duration}ms ${EASE}`;
    const after = (then: () => void): void => void setTimeout(then, duration + 20);

    if (to === "gone") {
        place(sheet, drag.height);
        after(() => {
            // Already off the screen: its exit animation would bring it back to slide it out again.
            sheet.style.setProperty("animation", "none", "important");
            sheet.dispatchEvent(
                new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true })
            );
        });
        return;
    }
    place(sheet, to);
    after(() => sheet.style.removeProperty("transition"));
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

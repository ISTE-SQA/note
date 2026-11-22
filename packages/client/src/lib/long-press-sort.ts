import { onBeforeUnmount, ref, watch, type Ref } from "vue";

/**
 * Reordering by long press, for the phone's lists: hold an item still, it lifts, drag it, let go.
 *
 * The items are the elements under `container` carrying `data-sort-group`. An item only ever moves
 * among the items of its own group, which is how the saved and the open workspaces stay apart: the
 * rail never lets a drag cross that line either (`railAccepts`), because crossing it would save or
 * unsave a workspace as a side effect of tidying.
 *
 * **Why a hand-rolled gesture.** HTML5 drag and drop does not start from a touch in Chrome, and the
 * one gesture has to share the finger with scrolling. So nothing happens until the finger has held
 * still for `delay`: a finger that moves first is a scroll and is left alone. Once an item has lifted,
 * `touchmove` is cancelled for the rest of the gesture, so the list stops scrolling under it, and the
 * click the release would otherwise produce is swallowed, so letting go does not also open what was
 * carried.
 *
 * Everything moves by `transform`: the lifted item follows the finger, and the items it passes step
 * aside by its size, so the order being made is visible before it is committed. On release the styles
 * are cleared and `onMove` is told the item's old and new index within its group. The store's change
 * then re-renders the list in its new order.
 *
 * **Dropping onto an item**, when `onDropOn` is given, is the other gesture — the one a phone's home
 * screen uses to make a folder. The middle half of an item is "on it": held there, the item is marked
 * (`data-sort-target`, for the list to draw a ring) and nothing else moves, and letting go there calls
 * `onDropOn` instead of `onMove`. The quarters either side of it are still "beside it", and reorder.
 *
 * **`axis: "grid"`** is for items that wrap into rows, like the phone's tab cards. The lifted item
 * follows the finger on both axes, the place it would land is the item whose centre is nearest, and
 * the items in between each step into their neighbour's slot. Dropping onto an item is not offered
 * there: a card's whole face is "on it".
 */
export interface LongPressSortOptions {
    axis: "x" | "y" | "grid";
    /** The item at `from` in `group` goes to `to`, counted in the group's order before the move. */
    onMove: (group: string, from: number, to: number) => void;
    /** The item at `from` was let go over the middle of the item at `target`. */
    onDropOn?: (group: string, from: number, target: number) => void;
    delay?: number;
}

const SLOP = 8;

/** A press that has not lifted yet: where it went down, and the timer that will lift it. */
interface Pending {
    item: HTMLElement;
    pointerId: number;
    x: number;
    y: number;
    timer: number;
}

/** The item being carried, the group it moves in, and where everything was when it lifted. */
interface Lifted {
    item: HTMLElement;
    group: string;
    items: HTMLElement[];
    rects: DOMRect[];
    from: number;
    to: number;
    on: number | undefined;
    shifts: number[];
    start: number;
    step: number;
    startX: number;
    startY: number;
}

/** Measures the group as it stands at the moment `item` (at `from`) lifts. */
function measureLift(pending: Pending, group: string, items: HTMLElement[], from: number, horizontal: boolean): Lifted {
    const rects = items.map((element) => element.getBoundingClientRect());
    const own = rects[from]!;
    const neighbour = rects[from + 1] ?? rects[from - 1];
    // The distance an item steps aside: the lifted one's size plus the gap the list keeps.
    const gap = neighbour
        ? horizontal
            ? Math.max(0, Math.abs(neighbour.left - own.left) - own.width)
            : Math.max(0, Math.abs(neighbour.top - own.top) - own.height)
        : 0;
    return {
        item: pending.item,
        group,
        items,
        rects,
        from,
        to: from,
        on: undefined,
        shifts: items.map(() => 0),
        start: horizontal ? pending.x : pending.y,
        step: (horizontal ? own.width : own.height) + gap,
        startX: pending.x,
        startY: pending.y
    };
}

/** Draws the lifted item raised, and lets the others animate as they step aside. */
function styleLifted(lifted: Lifted): void {
    const { item, items, from } = lifted;
    for (const [index, element] of items.entries()) {
        element.style.transition = index === from ? "box-shadow 150ms, scale 150ms" : "transform 180ms ease-out";
    }
    item.style.position = "relative";
    item.style.zIndex = "30";
    item.style.scale = "1.04";
    item.style.boxShadow = "0 10px 28px -8px rgb(0 0 0 / 0.35)";
    item.dataset.sortLifted = "";
}

/** Takes every style and mark the gesture put on the group's items away again. */
function clearLifted(lifted: Lifted): void {
    for (const element of lifted.items) {
        element.style.transition = "";
        element.style.transform = "";
        element.style.position = "";
        element.style.zIndex = "";
        element.style.scale = "";
        element.style.boxShadow = "";
        delete element.dataset.sortLifted;
        delete element.dataset.sortTarget;
    }
}

/** Marks the item the lifted one is held over the middle of, or none. */
function setTarget(lifted: Lifted, index: number | undefined): void {
    if (lifted.on === index) {
        return;
    }
    if (lifted.on !== undefined) {
        delete lifted.items[lifted.on]?.dataset.sortTarget;
    }
    lifted.on = index;
    if (index !== undefined) {
        const target = lifted.items[index];
        if (target) {
            target.dataset.sortTarget = "";
        }
        navigator.vibrate?.(5);
    }
}

/**
 * One move along a row or a column: the lifted item follows the finger, and either an item becomes
 * the drop target or the items between `from` and the new `to` step aside.
 */
function moveAlong(lifted: Lifted, event: PointerEvent, horizontal: boolean, dropOn: boolean): void {
    const along = (rect: DOMRect): number => (horizontal ? rect.left + rect.width / 2 : rect.top + rect.height / 2);
    const delta = (horizontal ? event.clientX : event.clientY) - lifted.start;
    lifted.item.style.transform = horizontal ? `translateX(${delta}px)` : `translateY(${delta}px)`;
    const centre = along(lifted.rects[lifted.from]!) + delta;

    // Over the middle of another item, where it is drawn now: that item is the target, and the
    // others stay exactly where they are so it does not slide out from under the finger.
    const on = dropOn
        ? lifted.rects.findIndex((rect, index) => {
              if (index === lifted.from) {
                  return false;
              }
              const size = horizontal ? rect.width : rect.height;
              return Math.abs(centre - (along(rect) + lifted.shifts[index]!)) < size / 4;
          })
        : -1;
    setTarget(lifted, on >= 0 ? on : undefined);
    if (on >= 0) {
        return;
    }

    let to = lifted.from;
    for (const [index, rect] of lifted.rects.entries()) {
        if (index > lifted.from && along(rect) < centre) {
            to = index;
        } else if (index < lifted.from && along(rect) > centre && to === lifted.from) {
            to = index;
        }
    }
    lifted.to = to;
    for (const [index, element] of lifted.items.entries()) {
        if (index === lifted.from) {
            continue;
        }
        const shift =
            index > lifted.from && index <= to ? -lifted.step : index < lifted.from && index >= to ? lifted.step : 0;
        lifted.shifts[index] = shift;
        element.style.transform = shift ? (horizontal ? `translateX(${shift}px)` : `translateY(${shift}px)`) : "";
    }
}

/** One move in a wrapping grid: the nearest centre is where it lands, and the items between shift slot by slot. */
function moveInGrid(lifted: Lifted, event: PointerEvent): void {
    const dx = event.clientX - lifted.startX;
    const dy = event.clientY - lifted.startY;
    lifted.item.style.transform = `translate(${dx}px, ${dy}px)`;
    const own = lifted.rects[lifted.from]!;
    const x = own.left + own.width / 2 + dx;
    const y = own.top + own.height / 2 + dy;
    let to = lifted.from;
    let best = Infinity;
    for (const [index, rect] of lifted.rects.entries()) {
        const distance = Math.hypot(rect.left + rect.width / 2 - x, rect.top + rect.height / 2 - y);
        if (distance < best) {
            best = distance;
            to = index;
        }
    }
    lifted.to = to;
    for (const [index, element] of lifted.items.entries()) {
        if (index === lifted.from) {
            continue;
        }
        // Into the slot of the neighbour on the side the lifted item came from.
        const slot =
            index > lifted.from && index <= to
                ? lifted.rects[index - 1]
                : index < lifted.from && index >= to
                  ? lifted.rects[index + 1]
                  : undefined;
        const rect = lifted.rects[index]!;
        element.style.transform = slot ? `translate(${slot.left - rect.left}px, ${slot.top - rect.top}px)` : "";
    }
}

/** The release would otherwise click what was carried. */
function swallowNextClick(): void {
    const swallow = (event: Event): void => {
        event.stopPropagation();
        event.preventDefault();
    };
    window.addEventListener("click", swallow, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 400);
}

/** The document-level listeners one gesture holds, added in two steps and released together. */
interface GestureListeners {
    /** From the press: the pointer's moves, release and cancel. */
    listenPointer(): void;
    /** From the lift: the scroll and the context menu, both refused. */
    listenLifted(): void;
    release(): void;
}

/**
 * Builds one instance's document listeners. The two `prevent…` handlers are created here, per
 * instance, so that one list's release can never take another's away.
 */
function createGestureListeners(handlers: {
    move: (event: PointerEvent) => void;
    up: () => void;
    cancel: () => void;
}): GestureListeners {
    function preventScroll(event: TouchEvent): void {
        if (event.cancelable) {
            event.preventDefault();
        }
    }

    function preventDefault(event: Event): void {
        event.preventDefault();
    }

    return {
        listenPointer(): void {
            document.addEventListener("pointermove", handlers.move, true);
            document.addEventListener("pointerup", handlers.up, true);
            document.addEventListener("pointercancel", handlers.cancel, true);
        },
        listenLifted(): void {
            document.addEventListener("touchmove", preventScroll, { passive: false, capture: true });
            document.addEventListener("contextmenu", preventDefault, true);
        },
        release(): void {
            document.removeEventListener("pointermove", handlers.move, true);
            document.removeEventListener("pointerup", handlers.up, true);
            document.removeEventListener("pointercancel", handlers.cancel, true);
            document.removeEventListener("touchmove", preventScroll, { capture: true });
            document.removeEventListener("contextmenu", preventDefault, true);
        }
    };
}

/**
 * Attaches the press and the context-menu refusal to whatever element `container` holds, following
 * it as it changes, and runs `teardown` when the component unmounts.
 */
function bindContainer(
    container: Ref<HTMLElement | null | undefined>,
    onPointerDown: (event: PointerEvent) => void,
    teardown: () => void
): void {
    /**
     * A long press on a phone is also the browser's context menu (and, on iOS, a callout). Held
     * still over a sortable item, the gesture is ours, so that is refused for the items alone.
     */
    function onContextMenu(event: Event): void {
        if ((event.target as Element | null)?.closest("[data-sort-group]")) {
            event.preventDefault();
        }
    }

    watch(
        container,
        (element, previous) => {
            previous?.removeEventListener("pointerdown", onPointerDown);
            previous?.removeEventListener("contextmenu", onContextMenu);
            element?.addEventListener("pointerdown", onPointerDown);
            element?.addEventListener("contextmenu", onContextMenu);
        },
        { immediate: true }
    );

    onBeforeUnmount(() => {
        container.value?.removeEventListener("pointerdown", onPointerDown);
        container.value?.removeEventListener("contextmenu", onContextMenu);
        teardown();
    });
}

/** The sortable item a press landed on, or nothing when it is not one this list sorts. */
function sortItemFrom(event: PointerEvent, container: HTMLElement | null | undefined): HTMLElement | undefined {
    const item = (event.target as Element | null)?.closest<HTMLElement>("[data-sort-group]");
    if (!item || !container?.contains(item) || (event.target as Element).closest("[data-sort-ignore]")) {
        return undefined;
    }
    return item;
}

/** Tells the list what a release meant: a drop onto an item, a move, or nothing. */
function commitDrop(lifted: Lifted, options: LongPressSortOptions): void {
    const { group, from, to, on } = lifted;
    if (on !== undefined) {
        options.onDropOn?.(group, from, on);
    } else if (to !== from) {
        options.onMove(group, from, to);
    }
}

/** The press waiting to lift, and the item lifted: one gesture at a time per list. */
interface SortGesture {
    pending: Pending | undefined;
    lifted: Lifted | undefined;
}

/**
 * Lifts the pending press's item: `"lifted"` with `gesture.lifted` set, `"gone"` when the item has
 * left its group, `"none"` when there was no press to lift.
 */
function liftPress(
    gesture: SortGesture,
    container: HTMLElement | null | undefined,
    horizontal: boolean
): "lifted" | "gone" | "none" {
    const { pending } = gesture;
    if (!pending) {
        return "none";
    }
    const group = pending.item.dataset.sortGroup ?? "";
    const items = [...(container?.querySelectorAll<HTMLElement>(`[data-sort-group="${CSS.escape(group)}"]`) ?? [])];
    const from = items.indexOf(pending.item);
    if (from < 0) {
        return "gone";
    }
    gesture.lifted = measureLift(pending, group, items, from, horizontal);
    gesture.pending = undefined;
    return "lifted";
}

/** Puts the lifted item down without committing anything, and lets go of every listener. */
function dropLifted(gesture: SortGesture, sorting: Ref<boolean>, listeners: GestureListeners): void {
    if (gesture.lifted) {
        clearLifted(gesture.lifted);
        gesture.lifted = undefined;
    }
    sorting.value = false;
    listeners.release();
}

/** Forgets a press that has not lifted; the listeners go too unless an item is in the air. */
function cancelPress(gesture: SortGesture, listeners: GestureListeners): void {
    if (gesture.pending) {
        window.clearTimeout(gesture.pending.timer);
        gesture.pending = undefined;
    }
    if (!gesture.lifted) {
        listeners.release();
    }
}

/** The press that will lift `item` when `timer` fires, unless the pointer strays or lets go first. */
function pressAt(item: HTMLElement, event: PointerEvent, timer: number): Pending {
    return { item, pointerId: event.pointerId, x: event.clientX, y: event.clientY, timer };
}

/** One move of the lifted item, which takes the move from the browser: in a grid, or along the axis. */
function moveLifted(lifted: Lifted, event: PointerEvent, grid: boolean, horizontal: boolean, dropOn: boolean): void {
    event.preventDefault();
    if (grid) {
        moveInGrid(lifted, event);
        return;
    }
    moveAlong(lifted, event, horizontal, dropOn);
}

/** One list's sorting: its options, the gesture in progress, and the listeners that follow it. */
interface SortState extends SortGesture {
    readonly container: Ref<HTMLElement | null | undefined>;
    readonly options: LongPressSortOptions;
    readonly sorting: Ref<boolean>;
    readonly delay: number;
    readonly horizontal: boolean;
    readonly grid: boolean;
    readonly listeners: GestureListeners;
}

/** A press on the container: a sortable item under it starts the wait to lift. */
function onPointerDown(state: SortState, event: PointerEvent): void {
    if (state.lifted || (event.pointerType === "mouse" && event.button !== 0)) {
        return;
    }
    const item = sortItemFrom(event, state.container.value);
    if (!item) {
        return;
    }
    cancelPress(state, state.listeners);
    state.pending = pressAt(
        item,
        event,
        window.setTimeout(() => lift(state), state.delay)
    );
    state.listeners.listenPointer();
}

/** The press held long enough: lifts its item, or forgets the press when the item has gone. */
function lift(state: SortState): void {
    const outcome = liftPress(state, state.container.value, state.horizontal);
    if (outcome === "gone") {
        cancelPress(state, state.listeners);
        return;
    }
    if (outcome === "lifted" && state.lifted) {
        state.sorting.value = true;
        styleLifted(state.lifted);
        state.listeners.listenLifted();
        navigator.vibrate?.(8);
    }
}

/** A move: before the lift it can only stray and cancel the press; after, it carries the item. */
function onPointerMove(state: SortState, event: PointerEvent): void {
    const { pending, lifted } = state;
    if (pending && event.pointerId === pending.pointerId) {
        if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > SLOP) {
            cancelPress(state, state.listeners);
        }
        return;
    }
    if (!lifted) {
        return;
    }
    moveLifted(lifted, event, state.grid, state.horizontal, Boolean(state.options.onDropOn));
}

/** A release: forgets a press that never lifted, or puts the item down and tells the list. */
function onPointerUp(state: SortState): void {
    if (state.pending) {
        cancelPress(state, state.listeners);
        return;
    }
    const { lifted } = state;
    if (!lifted) {
        return;
    }
    dropLifted(state, state.sorting, state.listeners);
    swallowNextClick();
    commitDrop(lifted, state.options);
}

/** Ends whatever the gesture was doing, committing nothing. */
function abandonGesture(state: SortState): void {
    cancelPress(state, state.listeners);
    dropLifted(state, state.sorting, state.listeners);
}

/**
 * Makes the `data-sort-group` items under `container` reorderable by long press; see
 * {@link LongPressSortOptions}. `sorting` is true while an item is lifted.
 */
export function useLongPressSort(
    container: Ref<HTMLElement | null | undefined>,
    options: LongPressSortOptions
): { sorting: Ref<boolean> } {
    const sorting = ref(false);
    // The handlers only run on a press, by which time `state` exists.
    const listeners = createGestureListeners({
        move: (event) => onPointerMove(state, event),
        up: () => onPointerUp(state),
        cancel: () => abandonGesture(state)
    });
    const state: SortState = {
        container,
        options,
        sorting,
        delay: options.delay ?? 380,
        horizontal: options.axis === "x",
        grid: options.axis === "grid",
        pending: undefined,
        lifted: undefined,
        listeners
    };

    bindContainer(
        container,
        (event) => onPointerDown(state, event),
        () => abandonGesture(state)
    );

    return { sorting };
}

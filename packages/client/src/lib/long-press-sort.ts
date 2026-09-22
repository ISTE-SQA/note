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

export function useLongPressSort(
    container: Ref<HTMLElement | null | undefined>,
    options: LongPressSortOptions
): { sorting: Ref<boolean> } {
    const sorting = ref(false);
    const delay = options.delay ?? 380;
    const horizontal = options.axis === "x";
    const grid = options.axis === "grid";

    let pending: { item: HTMLElement; pointerId: number; x: number; y: number; timer: number } | undefined;
    let lifted:
        | {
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
        | undefined;

    const coordinate = (event: PointerEvent): number => (horizontal ? event.clientX : event.clientY);
    const along = (rect: DOMRect): number => (horizontal ? rect.left + rect.width / 2 : rect.top + rect.height / 2);

    function groupItems(group: string): HTMLElement[] {
        return [...(container.value?.querySelectorAll<HTMLElement>(`[data-sort-group="${CSS.escape(group)}"]`) ?? [])];
    }

    function onPointerDown(event: PointerEvent): void {
        if (lifted || (event.pointerType === "mouse" && event.button !== 0)) {
            return;
        }
        const item = (event.target as Element | null)?.closest<HTMLElement>("[data-sort-group]");
        if (!item || !container.value?.contains(item) || (event.target as Element).closest("[data-sort-ignore]")) {
            return;
        }
        cancelPending();
        pending = {
            item,
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            timer: window.setTimeout(lift, delay)
        };
        document.addEventListener("pointermove", onPointerMove, true);
        document.addEventListener("pointerup", onPointerUp, true);
        document.addEventListener("pointercancel", onPointerCancel, true);
    }

    function lift(): void {
        if (!pending) {
            return;
        }
        const { item } = pending;
        const group = item.dataset.sortGroup ?? "";
        const items = groupItems(group);
        const from = items.indexOf(item);
        if (from < 0) {
            cancelPending();
            return;
        }
        const rects = items.map((element) => element.getBoundingClientRect());
        const own = rects[from]!;
        const neighbour = rects[from + 1] ?? rects[from - 1];
        // The distance an item steps aside: the lifted one's size plus the gap the list keeps.
        const gap = neighbour
            ? horizontal
                ? Math.max(0, Math.abs(neighbour.left - own.left) - own.width)
                : Math.max(0, Math.abs(neighbour.top - own.top) - own.height)
            : 0;
        lifted = {
            item,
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
        pending = undefined;
        sorting.value = true;
        for (const [index, element] of items.entries()) {
            element.style.transition = index === from ? "box-shadow 150ms, scale 150ms" : "transform 180ms ease-out";
        }
        item.style.position = "relative";
        item.style.zIndex = "30";
        item.style.scale = "1.04";
        item.style.boxShadow = "0 10px 28px -8px rgb(0 0 0 / 0.35)";
        item.dataset.sortLifted = "";
        document.addEventListener("touchmove", preventScroll, { passive: false, capture: true });
        document.addEventListener("contextmenu", preventDefault, true);
        navigator.vibrate?.(8);
    }

    function onPointerMove(event: PointerEvent): void {
        if (pending && event.pointerId === pending.pointerId) {
            if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > SLOP) {
                cancelPending();
            }
            return;
        }
        if (!lifted) {
            return;
        }
        event.preventDefault();
        if (grid) {
            moveInGrid(event);
            return;
        }
        const delta = coordinate(event) - lifted.start;
        lifted.item.style.transform = horizontal ? `translateX(${delta}px)` : `translateY(${delta}px)`;
        const centre = along(lifted.rects[lifted.from]!) + delta;

        // Over the middle of another item, where it is drawn now: that item is the target, and the
        // others stay exactly where they are so it does not slide out from under the finger.
        const on = options.onDropOn
            ? lifted.rects.findIndex((rect, index) => {
                  if (index === lifted!.from) {
                      return false;
                  }
                  const size = horizontal ? rect.width : rect.height;
                  return Math.abs(centre - (along(rect) + lifted!.shifts[index]!)) < size / 4;
              })
            : -1;
        setTarget(on >= 0 ? on : undefined);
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
                index > lifted.from && index <= to
                    ? -lifted.step
                    : index < lifted.from && index >= to
                      ? lifted.step
                      : 0;
            lifted.shifts[index] = shift;
            element.style.transform = shift ? (horizontal ? `translateX(${shift}px)` : `translateY(${shift}px)`) : "";
        }
    }

    function moveInGrid(event: PointerEvent): void {
        if (!lifted) {
            return;
        }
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

    function setTarget(index: number | undefined): void {
        if (!lifted || lifted.on === index) {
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

    function onPointerUp(): void {
        if (pending) {
            cancelPending();
            return;
        }
        if (!lifted) {
            return;
        }
        const { group, from, to, on } = lifted;
        drop();
        // The release would otherwise click what was carried.
        const swallow = (event: Event): void => {
            event.stopPropagation();
            event.preventDefault();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 400);
        if (on !== undefined) {
            options.onDropOn?.(group, from, on);
        } else if (to !== from) {
            options.onMove(group, from, to);
        }
    }

    function onPointerCancel(): void {
        cancelPending();
        drop();
    }

    function drop(): void {
        if (lifted) {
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
            lifted = undefined;
        }
        sorting.value = false;
        release();
    }

    function cancelPending(): void {
        if (pending) {
            window.clearTimeout(pending.timer);
            pending = undefined;
        }
        if (!lifted) {
            release();
        }
    }

    function release(): void {
        document.removeEventListener("pointermove", onPointerMove, true);
        document.removeEventListener("pointerup", onPointerUp, true);
        document.removeEventListener("pointercancel", onPointerCancel, true);
        document.removeEventListener("touchmove", preventScroll, { capture: true });
        document.removeEventListener("contextmenu", preventDefault, true);
    }

    function preventScroll(event: TouchEvent): void {
        if (event.cancelable) {
            event.preventDefault();
        }
    }

    function preventDefault(event: Event): void {
        event.preventDefault();
    }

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
        cancelPending();
        drop();
    });

    return { sorting };
}

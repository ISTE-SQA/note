import { onBeforeUnmount, ref, watch, type Ref } from "vue";

/**
 * **"Let go here" looks the same everywhere** (2026-11-27).
 *
 * A surface that takes a drop — a file from the desktop, a container from the sidebar — says so while
 * the drag is over it with one look: a brand-coloured outline just inside its edge,
 * `[data-note-dropping]` in `@note/ui/base.css`. Literature drew a one-pixel outline, the calendar a
 * two-pixel one, the agent's chat set an attribute nothing styled, and RocketChat and mail drew nothing
 * at all on purpose — so the same drag lit one pane up and left the next one blank, and a blank pane
 * reads as one that will refuse.
 *
 * Positional targets keep their own, finer feedback on top of this: an editor's drop caret, a canvas's
 * ghost, a sidebar row's ring. This is for the surface as a whole.
 *
 * **Nested targets.** A chat pane holds a room which holds a thread panel, and each takes a drop. The
 * innermost one that accepts a `dragover` claims the event, and every outer one that sees a claimed
 * event goes dark, so only the target the drop will actually go to is lit.
 */

/** Which highlight claimed each `dragover`; the first to accept (the innermost) wins. */
const claims = new WeakMap<Event, symbol>();

/**
 * How long a highlight stays lit with no `dragover`. Browsers repeat `dragover` while a drag rests
 * over an element (the HTML spec says every 350 ms ± 200 ms), so silence longer than this means the
 * drag ended somewhere no `dragleave` reached — a cancelled OS drag, a drop an inner handler stopped.
 */
const quietMs = 900;

/** What a drop target does with its highlight; see {@link useDropHighlight}. */
export interface DropHighlight {
    /** Whether the drag over this surface will land here; bind as `:data-note-dropping="dropping || undefined"`. */
    dropping: Ref<boolean>;
    /**
     * Called from the surface's `dragover` with whether it accepts this drag. An inner surface that
     * has already accepted the same event takes precedence, and this one goes dark.
     */
    over(event: DragEvent, accepts: boolean): void;
    /**
     * {@link over}, and when this surface accepts and nothing inside it has already taken the drag,
     * takes it: `preventDefault` (which is what makes it a drop target at all) and the pointer's badge,
     * `effect`.
     */
    take(event: DragEvent, accepts: boolean, effect: "copy" | "link"): void;
}

/**
 * Ends the highlight (`off`) when the drag leaves `element` or anything is dropped inside it — the
 * drop seen in the capture phase, so an inner handler that stops it still clears this — following
 * the element as the ref changes, and letting go of it on unmount.
 */
function endWith(element: Readonly<Ref<HTMLElement | null | undefined>>, off: () => void): void {
    const leave = (event: Event): void => {
        if (!element.value?.contains((event as DragEvent).relatedTarget as Node | null)) {
            off();
        }
    };
    const listen = (target: HTMLElement | null | undefined, on: boolean): void => {
        const method = on ? "addEventListener" : "removeEventListener";
        target?.[method]("dragleave", leave);
        target?.[method]("drop", off, true);
    };
    watch(
        element,
        (current, previous) => {
            listen(previous, false);
            listen(current, true);
        },
        { immediate: true }
    );
    onBeforeUnmount(() => {
        off();
        listen(element.value, false);
    });
}

/**
 * The highlight for one drop target. `element` is the surface; leaving it, a drop inside it and
 * {@link quietMs} without a `dragover` end the highlight.
 */
export function useDropHighlight(element: Readonly<Ref<HTMLElement | null | undefined>>): DropHighlight {
    const dropping = ref(false);
    const self = Symbol("drop-target");
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const off = (): void => {
        clearTimeout(quiet);
        dropping.value = false;
    };
    endWith(element, off);

    const highlight: DropHighlight = {
        dropping,
        take(event, accepts, effect) {
            highlight.over(event, accepts);
            if (!accepts || event.defaultPrevented) {
                return;
            }
            event.preventDefault();
            if (event.dataTransfer) {
                event.dataTransfer.dropEffect = effect;
            }
        },
        over(event, accepts) {
            const owner = claims.get(event);
            if (!accepts || (owner !== undefined && owner !== self)) {
                off();
                return;
            }
            claims.set(event, self);
            dropping.value = true;
            clearTimeout(quiet);
            quiet = setTimeout(off, quietMs);
        }
    };
    return highlight;
}

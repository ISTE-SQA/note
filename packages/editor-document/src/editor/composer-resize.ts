import type { ContainerContext } from "@note/plugin-api";
import { computed, ref, type ComputedRef, type Ref } from "vue";

/**
 * The height of a message box, when the person writing wants a different one (§7.6, §7.7).
 *
 * A composer grows with what is typed into it and stops at a cap — twelve rems, which is right for a
 * reply and much too small for anything with structure in it. So the divider above it is a grip: drag
 * it up for a box to write in, drag it down to get the conversation back, double-click to forget the
 * whole thing and return to growing on its own.
 *
 * **Local, and kept in view state.** It is a fact about how one person is using one pane right now,
 * not about the room or the mail — the same room in the other pane, and the same room tomorrow, are
 * not asking for the box this one was dragged to. `ctx.view.ref` is exactly that scope: it survives
 * the view being rebuilt (a pane split, a tab dragged) and goes when the view is closed.
 *
 * What is applied is a *floor and a ceiling at once*, not a bigger cap. A cap alone is invisible
 * until enough has been typed to reach it, so dragging a nearly-empty box would do nothing at all and
 * read as broken.
 */
export interface ComposerResize {
    /** The chosen height in pixels, or 0 while nothing has been chosen. */
    height: Ref<number>;
    /** True while the grip is being dragged, for `:data-dragging` — the shell's resizers do the same. */
    dragging: Ref<boolean>;
    /** Bind on the composer: `:style="resize.style.value"`. Empty until somebody has dragged. */
    style: ComputedRef<Record<string, string>>;
    /** `@pointerdown` on the grip. */
    grab(event: PointerEvent): void;
    /** `@dblclick` on the grip: back to growing with the text. */
    reset(): void;
}

/** Under this there is not room for one line and its padding, and the box stops being a box. */
const floor = 56;

/**
 * @param measure the box being resized, so a drag starts from the height it actually has rather than
 * from a number nobody chose.
 */
export function useComposerResize(
    ctx: ContainerContext,
    measure: () => HTMLElement | null | undefined,
    key = "composerHeight"
): ComposerResize {
    const height = ctx.view.ref<number>(key, 0);
    const dragging = ref(false);

    /** Nothing chosen: the stylesheet's own default is what applies, and nothing is written here. */
    const growing: Record<string, string> = {};

    const style = computed<Record<string, string>>(() => {
        if (height.value <= 0) {
            return growing;
        }
        const px = `${height.value}px`;
        return { "--note-composer-min": px, "--note-composer-max": px };
    });

    function grab(event: PointerEvent): void {
        // Only the primary button, and never a drag that started on something else the strip holds.
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        const grip = event.currentTarget as HTMLElement;
        const from = event.clientY;
        const start = height.value || measure()?.getBoundingClientRect().height || floor;
        // The ceiling is the window rather than the pane: a pane cannot be measured from here, and a
        // box taller than the screen is the one size that is certainly wrong.
        const ceiling = Math.max(floor, window.innerHeight - 120);

        const move = (moved: PointerEvent): void => {
            // Upwards is bigger, which is the direction the edge is being dragged.
            height.value = Math.min(Math.max(start + (from - moved.clientY), floor), ceiling);
        };
        const done = (): void => {
            dragging.value = false;
            grip.releasePointerCapture(event.pointerId);
            grip.removeEventListener("pointermove", move);
            grip.removeEventListener("pointerup", done);
            grip.removeEventListener("pointercancel", done);
        };
        // Captured, so the drag survives the pointer leaving the four-pixel strip it started on —
        // which it does immediately, because the whole gesture is about moving away from it.
        dragging.value = true;
        grip.setPointerCapture(event.pointerId);
        grip.addEventListener("pointermove", move);
        grip.addEventListener("pointerup", done);
        grip.addEventListener("pointercancel", done);
    }

    function reset(): void {
        height.value = 0;
    }

    return { height, dragging, style, grab, reset };
}

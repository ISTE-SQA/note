import type { ViewStateApi } from "@note/plugin-api";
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
 * not asking for the box this one was dragged to. `ViewStateApi.ref` is exactly that scope: it
 * survives the view being rebuilt (a pane split, a tab dragged) and goes when the view is closed. A
 * composer with no view — an embed, a test mounting one on its own — keeps the height in an ordinary
 * `ref` and loses it, which is the right answer there.
 *
 * **What is dragged is the ceiling, and the box still grows into it.** The height a person chooses is
 * how big this box may *get*; it is as tall as what is in it up to that, exactly as it is under the
 * 12rem default. Requested 2026-09-04 ("these should automatically grow up to their max size when
 * needed"), and it replaces a floor and a ceiling at the same height — which pinned an empty box open
 * at whatever it was last dragged to, and made the drag a size rather than a limit.
 *
 * A cap alone is invisible until enough has been typed to reach it, though, and a gesture that moves
 * nothing reads as broken. So the floor is applied **while the grip is held**: the box follows the
 * pointer through the drag and settles onto its content when it is let go.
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

/**
 * Under this there is not room for one line and its padding, and the box stops being a box.
 *
 * **It is that measurement, now.** It used to be a flat 56 with this same sentence over it, and it was
 * fifteen pixels more than the thing it claimed to be: an empty chat composer is `--chat-line` tall,
 * 41.5px, so dragging the box *down* stopped well above where it started and there was no way back to
 * the size it had before anybody touched it. Reported the day the empty box became draggable at all,
 * which is what made it visible — with an editor in it the box was usually taller than 56 anyway.
 *
 * Derived rather than guessed, and from the one place that decides it: a composer's text is
 * `min-block-size: 1.5rem` inside `0.45rem` of padding (`style.css`), so 2.4rem. In rem rather than
 * pixels because that is what the stylesheet says, and the two must not drift apart when somebody
 * scales their type.
 *
 * It is the *declared* minimum, which is a pixel under the **rendered** one — a line is as tall as the
 * line-height, and this editor's is a shade over `1.5rem`. That last pixel is deliberately not
 * predicted here: `.cm-scroller`'s `max-block-size` refuses to clamp below `--note-composer-line`,
 * which is the rendered height and is known where it is written. Guessing it in script instead left
 * the scroller overflowing by a pixel at the floor, and an overflowing scroller draws a scrollbar
 * beside a single empty line.
 */
const FLOOR_REM = 2.4;

function floorOf(): number {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    return (Number.isFinite(rem) && rem > 0 ? rem : 16) * FLOOR_REM;
}

/**
 * @param measure the box being resized, so a drag starts from the height it actually has rather than
 * from a number nobody chose.
 */
export function useComposerResize(
    view: ViewStateApi | undefined,
    measure: () => HTMLElement | null | undefined,
    key = "composerHeight"
): ComposerResize {
    // The view rather than the whole context, because the agent's composer has one and no context:
    // it is a core view of the shell's own chat, and what it needs from here is the same scope
    // everything else in this file needs — see the note on view state above.
    const height = view ? view.ref<number>(key, 0) : ref(0);
    const dragging = ref(false);

    /** Nothing chosen: the stylesheet's own default is what applies, and nothing is written here. */
    const growing: Record<string, string> = {};

    const style = computed<Record<string, string>>(() => {
        if (height.value <= 0) {
            return growing;
        }
        const px = `${height.value}px`;
        // The floor only while the grip is held. See the note above: the chosen height is a ceiling,
        // and the drag is the one moment where the box has to *be* it for the gesture to be legible.
        return dragging.value
            ? { "--note-composer-min": px, "--note-composer-max": px }
            : { "--note-composer-max": px };
    });

    function grab(event: PointerEvent): void {
        // Only the primary button, and never a drag that started on something else the strip holds.
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        const grip = event.currentTarget as HTMLElement;
        const from = event.clientY;
        const floor = floorOf();
        // From the box that is on screen, whatever is drawing it. A composer nobody has typed in has
        // no editor in it yet — the room draws a placeholder until somebody engages — and starting
        // from the floor instead made the first pixel of the drag jump the box to the floor's height.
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

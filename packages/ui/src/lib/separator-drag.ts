import type { Ref } from "vue";

/**
 * A drag on a separator between two columns, from the `pointerdown` that starts it: `resize` is told
 * how far the pointer has moved sideways since, on every move, until the pointer is released or the
 * drag cancelled. `dragging` is true for exactly that long.
 *
 * Pointer events with capture, because capture is what keeps the drag alive once the pointer leaves
 * the strip. The caller reads the width it starts from *before* calling this — the width on screen
 * rather than a remembered one, where they can differ, so the first pixel of the drag is not a jump.
 */
export function dragSeparator(event: PointerEvent, dragging: Ref<boolean>, resize: (dx: number) => void): void {
    const handle = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    handle.setPointerCapture(event.pointerId);
    dragging.value = true;

    const move = (moved: PointerEvent): void => {
        resize(moved.clientX - startX);
    };
    const stop = (): void => {
        dragging.value = false;
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", stop);
        handle.removeEventListener("pointercancel", stop);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
    event.preventDefault();
}

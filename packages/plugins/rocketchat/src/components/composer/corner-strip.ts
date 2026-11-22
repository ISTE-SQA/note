/**
 * The controls in the composer's corner, and the room they need.
 *
 * A module of its own because it is layout arithmetic over the DOM — how wide the strip is, where the
 * last line ends, whether the box scrolls — with a frame clock of its own, and none of it is about the
 * draft the box holds.
 */

import { nextTick, ref, useTemplateRef, watch, type Ref, type ShallowRef, type WatchSource } from "vue";

/** The air kept between the last thing written and the controls, in pixels. */
const CONTROL_GAP = 6;

/** What the measurement reads and writes. */
interface StripState {
    host: Readonly<ShallowRef<HTMLElement | null>>;
    strip: Readonly<ShallowRef<HTMLElement | null>>;
    /**
     * How much of the bottom of the box is being kept clear for the controls, in pixels.
     *
     * Zero nearly always: the controls float over the empty end of a short last line, and adding padding
     * for them there would move the text somebody is writing for the sake of a button they are not
     * looking at. It becomes the strip's height in the two cases where floating would hide something —
     * the last line has grown along far enough to run underneath them, or the box has started to scroll,
     * where the strip stands still while the text passes beneath it.
     */
    reserve: Ref<number>;
    /**
     * Measured on the next frame and once per frame, because everything that changes the answer changes
     * it in bursts: a keystroke rewraps a line, the grip drags the box through a hundred heights, and the
     * padding this writes is itself a resize that comes back through the observer.
     */
    scheduled: number | undefined;
}

/** The lowest block in the editor: the last line, or the card of an embed at the end of the message. */
function bottomMost(content: HTMLElement): HTMLElement | undefined {
    let found: HTMLElement | undefined;
    let lowest = Number.NEGATIVE_INFINITY;
    for (const child of content.children) {
        const rect = child.getBoundingClientRect();
        if (rect.bottom > lowest) {
            lowest = rect.bottom;
            found = child as HTMLElement;
        }
    }
    return found;
}

/**
 * Where the writing in that block actually ends — a `Range` over its contents rather than the
 * element's own box, which is the full width of the editor whatever is in it and would read as "in
 * the way" for every line ever typed. The *last* client rect, because a wrapped line has one per
 * visual row and only the bottom one can reach the corner. A line with nothing in it has none, and an
 * embed's card has one the width of the box, which is the right answer for both.
 */
function writtenTo(block: HTMLElement): number {
    const range = document.createRange();
    range.selectNodeContents(block);
    const rects = range.getClientRects();
    const last = rects.item(rects.length - 1);
    return last ? last.right : block.getBoundingClientRect().left;
}

function measure(state: StripState): void {
    const scroller = state.host.value?.querySelector<HTMLElement>(".cm-scroller");
    const content = state.host.value?.querySelector<HTMLElement>(".cm-content");
    const controls = state.strip.value;
    if (!scroller || !content || !controls) {
        state.reserve.value = 0;
        return;
    }
    const held = state.reserve.value;
    // Scrollable *without* what is already being kept clear, or the reservation is its own reason to
    // go on reserving and the box never comes back down.
    const scrolls = scroller.scrollHeight - held > scroller.clientHeight + 1;
    const block = bottomMost(content);
    // Horizontal only. The strip's left edge does not move when the padding below it changes, so the
    // question "would this line run into the controls" has the same answer before and after the
    // answer is acted on — which is what stops the two from oscillating a frame apart.
    const reaches = block ? writtenTo(block) > controls.getBoundingClientRect().left - CONTROL_GAP : false;
    state.reserve.value = scrolls || reaches ? Math.round(controls.getBoundingClientRect().height) + CONTROL_GAP : 0;
}

function remeasure(state: StripState): void {
    if (state.scheduled !== undefined) {
        return;
    }
    state.scheduled = requestAnimationFrame(() => {
        state.scheduled = undefined;
        measure(state);
    });
}

/**
 * The strip sits **inside** the box, in the bottom right corner, over the text rather than above it.
 *
 * A row of chrome above the box is a row the box pays for always: an empty composer in a room nobody
 * has typed in became two lines tall to carry a counter about drafts that mostly do not exist. In the
 * corner it costs nothing until it is in the way — which is the whole of the arrangement below.
 *
 * Binds the `strip` template ref. `stripWidth` follows `widthFollows`; `reserve` is remeasured once per
 * frame whenever `layoutFollows` changes or `remeasure` is called (the box's resize observer), and
 * `cancelRemeasure` drops a measurement still waiting for its frame.
 */
export function useCornerStrip(
    host: Readonly<ShallowRef<HTMLElement | null>>,
    widthFollows: WatchSource[],
    layoutFollows: WatchSource[]
): { stripWidth: Ref<number>; reserve: Ref<number>; remeasure(): void; cancelRemeasure(): void } {
    const strip = useTemplateRef<HTMLElement>("strip");

    /** How wide the strip is: the form card keeps its buttons clear of it, as text does with `reserve`. */
    const stripWidth = ref(0);
    watch(
        [() => strip.value, ...widthFollows],
        async () => {
            await nextTick();
            stripWidth.value = strip.value?.offsetWidth ?? 0;
        },
        { immediate: true }
    );

    const state: StripState = { host, strip, reserve: ref(0), scheduled: undefined };
    const again = (): void => remeasure(state);
    watch(layoutFollows, again);
    return {
        stripWidth,
        reserve: state.reserve,
        remeasure: again,
        cancelRemeasure: () => {
            if (state.scheduled !== undefined) {
                cancelAnimationFrame(state.scheduled);
            }
        }
    };
}

/**
 * The shell's scrollbar, drawn over a renderer's own scroller (ADR 0225).
 *
 * Everywhere else a scroller is reka's `ScrollArea` (CLAUDE.md §3), which owns its viewport. Here the
 * viewport is the library's: each viewer makes one `overflow: auto` box and reads its `scrollTop` to
 * decide what to draw and where a zoom lands, so it cannot be put inside another component's viewport.
 * And the frame has no Vue to mount one with. So the scroller stays the library's, its native bar is
 * hidden (`installScrollbarStyle`), and this draws the component's bar beside it: 10px, a pixel of
 * padding, a transparent leading border, a rounded `--border` thumb no shorter than 18px — shown
 * while the pointer is over it and for 600ms after it leaves or the scrolling stops, as reka's
 * `type="hover"` and `scrollHideDelay` do. The thumb drags and the track pages to where it is pressed.
 */

const HIDE_DELAY = 600;
const MIN_THUMB = 18;

/** The native bars off, and the drawn ones' look. Once per frame, before a viewer measures its width. */
export function installScrollbarStyle(): void {
    const style = document.createElement("style");
    // The theme's `--border`, light and dark; the runtime sets `color-scheme` from the shell's theme.
    style.textContent = `
        * { scrollbar-width: none; }
        [data-note-bar] { position: absolute; z-index: 10; display: flex; padding: 1px; box-sizing: border-box; touch-action: none; user-select: none; }
        [data-note-bar="y"] { width: 10px; flex-direction: column; border-left: 1px solid transparent; }
        [data-note-bar="x"] { height: 10px; border-top: 1px solid transparent; }
        [data-note-bar][hidden] { display: none; }
        [data-note-bar] > div { position: relative; flex: none; border-radius: 9999px; background: light-dark(oklch(0.928 0.006 264.531), oklch(1 0 0 / 10%)); }
    `;
    document.head.append(style);
}

/** Bars for every scroller under `root`. Returns what takes them away again. */
export function drawScrollbars(root: HTMLElement): () => void {
    const removers = scrollersUnder(root).map(barsFor);
    return () => removers.forEach((remove) => remove());
}

/** The library's scrollers: whatever under `root` scrolls, outermost first. */
export function scrollersUnder(root: HTMLElement): HTMLElement[] {
    return [...root.querySelectorAll<HTMLElement>("*")].filter((element) => {
        const style = getComputedStyle(element);
        return /auto|scroll/.test(style.overflowY) || /auto|scroll/.test(style.overflowX);
    });
}

/** What one scroller's pair of bars shares: the elements, and whether the pointer is holding them up. */
interface BarsState {
    scroller: HTMLElement;
    vertical: Bar;
    horizontal: Bar;
    hovered: boolean;
    dragging: boolean;
    hiding: ReturnType<typeof setTimeout> | undefined;
}

/** Draws the two bars beside one scroller and wires them up. Returns what takes them away again. */
function barsFor(scroller: HTMLElement): () => void {
    const vertical = bar("y");
    const horizontal = bar("x");
    scroller.after(vertical.track, horizontal.track);

    const s: BarsState = { scroller, vertical, horizontal, hovered: false, dragging: false, hiding: undefined };

    const area = scroller.parentElement ?? scroller;
    const enter = (): void => {
        s.hovered = true;
        show(s);
    };
    const leave = (): void => {
        s.hovered = false;
        hideLater(s);
    };
    const scrolled = (): void => {
        show(s);
        if (!s.hovered) {
            hideLater(s);
        }
    };
    area.addEventListener("pointerenter", enter);
    area.addEventListener("pointerleave", leave);
    scroller.addEventListener("scroll", scrolled, { passive: true });
    const resized = new ResizeObserver(() => {
        if (!vertical.track.hidden || !horizontal.track.hidden) {
            show(s);
        }
    });
    resized.observe(scroller);

    const drags = dragsFor(s);

    return () => {
        clearTimeout(s.hiding);
        resized.disconnect();
        drags.forEach((remove) => remove());
        area.removeEventListener("pointerenter", enter);
        area.removeEventListener("pointerleave", leave);
        scroller.removeEventListener("scroll", scrolled);
        vertical.track.remove();
        horizontal.track.remove();
    };
}

/** Wires the vertical and the horizontal bar to scroll their scroller. Returns what unwires each. */
function dragsFor(s: BarsState): (() => void)[] {
    const { scroller, vertical, horizontal } = s;
    return [
        drag(
            s,
            vertical,
            (delta) => (scroller.scrollTop += delta),
            "clientY",
            () => scroller.scrollHeight - scroller.clientHeight
        ),
        drag(
            s,
            horizontal,
            (delta) => (scroller.scrollLeft += delta),
            "clientX",
            () => scroller.scrollWidth - scroller.clientWidth
        )
    ];
}

/** Lays both bars over the scroller's box, leaving the corner free when both are needed. */
function place({ scroller, vertical, horizontal }: BarsState): void {
    // Over the scroller's own box, in the same containing block: they are siblings.
    const { offsetTop: top, offsetLeft: left, clientWidth: width, clientHeight: height } = scroller;
    const both = scroller.scrollHeight > height + 1 && scroller.scrollWidth > width + 1;
    const corner = both ? 10 : 0;
    layout(vertical, scroller.scrollHeight, height, scroller.scrollTop, height - corner);
    Object.assign(vertical.track.style, {
        top: `${top}px`,
        left: `${left + width - 10}px`,
        height: `${height - corner}px`
    });
    layout(horizontal, scroller.scrollWidth, width, scroller.scrollLeft, width - corner);
    Object.assign(horizontal.track.style, {
        top: `${top + height - 10}px`,
        left: `${left}px`,
        width: `${width - corner}px`
    });
}

/** Shows the bars that are needed, at once. */
function show(s: BarsState): void {
    clearTimeout(s.hiding);
    place(s);
    s.vertical.track.hidden = !s.vertical.needed;
    s.horizontal.track.hidden = !s.horizontal.needed;
}

/** Hides both bars after {@link HIDE_DELAY}, unless the pointer is over them or dragging by then. */
function hideLater(s: BarsState): void {
    clearTimeout(s.hiding);
    s.hiding = setTimeout(() => {
        if (!s.hovered && !s.dragging) {
            s.vertical.track.hidden = true;
            s.horizontal.track.hidden = true;
        }
    }, HIDE_DELAY);
}

/** Makes one bar's thumb draggable and its track page on a press. Returns what unhooks it. */
function drag(
    s: BarsState,
    drawn: Bar,
    by: (delta: number) => void,
    axis: "clientX" | "clientY",
    range: () => number
): () => void {
    const down = (event: PointerEvent): void => {
        event.preventDefault();
        const rect = drawn.track.getBoundingClientRect();
        const along = axis === "clientY" ? event.clientY - rect.top : event.clientX - rect.left;
        const per = range() / Math.max(1, drawn.length - drawn.size);
        if (event.target !== drawn.thumb) {
            // The track: the thumb's middle goes to where it was pressed, as reka's does.
            by((along - drawn.offset - drawn.size / 2) * per);
        }
        s.dragging = true;
        let last = event[axis];
        drawn.track.setPointerCapture(event.pointerId);
        const move = (next: PointerEvent): void => {
            by((next[axis] - last) * per);
            last = next[axis];
        };
        const up = (): void => {
            s.dragging = false;
            drawn.track.removeEventListener("pointermove", move);
            drawn.track.removeEventListener("pointerup", up);
            drawn.track.removeEventListener("pointercancel", up);
            if (!s.hovered) {
                hideLater(s);
            }
        };
        drawn.track.addEventListener("pointermove", move);
        drawn.track.addEventListener("pointerup", up);
        drawn.track.addEventListener("pointercancel", up);
    };
    drawn.track.addEventListener("pointerdown", down);
    return () => drawn.track.removeEventListener("pointerdown", down);
}

interface Bar {
    track: HTMLElement;
    thumb: HTMLElement;
    needed: boolean;
    /** The track's inner length, the thumb's length and where it starts, in pixels. */
    length: number;
    size: number;
    offset: number;
}

/** A hidden track with its thumb, for one axis; {@link layout} sizes it. */
function bar(axis: "x" | "y"): Bar {
    const track = document.createElement("div");
    track.dataset.noteBar = axis;
    track.hidden = true;
    const thumb = document.createElement("div");
    track.append(thumb);
    return { track, thumb, needed: false, length: 0, size: 0, offset: 0 };
}

/**
 * Sizes and places a bar's thumb for the scroller's content, viewport and position along one axis,
 * and says whether the bar is needed at all.
 */
function layout(drawn: Bar, content: number, viewport: number, position: number, track: number): void {
    drawn.needed = content > viewport + 1;
    // The padding and the transparent border are three pixels the thumb never covers.
    drawn.length = Math.max(0, track - 3);
    drawn.size = Math.max(MIN_THUMB, Math.min(drawn.length, (viewport / Math.max(content, 1)) * drawn.length));
    const range = content - viewport;
    drawn.offset = range > 0 ? (position / range) * (drawn.length - drawn.size) : 0;
    const vertical = drawn.track.dataset.noteBar === "y";
    Object.assign(drawn.thumb.style, {
        [vertical ? "height" : "width"]: `${drawn.size}px`,
        [vertical ? "top" : "left"]: `${drawn.offset}px`
    });
}

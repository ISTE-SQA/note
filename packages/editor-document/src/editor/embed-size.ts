import type { EmbedRef } from "@note/editor-model";
import type { EditorView } from "@codemirror/view";
import { findEntry } from "./embed-nav.js";
import { traceExtent } from "./embed-extent.js";
import { holdScrollPosition } from "./scroll-anchor.js";

/**
 * How big a block embed is, remembered and held: the heights a card was last drawn at, the shape the
 * editor can say ahead of the shell, and the observer that keeps the grip, the height map and the
 * reader's place right while a container mounts and resizes inside its card.
 *
 * A module of its own because it is the one piece of the embed with state that outlives a widget —
 * `drawnSizes` and `knownShapes` are per tab, not per card — and every part of it answers the same
 * question: how tall this card is, and who has to be told when that changes.
 */

/**
 * Read the line heights out of the DOM again — the half of "a widget changed size" that
 * `requestMeasure` does not do here.
 *
 * CodeMirror's documentation says to call `requestMeasure` when a block widget's height changes, and
 * on its own it is not enough in this editor. That call schedules a measure *pass*; whether the pass
 * re-reads line heights is decided by `ViewState.measure`, which does it when the view has just been
 * redrawn or when `.cm-content`'s own height has changed since last time. Neither is true of a
 * container arriving inside a card: nothing was dispatched, and the content element is a flex item
 * stretched to the pane — `flex-grow: 2` in CodeMirror's base theme, over a scroller this editor makes
 * as tall as the pane (`note-outer-scroll`) — so for every document shorter than the window its height
 * is the pane's height and never moves at all.
 *
 * So the flag is set as well, which is exactly what CodeMirror does to itself when the web fonts
 * finish loading: content that changed size with no transaction behind it and no change to the box
 * being watched. Written defensively — a future version that renames the field leaves us with the
 * behaviour we had before this, rather than a thrown error in a `ResizeObserver`.
 */
export function remeasureHeights(view: EditorView): void {
    // The reader is somewhere in this document, and a card that grew above them moves the page under
    // them unless somebody says so in the same breath (`scroll-anchor.ts`).
    holdScrollPosition(view);
    const internals = view as unknown as { viewState?: { mustMeasureContent?: boolean | string } };
    if (internals.viewState) {
        internals.viewState.mustMeasureContent = true;
    }
    view.requestMeasure();
}

/**
 * How tall each block embed was last drawn, so that scrolling past one twice does not move the page.
 *
 * CodeMirror draws what is near the viewport and no more, and a widget it is not drawing is as tall
 * as its `estimatedHeight` says — which was `-1`, "I do not know", and therefore one line of text. A
 * page of cards is then a document whose length depends on where in it the reader is standing:
 * scrolling up past a table took a thousand pixels out of the part above the viewport, the browser
 * clamped the scroll position to what was left, and the reader landed a screen below where they had
 * been going. On the way back down it grew again. Reported 2026-08-28 as the position resetting while
 * scrolling up, and measured the same day on a page of nine embeds — each one falling to 56px the
 * moment it left the viewport, and climbing back a beat after it returned.
 *
 * Two heights, because the two halves of the answer are asked of different elements. `block` is the
 * wrapper, which is the line CodeMirror measures. `card` is the host, which is where the space has to
 * be *held* while the container mounts again — otherwise the widget is redrawn empty, that emptiness
 * is measured, and the collapse happens anyway, one frame later than before.
 *
 * Keyed by what the source says rather than per editor: the same container at the same width is the
 * same height in every pane, near enough, and a wrong guess is corrected by the first measurement of
 * what was actually drawn. A number per embed a reader has scrolled past is not worth a lifetime.
 */
interface DrawnSize {
    block: number;
    card: number;
}

/** The heights each block embed was last drawn at, under its `sizeKey` (see `DrawnSize`). */
export const drawnSizes = new Map<string, DrawnSize>();

/** The key `drawnSizes` remembers a card under: what its source says, not which editor drew it. */
export function sizeKey(ref: EmbedRef): string {
    return `${ref.containerId}:${ref.mode}:${ref.width ?? "auto"}`;
}

/**
 * How long a card has to hold still before its height counts as its height, in milliseconds.
 *
 * A card does not arrive at a size, it climbs to one: mounting one measured 46px, then 325, then 340
 * over four frames, and a card whose container is still fetching its document is 21px of nothing for
 * as long as that takes. Any of those written down as "how tall this embed is" is worse than writing
 * nothing down, because the number is then reserved for and the collapse this whole mechanism exists
 * to prevent is the thing that gets remembered.
 *
 * So the last measurement wins only if nothing follows it. The wait is generous next to the ~100ms a
 * re-mount was measured taking, and costs nothing but a timer: an embed scrolled past before it
 * settles simply leaves the previous, good answer in place.
 */
const SETTLED = 300;

/** The wrapper's and the card's heights now, or undefined when either is zero. */
function measuredSize(wrapper: HTMLElement, host: HTMLElement): DrawnSize | undefined {
    const block = wrapper.getBoundingClientRect().height;
    const card = host.getBoundingClientRect().height;
    if (block <= 0 || card <= 0) {
        return undefined;
    }
    return { block, card };
}

/** A card on its way out of the DOM measures zero, and zero is not a height worth reserving. */
function rememberSize(key: string, wrapper: HTMLElement, host: HTMLElement): void {
    const size = measuredSize(wrapper, host);
    if (!size) {
        return;
    }
    drawnSizes.set(key, size);
}

/**
 * The same, but only ever upwards — a provisional answer for a card that may never be given the time
 * to settle.
 *
 * `SETTLED` is a good rule for *which* measurement to trust and a bad one for whether to keep any at
 * all. A card scrolled out of view before it has held still for 300ms left nothing behind, and
 * nothing is not neutral: `estimatedHeight` then answers `-1`, which CodeMirror reads as one line of
 * text. So a 414px card became 23px the moment it left the viewport, the page above the reader
 * shrank, and scrolling back up threw them twenty-three lines down. Measured five runs in six, and it
 * needed no more than scrolling away from a card within a third of a second of it appearing.
 *
 * Upwards only, because a mounting card *climbs* to its height — 46px, then 325, then 340 over four
 * frames — so the largest reading so far is the closest guess available at any moment, and each one
 * is strictly better than the one line that is the alternative. The settled measurement still
 * overwrites this unconditionally, which is what keeps a card that genuinely shrank from reserving
 * space it no longer needs.
 */
function rememberSizeIfLarger(key: string, wrapper: HTMLElement, host: HTMLElement): void {
    const size = measuredSize(wrapper, host);
    if (!size) {
        return;
    }
    const known = drawnSizes.get(key);
    if (known && known.block >= size.block) {
        return;
    }
    drawnSizes.set(key, size);
}

/**
 * The shape the shell is going to give a card, said ahead of it, for a card the editor already knows
 * the answer for (ADR 0227).
 *
 * The shell decides a card's shape asynchronously — it has to find the row and the type's plugin
 * first — and until it has, the card is drawn as a card: a grey box a line tall at the width of the
 * page. For a picture just pasted that box is the second of the sizes it used to flicker through, and
 * the editor does know the answer, because it drew the picture there a moment ago. One use each: the
 * shell's own answer is the truth from then on.
 */
export const knownShapes = new Map<
    string,
    { chrome: "card" | "none"; size: "natural" | "measure" | "page"; keepsAspect: boolean }
>();

/**
 * Tells the card about to be drawn for `containerId` how big it will be and what shape (ADR 0227).
 *
 * The paste path calls this with the stand-in's measurements just before it writes the embed, so the
 * card holds that height open while the file's view mounts (`watchCard`'s reserve) and wears the
 * picture's shape from its first frame.
 */
export function primeEmbed(
    containerId: string,
    drawn: {
        block: number;
        card: number;
        shape?: { chrome: "card" | "none"; size: "natural" | "measure" | "page"; keepsAspect: boolean };
    }
): void {
    if (drawn.block > 0 && drawn.card > 0) {
        drawnSizes.set(sizeKey({ containerId, mode: "embed" }), { block: drawn.block, card: drawn.card });
    }
    if (drawn.shape) {
        knownShapes.set(containerId, drawn.shape);
    }
}

/**
 * Puts the grip beside the embedded container's **first row** rather than the top of its card.
 *
 * A card has no first line of its own, so the block grip's usual rule — one line tall, from where the
 * block's first line starts — has nothing to measure. What it does have is the element the container
 * already marks as its first caret stop (`data-note-embed-entry="start"`, `@note/plugin-api`): for a
 * table that is cell (0,0), which is exactly the first row. Aiming at it means the grip lines up with
 * the row a person would say they were dragging, and any container that declares an entry gets this
 * for free — nothing here knows what a table is.
 *
 * Measured rather than assumed, because the row's height belongs to the plugin and is inside two
 * shadow roots. `getBoundingClientRect` reads through both; a stylesheet could not. Re-measured on
 * resize, since typing in a cell changes the row's height under the grip.
 *
 * ## And the editor is told, which is not a detail
 *
 * A container arrives **after** the widget that holds it: the card is an empty box when CodeMirror
 * measures it, and a table, a drawing or a PDF page fills it a moment later. CodeMirror does not watch
 * for that, so its height map kept the empty box's height for the rest of the session — 56px for a
 * card drawn 172 — and every coordinate below the embed was resolved against a document a hundred
 * pixels shorter than the one on screen. `posAtCoords` answers `doc.length` for a point past the end
 * it believes in, so **clicking in the middle of the paragraph under a table put the caret at the end
 * of the document**, and the next character typed went there. Reported 2026-08-28 as the cursor
 * behaving strangely around embeds; measured the same day, in a document of one paragraph, one table
 * and one paragraph.
 *
 * `requestMeasure` is the whole fix: it schedules the measure pass that reads the real heights out of
 * the DOM. It is asked for in the same observer, because "the container changed size" is exactly the
 * moment the height map went stale — and it settles, because measuring changes no layout.
 *
 * **Failing an entry, the grip is as tall as what was drawn, up to a card's worth.** The fallback used
 * to be flat — the top of the card and 1.9rem, which is a caption strip, because a card is what a
 * block embed nearly always is. An embed that is *not* a card and not tall — a citation is two lines
 * of a bibliography with no border at all — then got a handle half as tall again as the thing it
 * belonged to, hanging below it into the paragraph underneath, with its glyph centred on nothing. The
 * cap is what keeps every card's grip exactly where it was: a card is always taller than it, so the
 * minimum is the old number, and only something shorter than a caption strip can change the answer.
 */
/** `1.9rem`, the height `.cm-note-embed-block` gives a grip when there is nothing better to say. */
const CARD_GRIP = 30.4;

/**
 * Publishes the container's extent (`traceExtent`) and stands the grip beside its first row — or, for
 * a container with no rows, at the top of what it drew, at most `CARD_GRIP` tall.
 */
function traceAndPlaceGrip(wrapper: HTMLElement, host: HTMLElement): void {
    const box = wrapper.getBoundingClientRect();
    const drawn = traceExtent(wrapper, host, box);
    const entry = findEntry(host.shadowRoot ?? host, "start");
    const row = entry?.getBoundingClientRect();
    if (row && row.height > 0) {
        wrapper.style.setProperty("--cm-note-grip-top", `${row.top - box.top}px`);
        wrapper.style.setProperty("--cm-note-grip-height", `${row.height}px`);
        return;
    }
    const height = Math.min(drawn.bottom - drawn.top, CARD_GRIP);
    if (height <= 0) {
        return;
    }
    wrapper.style.setProperty("--cm-note-grip-top", `${drawn.top - box.top}px`);
    wrapper.style.setProperty("--cm-note-grip-height", `${height}px`);
}

/**
 * Everything a drawn card is watched for, all of it hanging off one `ResizeObserver`.
 *
 * Three answers come out of the same measurement, so they are asked together: where the grip stands
 * beside the container's first row, what height this embed settles at (`drawnSizes`), and — until it
 * has one — the height it had last time. The fourth is the one it tells CodeMirror about: a card that
 * changed size is a document whose lines have moved, which is both a height map to re-read and a
 * reader to keep still.
 */
export function watchCard(view: EditorView, wrapper: HTMLElement, host: HTMLElement, key: string): () => void {
    let frame = 0;
    let settling = 0;
    let holding = 0;
    /*
     * The card keeps the size it had, for as long as it takes to get it back.
     *
     * `estimatedHeight` holds the space while the widget is *not drawn*; this holds it through the
     * moment it is drawn again, which is the same collapse arriving from the other side. A container
     * mounts over several frames — a card measured 46px, then 325, then 340 — and without this the
     * reader watching that part of the page sees the card they scrolled back to appear as an empty
     * strip and then shove everything under it down.
     *
     * Given up after `SETTLED` whatever has happened by then, because the alternative is a hole in
     * the page that nothing ever closes: a container that is genuinely shorter than it used to be, or
     * one whose plugin never answers, would otherwise keep a seat warm for the rest of the session.
     * A `min-block-size` is only ever a floor, so a container that comes back *taller* is unaffected.
     */
    const reserve = drawnSizes.get(key)?.card ?? 0;
    let reserving = reserve > 0;
    const release = (): void => {
        clearTimeout(holding);
        if (!reserving) {
            return;
        }
        reserving = false;
        host.style.minBlockSize = "";
        remember();
    };
    // Every size this card is drawn at passes through here, and the one it stops at is the one worth
    // keeping — see `SETTLED`. Never the size it is being *held* at, which is a memory of a memory.
    const remember = (): void => {
        /**
         * Before the `reserving` guard, deliberately.
         *
         * That guard is right about the *settled* measurement: while the card is being held open at
         * a remembered height, what it measures is that memory, and writing it back is a memory of a
         * memory. It is wrong as a reason to record nothing, and recording nothing is how a poor first
         * guess became permanent — a card scrolled past on its second visit inside the 300ms hold
         * could never improve on the 46px climbing value its first visit left behind, so it collapsed
         * to 46px every time thereafter.
         *
         * Monotonic, which is what makes it safe here: the held height *equals* what is stored, so
         * being held writes nothing. Only genuine growth past the reserve gets through.
         */
        rememberSizeIfLarger(key, wrapper, host);
        if (reserving) {
            return;
        }
        clearTimeout(settling);
        settling = window.setTimeout(() => rememberSize(key, wrapper, host), SETTLED);
    };
    if (reserving) {
        host.style.minBlockSize = `${reserve}px`;
        holding = window.setTimeout(release, SETTLED);
    }
    const measure = (): void => {
        remember();
        traceAndPlaceGrip(wrapper, host);
    };
    // After the frame the mount painted in: the promise resolves when the container is created, which
    // is before its rows have been laid out and therefore before any of them has a height.
    frame = requestAnimationFrame(measure);

    const observer = new ResizeObserver(() => {
        measure();
        remeasureHeights(view);
    });
    observer.observe(host);
    /*
     * The wrapper as well, because the insets `traceExtent` writes are measured *from* its edges.
     *
     * A card capped at the embed measure does not change size when the window does — only the
     * wrapper around it does — so a narrowed window left a ring whose right edge was the old inset
     * taken from the new, nearer edge: 340px short of the table it was drawn around (2026-09-16).
     * Observing a second element costs one more callback on the resizes that already happen.
     */
    observer.observe(wrapper);
    return () => {
        cancelAnimationFrame(frame);
        clearTimeout(settling);
        clearTimeout(holding);
        observer.disconnect();
    };
}

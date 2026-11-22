import { EditorView, WidgetType } from "@codemirror/view";
import type { Line } from "@codemirror/state";
import { findAllMarked, findEntry } from "./embed-nav.js";
import { createSizeGrips, setEmbedWidth, setImageWidth, showWidth } from "./embed-resize.js";
import { removeEmbed, selectEmbed } from "./embed-select.js";
import { showIcon } from "./icons.js";
import { openMenu, type MenuItem } from "./menu.js";
import { askForImagePreview } from "../preview.js";
import { decodeEmbed, encodeEmbed, type EmbedRef, type TimestampFormat } from "@note/editor-model";
import { drawTimestamp } from "../timestamp.js";
import { openTimestampPicker } from "./timestamp-picker.js";
import { outboundConfig, type OutboundConfig } from "./outbound-facet.js";
import { acceptableExport, negotiateExport, type ExportOffer } from "@note/protocol";
import { EMBED_EXTENT_ATTRIBUTE } from "@note/plugin-api";
import { copyText } from "@note/ui/lib/clipboard";
import { holdScrollPosition } from "./scroll-anchor.js";

/**
 * The rendered half of live preview: what stands in for source text when the cursor is elsewhere.
 *
 * Every widget here is plain DOM. That is deliberate — a widget is rebuilt whenever the decoration
 * set is, which is on every keystroke, so anything with a mount cost has to survive `eq()` rather
 * than be cheap to recreate. `eq()` is therefore the important method in this file, not `toDOM()`.
 *
 * ## `ignoreEvent` is the other method that matters
 *
 * `WidgetType.ignoreEvent()` returns **true** by default — "ignore all events" — which means a widget
 * that does not override it is a hole in the document that swallows every click. The cursor cannot be
 * put in it, and any `EditorView.domEventHandlers` registered for it never fire, because CodeMirror
 * discards the event before it reaches them. Every widget below therefore states its answer
 * explicitly, and there are only two:
 *
 * - **Stand-ins for source text** — the bullet, the checkbox, the rule, the image — say `false`.
 *   They are rendered markdown and clicking them means "put me in this text".
 * - **Chrome and other people's DOM** — the embed, the drag grip, the code header, the table — say
 *   `true` and handle what they need themselves. An embed's clicks belong to the container inside it,
 *   and the grip and the header are controls rather than text.
 */

/**
 * The grip that picks up a whole block, built in one place because it appears in two.
 *
 * On an ordinary block — a heading, a fenced code block — it is a widget decoration sitting at the
 * start of the line (`block-drag.ts`). A **block embed** cannot have one: its line is replaced by a
 * `block: true` decoration, which removes the `.cm-line` element itself, and a widget decorating a
 * position inside a replaced range is never drawn. That is why an embedded table had no grip while
 * every heading above it did. So the embed carries its own, inside the widget that replaced its line,
 * and both are the same element with the same class — `block-drag`'s `dragstart` listener finds either
 * by `closest('.cm-note-block-handle')` and neither knows which case it is.
 */
export function createBlockGrip(): HTMLElement {
    const grip = document.createElement("span");
    grip.className = "cm-note-block-handle";
    grip.draggable = true;
    grip.setAttribute("aria-hidden", "true");
    grip.setAttribute("data-tip", "Drag to move");
    // The glyph is a child rather than this element's own text so the two can be sized independently:
    // the box keeps the *line's* font, which is what lets the stylesheet express "one line tall" and
    // "as far down as this heading's leading" in `em` and `lh` and have them scale, while the glyph
    // is pinned to one absolute size so every grip in the document looks the same.
    const glyph = document.createElement("span");
    glyph.className = "cm-note-block-handle-glyph";
    glyph.textContent = "⠿";
    grip.appendChild(glyph);
    return grip;
}

/** Renders another container inline. Supplied by the host — `ContainerContext.ui.embed`. */
export type EmbedRenderer = (
    containerId: string,
    element: HTMLElement,
    options?: {
        mode?: "full" | "embed" | "sidebar" | "reference";
        /** The host is a reading surface, so what is mounted must be one too. See `UiApi.embed`. */
        readonly?: boolean;
    }
) => Promise<() => void>;

/** The `-` of a bullet list, once it is allowed to look like a bullet. */
export class BulletWidget extends WidgetType {
    override eq(): boolean {
        return true;
    }

    override toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "cm-note-bullet";
        span.textContent = "•";
        return span;
    }

    override ignoreEvent(): boolean {
        return false;
    }
}

/**
 * `:tada:` drawn as 🎉 while its line is not being edited — the same bargain as a heading's `##`.
 * The shortcode stays in the document, because that is what RocketChat reads (`emoji.ts`).
 */
export class EmojiWidget extends WidgetType {
    constructor(
        private readonly char: string,
        private readonly name: string
    ) {
        super();
    }

    override eq(other: EmojiWidget): boolean {
        return other.char === this.char && other.name === this.name;
    }

    override toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "cm-note-emoji";
        span.setAttribute("role", "img");
        span.setAttribute("aria-label", this.name);
        span.textContent = this.char;
        return span;
    }

    override ignoreEvent(): boolean {
        return false;
    }
}

/**
 * `<t:…>` off the line being edited: the moment in the reader's clock (`timestamp.ts`).
 *
 * A click opens the picker on it, in an editable document — the markup is forty characters of ISO
 * nobody wants to edit by hand, and the picker is where the moment came from in the first place.
 */
export class TimestampWidget extends WidgetType {
    constructor(
        private readonly time: number,
        private readonly format: TimestampFormat,
        /** How long the markup is, so a click knows what to replace. */
        private readonly length: number
    ) {
        super();
    }

    override eq(other: TimestampWidget): boolean {
        return other.time === this.time && other.format === this.format && other.length === this.length;
    }

    override toDOM(view: EditorView): HTMLElement {
        const element = document.createElement("time");
        drawTimestamp(element, this.time, this.format);
        if (view.state.facet(EditorView.editable) && !view.state.readOnly) {
            element.classList.add("is-editable");
            element.addEventListener("mousedown", (event) => {
                if (event.button !== 0) {
                    return;
                }
                // Not a caret placement: that would put the line under edit and turn this into its
                // source before the picker could open over it.
                event.preventDefault();
                const from = view.posAtDOM(element);
                openTimestampPicker(view, from, from + this.length, {
                    time: this.time,
                    format: this.format,
                    editing: true
                });
            });
        }
        return element;
    }

    override ignoreEvent(event: Event): boolean {
        // The press that opens the picker is the widget's; everything else is the editor's as usual.
        return event.type === "mousedown" && (event.target as Element | null)?.closest?.(".is-editable") != null;
    }
}

/**
 * The number an ordered list item is rendered with, which is not always the one it is written with.
 *
 * Markdown numbers a list from its first item and ignores the rest — `1.` on every line is idiomatic,
 * because it means a list can be reordered without renumbering it, and every renderer in the world
 * prints 1, 2, 3. Live preview showed the digits as typed, so a list written that way rendered as
 * "1. 1. 1." and looked broken while being perfectly correct markdown.
 *
 * The source is untouched: this replaces the mark only while the line is inactive, so putting the
 * cursor on a line still shows the `1.` that is really there and typing still edits that. It is the
 * same bargain as the `##` of a heading — see `live-preview.ts`.
 */
export class OrderedMarkWidget extends WidgetType {
    constructor(private readonly label: string) {
        super();
    }

    override eq(other: OrderedMarkWidget): boolean {
        return other.label === this.label;
    }

    override toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "cm-note-ordered";
        span.textContent = this.label;
        return span;
    }

    override ignoreEvent(): boolean {
        return false;
    }
}

/**
 * The grip that makes a task item draggable, standing in for the `-` of its list mark.
 *
 * It takes the mark's place rather than being added beside it: the `-` is list syntax with no
 * meaning of its own once the checkbox is drawn (GFM renders task lists with `list-style: none`), and
 * reusing its slot means the handle costs no horizontal space and the text does not shift when it
 * appears on hover.
 */
export class TaskHandleWidget extends WidgetType {
    override eq(): boolean {
        return true;
    }

    override toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "cm-note-task-handle";
        span.draggable = true;
        span.setAttribute("aria-hidden", "true");
        span.setAttribute("data-tip", "Drag to reorder");
        span.textContent = "⠿";
        return span;
    }

    /** The drag is `taskDrag`'s, and the caret must not move to the mark when the grip is grabbed. */
    override ignoreEvent(): boolean {
        return true;
    }
}

/**
 * The checkbox drawn over a task list's `[ ]` / `[x]`. It only draws: ticking it is `toggleTask`
 * rewriting the source, so the change syncs and undoes like a keystroke.
 */
export class CheckboxWidget extends WidgetType {
    constructor(private readonly checked: boolean) {
        super();
    }

    override eq(other: CheckboxWidget): boolean {
        return other.checked === this.checked;
    }

    override toDOM(): HTMLElement {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = this.checked;
        input.className = "cm-note-task";
        // The click is handled by a CodeMirror event handler that rewrites the source, because the
        // document is the source: toggling a box has to edit `[ ]` into `[x]` like a keystroke would,
        // or the change would not sync, undo or persist.
        input.setAttribute("aria-hidden", "true");
        input.tabIndex = -1;
        return input;
    }

    /**
     * False, and the checkbox does not work without it: `toggleTask` is an
     * `EditorView.domEventHandlers` handler, and CodeMirror drops events from a widget that ignores
     * them before any handler runs. Ticking a box did nothing at all while this was the default.
     */
    override ignoreEvent(): boolean {
        return false;
    }
}

/**
 * What a collapsed opening fence shows: the language, and a copy button in its place on hover.
 *
 * It stands in for the whole ```` ```ts ```` line rather than for the backticks alone, so the block
 * gets a header instead of a stray "ts" floating above it. Both children are absolutely positioned
 * into the top-right corner of the line and cross-fade, which is why the line keeps its height and
 * the code below it does not move when the pointer arrives.
 *
 * The copy button writes the block's *source*, not the rendered text: what is on screen has had its
 * fences hidden and, once a grammar is loaded, has been split into token spans.
 */
export class CodeBlockHeaderWidget extends WidgetType {
    constructor(
        private readonly language: string,
        private readonly code: string
    ) {
        super();
    }

    override eq(other: CodeBlockHeaderWidget): boolean {
        return other.language === this.language && other.code === this.code;
    }

    override toDOM(): HTMLElement {
        const header = document.createElement("span");
        header.className = "cm-note-code-header";

        const language = document.createElement("span");
        language.className = "cm-note-code-lang";
        language.textContent = this.language;
        header.appendChild(language);

        const copy = document.createElement("button");
        copy.className = "cm-note-code-copy";
        copy.type = "button";
        copy.tabIndex = -1;
        showIcon(copy, "copy", "Copy");
        copy.addEventListener("click", (event) => {
            event.preventDefault();
            void copyText(this.code).then((ok) => {
                if (!ok) {
                    showIcon(copy, "x", "Copy failed");
                    return;
                }
                showIcon(copy, "check", "Copied");
                copy.classList.add("cm-note-code-copied");
                setTimeout(() => {
                    showIcon(copy, "copy", "Copy");
                    copy.classList.remove("cm-note-code-copied");
                }, 1200);
            });
        });
        header.appendChild(copy);
        return header;
    }

    /** The header is chrome. Clicking it must not put the cursor in the fence and reveal the block. */
    override ignoreEvent(): boolean {
        return true;
    }
}

/** A thematic break (`---`) drawn as an `<hr>` in place of its source line. */
export class RuleWidget extends WidgetType {
    override eq(): boolean {
        return true;
    }

    override toDOM(): HTMLElement {
        const wrapper = document.createElement("div");
        wrapper.className = "cm-note-rule";
        wrapper.appendChild(document.createElement("hr"));
        return wrapper;
    }

    override ignoreEvent(): boolean {
        return false;
    }
}

/**
 * A markdown picture drawn in place of its source, at its `{width=…}` when it has one, ringed when a
 * selection covers it; it opens the shell's viewer (`preview.ts`).
 */
export class ImageWidget extends WidgetType {
    constructor(
        private readonly src: string,
        private readonly alt: string,
        private readonly width: number | undefined,
        /** Whether a selection covers the whole picture — the ring, and why the source is not shown. */
        private readonly selected: boolean
    ) {
        super();
    }

    override eq(other: ImageWidget): boolean {
        return (
            other.src === this.src &&
            other.alt === this.alt &&
            other.width === this.width &&
            other.selected === this.selected
        );
    }

    override toDOM(view: EditorView): HTMLElement {
        const image = document.createElement("img");
        image.className = this.selected ? "cm-note-image cm-note-image-selected" : "cm-note-image";
        image.src = this.src;
        image.alt = this.alt;
        showWidth(image, this.width);
        // A picture has no height until it has arrived, and the height map keeps whatever it measured
        // in the meantime — the same staleness `watchCard` describes for a card, and the
        // same one-line answer.
        image.addEventListener("load", () => remeasureHeights(view));
        /*
         * A picture in a document opens the same viewer as a picture anywhere else (`preview.ts`).
         *
         * **`mousedown`, and prevented.** On `click` this never fired: pressing on a widget moves the
         * caret onto the line it stands for, live preview reveals that line's source, and the `<img>`
         * this listener is attached to is gone before the mouse comes up. Preventing the default is
         * what keeps it there — and is the better gesture anyway, since a picture that vanished into
         * `![alt](url)` the instant it was clicked would be a picture nobody could open twice. The
         * caret still reaches the line by arrow key, or by a click on the text either side of it.
         */
        image.addEventListener("mousedown", (event) => {
            event.preventDefault();
            askForImagePreview(image, [{ src: this.src, alt: this.alt }]);
        });
        if (view.state.readOnly) {
            return image;
        }
        // Wrapped only where it can be resized. The box shrinks to the picture — `inline-block` with
        // no width of its own — so the handles on its edges are the picture's edges, whatever width
        // the picture has been given.
        const box = document.createElement("span");
        box.className = "cm-note-image-box";
        box.appendChild(image);
        // All three, unconditionally: this widget *is* a picture, so there is no instance of it whose
        // height is not decided by its width.
        box.append(
            ...createSizeGrips({
                measure: () => image,
                preview: (width) => showWidth(image, width),
                commit: (width) => setImageWidth(view, box, width)
            })
        );
        return box;
    }

    override ignoreEvent(): boolean {
        return false;
    }
}

/**
 * An embedded container (§3.3), mounted by the shell.
 *
 * The mount is asynchronous and the widget can be discarded before it resolves, so the disposer is
 * stored as a promise and `destroy` chains onto it. Dropping that would leak a container instance —
 * and with it a CRDT subscription — every time an embed scrolled out of the viewport.
 */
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
function remeasureHeights(view: EditorView): void {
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

const drawnSizes = new Map<string, DrawnSize>();

function sizeKey(ref: EmbedRef): string {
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
const knownShapes = new Map<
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
function watchCard(view: EditorView, wrapper: HTMLElement, host: HTMLElement, key: string): () => void {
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

/**
 * Where the container's own edges are, as insets from the frame it was given.
 *
 * The frame is the width of the page and stays that way — a frame that measured its contents would
 * make the document as wide as the widest table in it, which is what `contain: inline-size` on the
 * card is there to prevent. So a table three short columns wide sits in a box far wider than itself,
 * and everything the editor drew against that box was out in the empty part of it: the ⋯ button a
 * hand's width to the right of the grid, and the selection ring a page-wide rectangle around a
 * half-page table.
 *
 * A container that knows it is smaller than its frame says so by marking what it drew
 * (`EMBED_EXTENT_ATTRIBUTE`). It marks it twice over, because the host asks two different questions:
 *
 * - **Where does your chrome end**, so that mine does not land on top of it. That is the *outer*
 *   mark, grips and all, and it is where the ⋯ button stands beside.
 * - **What would a reader draw a line around.** That is the `"content"` mark — a table's grid without
 *   the strip of column grips over it or the column of row grips beside it, neither of which is even
 *   visible until the pointer is on them — and it is what the selection ring traces. Several elements
 *   may carry it; the union is the region, which is how a table marks two opposite corner cells.
 *
 * Measured through both shadow roots, which a stylesheet could not do, and published as custom
 * properties. Anything that marks nothing — a document, a drawing, a PDF, all of which fill the width
 * — keeps the frame's own edges, which is what the properties fall back to.
 *
 * Every inset is clamped at zero, because a table *wider* than the page is scrolled inside its own
 * box: its edges are then off the side of the pane, and chrome that followed them there would be
 * chrome nobody can reach.
 *
 * ## Beside is a claim about two axes, and neither of them held
 *
 * "The ⋯ stands beside what was drawn" needs somewhere to stand and a height to stand at, and both
 * were assumed. The two containers that are not cards each broke a different half:
 *
 * - **A container as wide as the frame has no beside.** The inset clamped to zero and the button came
 *   to rest *on* the container — for a full-width table, on the strip its column grips live in and
 *   ten pixels into the header row. So a container that marks its extent is given a **lane**: the
 *   wrapper keeps `--cm-note-embed-menu-lane` of padding on its trailing edge, the card is that much
 *   narrower than the frame, and the space beside is space that exists.
 *
 *   Unconditionally, and that is the point. Reserving it only when a container turned out to be too
 *   wide is a measurement that changes what it measured: the lane makes the card narrower, a table
 *   that just fitted stops fitting, and the answer flips on every pass. A rule with no "if" in it
 *   cannot oscillate — and it costs the narrow case nothing visible, because a container that marks
 *   an extent is one that is drawing narrower than its frame already.
 * - **A container shorter than the button has no corner.** The height used to be the constant
 *   `0.9rem`, a corner gap below the top of the frame, which is right for a card and only for a card.
 *   A one-line citation is 21px tall and the button is 24: inset a further 6.4 from the top, it hung a
 *   third of its height below the line it belongs to. A box too short to hold the button centres it
 *   instead — the same shape of reasoning as `CARD_GRIP` above, and by the same argument it changes
 *   nothing that was already right, since every card clears the threshold.
 */
/** `0.4rem`, the inset `.cm-note-embed-menu` keeps from the frame's corner on its own. */
const CORNER_GAP = 6.4;
/** The air between the container's own edge and the button, when there is room to stand beside it. */
const GAP_BESIDE = 6;

const CONTENT_EXTENT = `[${EMBED_EXTENT_ATTRIBUTE}="content"]`;
const OUTER_EXTENT = `[${EMBED_EXTENT_ATTRIBUTE}]:not(${CONTENT_EXTENT})`;

interface Box {
    top: number;
    right: number;
    bottom: number;
    left: number;
}

/**
 * What is marked, clipped to the box it was drawn in.
 *
 * A container can be **wider than the card it is in** — a table whose narrowest column is an unbreakable
 * id cannot shrink past it, so at a card narrowed to 215px the grid is still 819 and scrolls inside its
 * own scroller. Its cells are then laid out at coordinates a hundred pixels beyond the card's edge:
 * real rectangles, and every one of them behind the clip. Chrome placed against those is chrome
 * floating in the middle of the page beside a table that visibly ends somewhere else — the resize
 * handle a hand's width out into the prose, and the ring around a rectangle containing nothing.
 *
 * So the intersection, not the union: the visible edge of the thing is the answer to every question
 * this file asks, and past the card there is nothing to point at.
 */
function clipTo(box: Box, card: Box): Box {
    return {
        top: Math.max(box.top, card.top),
        right: Math.min(box.right, card.right),
        bottom: Math.min(box.bottom, card.bottom),
        left: Math.max(box.left, card.left)
    };
}

/** The element a node is drawn inside, stepping out of a shadow root to its host. */
function drawnInside(node: Element): Element | null {
    if (node.parentElement) {
        return node.parentElement;
    }
    const parent = node.parentNode;
    return parent instanceof ShadowRoot ? parent.host : null;
}

/**
 * An element's box, cut by every scroller between it and the card.
 *
 * `clipTo` alone is the card's edge, and that stopped being enough when the card was no longer the
 * only thing that clips: a table's grid scrolls inside a frame that is *narrower* than the card,
 * because the gutter its row grips stand in is beside the scroller rather than in it. Clipped to the
 * card, the ring around a table wider than its frame took in the gutter, and the grid then scrolled to
 * rest a grip's width inside its own outline. What is visible of a cell is what every scroller around
 * it lets through, so each one is asked — per axis, since a scroller that clips sideways and lets the
 * page run on downwards does not cut the top or the bottom of anything.
 *
 * Only up to the card, and not past it: the editor's own scroller clips a card scrolled half out of
 * the page, and insets taken from that would put the ring in the wrong place the moment it scrolls
 * back. The card itself is `clipTo`'s business, as it always was.
 */
function visibleBox(element: Element, card: Element): Box {
    const rect = element.getBoundingClientRect();
    let box: Box = { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
    for (let around = drawnInside(element); around && around !== card; around = drawnInside(around)) {
        const style = getComputedStyle(around);
        const sideways = style.overflowX !== "visible";
        const downwards = style.overflowY !== "visible";
        if (!sideways && !downwards) {
            continue;
        }
        const edge = around.getBoundingClientRect();
        box = {
            top: downwards ? Math.max(box.top, edge.top) : box.top,
            right: sideways ? Math.min(box.right, edge.right) : box.right,
            bottom: downwards ? Math.min(box.bottom, edge.bottom) : box.bottom,
            left: sideways ? Math.max(box.left, edge.left) : box.left
        };
    }
    return box;
}

/**
 * The union of everything marked with this selector, as much of each as its scrollers let through, or
 * null if nothing marked is on screen.
 */
function markedBox(card: HTMLElement, selector: string): Box | null {
    let box: Box | null = null;
    for (const element of findAllMarked(card.shadowRoot ?? card, selector)) {
        if (element.getBoundingClientRect().width === 0) {
            continue;
        }
        const rect = visibleBox(element, card);
        box = box
            ? {
                  top: Math.min(box.top, rect.top),
                  right: Math.max(box.right, rect.right),
                  bottom: Math.max(box.bottom, rect.bottom),
                  left: Math.min(box.left, rect.left)
              }
            : rect;
    }
    return box;
}

/** @returns the box the container drew in, which is the card's own when it marked nothing. */
function traceExtent(wrapper: HTMLElement, host: HTMLElement, box: DOMRect): Box {
    const inset = (value: number): string => `${Math.max(0, value)}px`;
    /*
     * The card's own edge, which since embeds stopped being full width by default is not the frame's.
     *
     * It is the baseline every measurement below falls back to. A card capped at the embed measure
     * inside a wider document leaves real estate on its right, and everything the editor draws against
     * the *frame* was out in it: the ring around a rectangle of nothing, the ⋯ button a hand's width
     * from the thing whose menu it opens.
     */
    const card = host.getBoundingClientRect();
    // Clipped to the card, because a container may be wider than the box it was given and then the
    // part of it past the edge is scrolled away — see `clipTo`.
    const mark = (selector: string): Box | null => {
        const found = markedBox(host, selector);
        return found && clipTo(found, card);
    };
    const outer = mark(OUTER_EXTENT);
    // A container that marks only one of the two means the same thing by both.
    const marked = mark(CONTENT_EXTENT) ?? outer;
    const drawn = marked ?? card;
    wrapper.style.setProperty("--cm-note-embed-drawn-top", inset(drawn.top - box.top));
    wrapper.style.setProperty("--cm-note-embed-drawn-right", inset(box.right - drawn.right));
    wrapper.style.setProperty("--cm-note-embed-drawn-bottom", inset(box.bottom - drawn.bottom));
    wrapper.style.setProperty("--cm-note-embed-drawn-left", inset(drawn.left - box.left));

    const menu = wrapper.querySelector<HTMLElement>(".cm-note-embed-menu");
    if (!menu) {
        return drawn;
    }
    // Where the ⋯ button stands, as insets from the frame the stylesheet positions it against.
    //
    // Marked, it goes *beside* what was drawn rather than on top of it: the last column of a table has
    // a header and a grip of its own in exactly the corner this would otherwise cover. The corner gap
    // is part of the sum, since without subtracting it the button lands flush against the grid.
    //
    // Unmarked, it goes in the card's own top-right corner, which is where every other card in the
    // product keeps its menu — and the card's corner, not the frame's, since the two parted company
    // when embeds stopped being full width.
    const chrome = outer ?? marked;
    const stand = chrome ?? card;
    const button = menu.getBoundingClientRect();
    // The lane, and only for a container that said where it stops. An unmarked one fills the frame by
    // definition — narrowing it to make room would be taking width from a PDF to stand beside it.
    wrapper.style.setProperty(
        "--cm-note-embed-menu-lane",
        chrome ? `${GAP_BESIDE + button.width + CORNER_GAP}px` : "0px"
    );
    wrapper.style.setProperty(
        "--cm-note-embed-inset",
        inset(chrome ? box.right - chrome.right - GAP_BESIDE - button.width - CORNER_GAP : box.right - card.right)
    );
    wrapper.style.setProperty("--cm-note-embed-menu-top", `${stand.top - box.top + descent(stand, button.height)}px`);
    return drawn;
}

/**
 * How far below the top of the box the button starts: the corner gap, or centred when the box is too
 * short to hold both.
 *
 * The threshold is the only number here that means anything — a box that can hold the gap and the
 * button keeps the corner it always had, and every card can. What cannot is a citation, two lines of a
 * bibliography with no border at all; centring is what puts the button level with the text instead of
 * a third of its height below it.
 */
function descent(box: Box, height: number): number {
    const room = box.bottom - box.top;
    return room >= CORNER_GAP + height ? CORNER_GAP : (room - height) / 2;
}

/**
 * Which line a mounted embed is on, asked of the DOM rather than remembered.
 *
 * A widget outlives none of the transactions around it — the decoration set is rebuilt on every
 * keystroke — so a position captured when the card was built is stale by the time anyone clicks it.
 * `posAtDOM` answers from the current view, and throws for an element on its way out of it.
 */
function lineOf(view: EditorView, element: HTMLElement): Line | null {
    try {
        return view.state.doc.lineAt(view.posAtDOM(element));
    } catch {
        return null;
    }
}

/**
 * Rewrites this embed's line with a different `export=`, or with none.
 *
 * The same shape as `setEmbedWidth` and for the same reasons: the option lives in the source, so
 * choosing a format is an ordinary edit that moves with the text, undoes in one step, syncs to every
 * other window on the draft, and needs nothing else to be kept in step with it (ADR 0001).
 */
function setEmbedExportAs(view: EditorView, wrapper: HTMLElement, exportAs: string | undefined): void {
    if (view.state.readOnly) {
        return;
    }
    const line = lineOf(view, wrapper);
    const ref = line ? decodeEmbed(line.text) : null;
    if (!line || !ref) {
        return;
    }
    const insert = encodeEmbed({ ...ref, exportAs });
    if (insert !== line.text) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert }, userEvent: "input.export" });
    }
}

/**
 * "Send as …" — the formats this embed could leave as, in a composer.
 *
 * Only what the destination accepts is listed. A format mail would take and RocketChat would not is
 * not a choice a person is making in a chat composer; it is a file the recipient would be sent and
 * could not open, offered by a menu that knew better.
 *
 * The **negotiated** answer is what a ticked entry means when nobody has chosen: the menu shows the
 * default as selected rather than showing nothing selected, because "no choice" and "the first one"
 * look identical in the message that gets sent and should look identical here. Choosing that same
 * entry again clears the override rather than writing it — a draft whose source names the format that
 * was going to be used anyway is a draft that can never benefit from a better default.
 */
async function formatItems(
    view: EditorView,
    wrapper: HTMLElement,
    outbound: OutboundConfig,
    ref: EmbedRef
): Promise<MenuItem[]> {
    let offers: ExportOffer[];
    try {
        offers = (await outbound.formatsFor(ref.containerId)).filter((offer) =>
            acceptableExport(offer.mimeType, outbound.accepts, outbound.rejects)
        );
    } catch {
        // The type could not be asked — its plugin is not loaded, the container is gone. The rest of
        // the menu still works, which is the half that matters.
        return [];
    }
    // One offer is not a choice, and a menu that says "Send as: PDF" with nothing else under it is a
    // row of text pretending to be a control.
    if (offers.length < 2) {
        return [];
    }

    const negotiated = negotiateExport(offers, outbound.accepts, outbound.rejects) ?? offers[0];
    const effective = offers.find((offer) => offer.mimeType === ref.exportAs) ?? negotiated;
    return offers.map((offer) => ({
        section: "Send as",
        label: offer.label,
        icon: "file-output",
        checked: offer.mimeType === effective?.mimeType,
        disabled: view.state.readOnly,
        run: () => {
            setEmbedExportAs(view, wrapper, offer.mimeType === negotiated?.mimeType ? undefined : offer.mimeType);
            view.focus();
        }
    }));
}

/**
 * The ⋯ menu's own items for the card in `wrapper`: Reset width (when it has one), Turn into a
 * reference and Remove — each disabled on a read-only surface, and each reading the line again when run.
 */
function embedMenuItems(view: EditorView, wrapper: HTMLElement, ref: EmbedRef | null): MenuItem[] {
    // A width is set by dragging the edge, and a drag is not a gesture that can be undone by
    // dragging: getting back to "however wide this normally is" by hand is impossible, because
    // the default is not a number the person can see. So the menu says it in words.
    const items: MenuItem[] = [];
    if (ref?.width !== undefined) {
        items.push({
            label: "Reset width",
            icon: "move-horizontal",
            disabled: view.state.readOnly,
            run: () => {
                setEmbedWidth(view, wrapper, undefined);
                view.focus();
            }
        });
    }
    // A card is the thing itself on the page; a reference is its name inside a sentence. The
    // embed's width and send-as format mean nothing to a badge, so only the id and mode survive.
    items.push({
        label: "Turn into a reference",
        icon: "link",
        disabled: view.state.readOnly,
        run: () => {
            const at = lineOf(view, wrapper);
            const current = at ? decodeEmbed(at.text) : null;
            if (at && current) {
                const insert = encodeEmbed({ containerId: current.containerId, mode: "link" });
                view.dispatch({
                    changes: { from: at.from, to: at.to, insert },
                    selection: { anchor: at.from + insert.length },
                    userEvent: "input.embed-mode"
                });
                view.focus();
            }
        }
    });
    items.push({
        label: "Remove",
        icon: "trash",
        disabled: view.state.readOnly,
        run: () => {
            // Read again rather than closed over: the menu was open while the document could
            // have changed under it, from this editor or from a collaborator.
            const at = lineOf(view, wrapper);
            if (at) {
                view.dispatch(removeEmbed(view.state, at));
                view.focus();
            }
        }
    });
    return items;
}

/**
 * The ⋯ button in the card's top-right corner, and what is on its menu.
 *
 * Removing an embed had no gesture that did not involve knowing it was a line of markdown: put the
 * caret somewhere beside it and press Backspace, and hope that was the right line. A control on the
 * card itself is where a person looks for it, and it is the same corner every other card in the
 * product keeps its menu in.
 *
 * The menu is opened from `menu.ts`, which is also what draws the editor's right-click menu, so the
 * two are one object with one dismissal rather than two that drift apart.
 */
function createEmbedMenu(view: EditorView, wrapper: HTMLElement): HTMLElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-note-embed-menu";
    // Out of the tab order: the document's tab stop is the text, and a document with twenty embeds in
    // it should not be twenty presses deep. The menu is reachable from the keyboard through the
    // selection instead — Backspace on a selected embed is the same command.
    button.tabIndex = -1;
    showIcon(button, "ellipsis", "Embed options");
    // The card is selected as the menu opens, so the menu and the document agree about what it acts
    // on — and `preventDefault` keeps that selection from being undone by the browser's own focus.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
        event.preventDefault();
        const line = lineOf(view, wrapper);
        if (!line) {
            return;
        }
        selectEmbed(view, line);
        const ref = decodeEmbed(line.text);
        const items = embedMenuItems(view, wrapper, ref);

        // The format group, in a composer and nowhere else. It is the one thing on this menu that
        // needs an answer from the platform, so the menu is opened once, after it — a menu that
        // appeared and then grew a section under the pointer would move the item somebody was
        // reaching for.
        // Placed a frame later: selecting may have scrolled the card's top back into view (a tall
        // card whose ⋯ stays on screen while its top does not), and CodeMirror applies that scroll in
        // its next measure. Read before it, the menu opened where the button used to be.
        const place = (all: MenuItem[]): void => {
            requestAnimationFrame(() => {
                const box = button.getBoundingClientRect();
                openMenu(view.dom, box.left, box.bottom + 4, all);
            });
        };
        const outbound = view.state.facet(outboundConfig);
        if (!outbound || !ref) {
            place(items);
            return;
        }
        void formatItems(view, wrapper, outbound, ref).then((formats) => place([...items, ...formats]));
    });
    return button;
}

/**
 * The box the ⋯ stands beside, asked again on a click.
 *
 * The same answer `traceExtent` computes and for the same reason, recomputed rather than read back:
 * what it publishes are insets from the wrapper, and a click has viewport coordinates. Null for a
 * container that marked nothing, which is the honest answer — an unmarked container fills its frame,
 * so it has no beside.
 */
function chromeBox(host: HTMLElement): Box | null {
    const found = markedBox(host, OUTER_EXTENT) ?? markedBox(host, CONTENT_EXTENT);
    return found && clipTo(found, host.getBoundingClientRect());
}

/** Whether a press landed level with what the container drew, and to the left or right of it. */
function besideTheContent(host: HTMLElement, event: MouseEvent): boolean {
    const chrome = chromeBox(host);
    if (!chrome) {
        return false;
    }
    const level = event.clientY >= chrome.top && event.clientY <= chrome.bottom;
    return level && (event.clientX < chrome.left || event.clientX > chrome.right);
}

/**
 * Clicking the card — but not what is mounted inside it — selects it.
 *
 * The wrapper is full width and the card is as tall as the container in it, so there is real estate
 * around a narrow table or a short image that belongs to the embed and to nothing else. A click there
 * used to reach CodeMirror and put a caret on the line, which is exactly what `embed-select.ts` is
 * for; now it says so directly, and gets the scroll and the focus right on the way.
 *
 * `composedPath()[0]` rather than `target`, because the host element *is* the shadow host of whatever
 * is mounted: every click inside the container retargets to it, and `target` cannot tell the two
 * apart. The composed path is the real innermost element, and it is only the host or the wrapper when
 * the click landed on our own chrome.
 *
 * ## The space beside a container is not always outside it
 *
 * That test — the wrapper or the host, nothing else — is a test about *elements*, and it answers the
 * question only while the empty space beside the container is the wrapper's. For a type that takes the
 * page's width it is not: a citation's card is as wide as the paragraph above it while the citation
 * itself is one line of text, so everything to the right of that line is the container's own root, and
 * clicking there hit the guard and did nothing at all. Selecting is what a caret is for an object, and
 * the place a person clicks to get one is beside the thing.
 *
 * So a press is also ours when it lands level with what the container **marked** and outside it
 * horizontally — the same box the ⋯ stands beside, and the same argument: a container that has said
 * where it stops has said that past there is nobody's. Only marked containers, deliberately. Clicking
 * inside an embedded document has to reach the document, and an unmarked container is one that never
 * claimed to be narrower than its frame.
 *
 * Level, and not merely outside: a table's footer — "add a row", the header-row checkbox — is below
 * the grid and inside nothing, and clicking a checkbox should tick it rather than select the page it
 * is on.
 */
function selectOnClick(view: EditorView, wrapper: HTMLElement, host: HTMLElement): void {
    wrapper.addEventListener("mousedown", (event) => {
        const innermost = event.composedPath()[0];
        if (innermost !== wrapper && innermost !== host && !besideTheContent(host, event)) {
            return;
        }
        const line = lineOf(view, wrapper);
        if (!line) {
            return;
        }
        event.preventDefault();
        selectEmbed(view, line);
    });
}

/**
 * The full-width frame a block embed's `host` is drawn in: the grip, and on an editable surface the ⋯
 * menu and the size handles, then the host itself, selected by a click beside it.
 */
function wrapBlock(view: EditorView, host: HTMLElement): HTMLElement {
    const root = document.createElement("div");
    root.className = "cm-note-embed-block";
    // Before the host, so the grip is the first thing in the wrapper and CSS can put it in the
    // margin beside the card's first line without it being inside the container's own DOM.
    root.appendChild(createBlockGrip());
    // Nothing on the menu applies to a surface that cannot be edited — an export, a preview,
    // a mail body — and a button that opens one disabled item is worse than no button.
    if (!view.state.readOnly) {
        root.appendChild(createEmbedMenu(view, root));
        // Said on the card, because the card is a shadow host and the caption inside it has to
        // move out from under this button (`state/plugins.ts`). Only where the button exists:
        // rendered markdown — a chat message, a mail — has no editor around it, and the strip
        // was sliding aside on hover to make room for nothing at all.
        host.dataset.noteEmbedMenu = "";
        // Three handles for every card, and the stylesheet shows the two that mean something
        // only where the container said its proportions are fixed (`data-note-embed-aspect`).
        // Drawn now rather than when that answer arrives, because it arrives asynchronously —
        // the shell has to fetch the row and load the plugin — and a control that appears a
        // beat after the thing it belongs to is a control nobody trusts.
        root.append(
            ...createSizeGrips({
                measure: () => host,
                preview: (width) => showWidth(host, width),
                commit: (width) => setEmbedWidth(view, root, width)
            })
        );
    }
    root.appendChild(host);
    selectOnClick(view, root, host);
    return root;
}

/**
 * An `!embed[…]` drawn as the container itself (a block card) or as a badge in the line, mounted through
 * the host's {@link EmbedRenderer}. Equal regardless of width, so a resize does not remount it.
 */
export class EmbedWidget extends WidgetType {
    private dispose: Promise<() => void> | undefined;
    private unwatch: (() => void) | undefined;

    constructor(
        private readonly ref: EmbedRef,
        private readonly render: EmbedRenderer | undefined,
        private readonly block: boolean
    ) {
        super();
    }

    /**
     * The width is deliberately **not** compared.
     *
     * Two widgets that differ only in how wide they are must count as the same widget, or every frame
     * of a resize drag would tear the card down and mount the container again. The width is applied to
     * the DOM by a view plugin instead — see `embed-resize.ts`, which is the same bargain
     * `embed-select.ts` makes for the selection ring.
     */
    override eq(other: EmbedWidget): boolean {
        return (
            other.ref.containerId === this.ref.containerId &&
            other.ref.mode === this.ref.mode &&
            other.block === this.block
        );
    }

    /**
     * How much room to keep for this card when it is not being drawn — `drawnSizes` above, and the
     * reason it is written down.
     *
     * Block only. An inline embed is a badge in a sentence, whose height is the line it is in and
     * whose `estimatedHeight` CodeMirror reads for a different question entirely (whether the widget
     * is tall enough to matter to the height map at all).
     */
    override get estimatedHeight(): number {
        return this.block ? (drawnSizes.get(sizeKey(this.ref))?.block ?? -1) : -1;
    }

    override toDOM(view: EditorView): HTMLElement {
        const host = document.createElement(this.block ? "div" : "span");
        host.className = "cm-note-embed";
        host.setAttribute("data-note-embed", this.ref.containerId);
        // The width this embed was given, applied as the card is built so that a document opens at
        // the layout it was left in rather than at the default for a frame. Keeping it there
        // afterwards is `embedResize`'s job, for the reason `eq` gives above.
        showWidth(host, this.ref.width);
        // The shape, when the editor already knows it (`primeEmbed`); the shell writes the same
        // attributes once it has looked, and its answer is the one that stays.
        const shape = this.block && this.ref.mode === "embed" ? knownShapes.get(this.ref.containerId) : undefined;
        if (shape) {
            knownShapes.delete(this.ref.containerId);
            host.dataset.noteEmbedChrome = shape.chrome;
            host.dataset.noteEmbedSize = shape.size;
            if (shape.keepsAspect) {
                host.dataset.noteEmbedAspect = "";
            }
        }

        // A block embed is wrapped: the wrapper owns the vertical space as padding, the card owns the
        // border. A margin on the card would be space CodeMirror's height map cannot see, and every
        // click below the embed would land a line low.
        const root = this.block ? wrapBlock(view, host) : host;

        if (this.block) {
            // Started before the mount rather than after it, because two of the three things it
            // measures are true of an empty card: where its trailing edge is, which is where the
            // resize handle stands, and where the ⋯ button goes. The observer catches the rest when
            // the container arrives and every time it changes size afterwards.
            this.unwatch = watchCard(view, root, host, sizeKey(this.ref));
        }
        if (!this.render) {
            // Standalone use — mail compose before a draft exists, a unit test, the render service
            // rendering a fragment with no shell around it. A placeholder is more honest than showing
            // nothing; it is deliberately *not* the source, because a uuid on the page tells the
            // reader how embeds are stored and nothing they can use.
            host.textContent = this.ref.mode === "link" ? "Reference" : "Embedded container";
            host.classList.add("cm-note-embed-unmounted");
            return root;
        }
        // Editable when the document is. What is embedded in a page is *part of the page* — a table in
        // a document is the document's table — so a reader of an editable page can edit it, and only
        // a read-only surface (rendered markdown, an export) clamps it. `readonly` is a clamp on the
        // way down and never a grant: nobody edits a container they may not edit.
        //
        // `link` mode asks for a **reference** instead: the shell draws the container as a badge, and
        // nothing of the container itself is mounted (§7.1).
        this.dispose = this.render(this.ref.containerId, host, {
            mode: this.ref.mode === "link" ? "reference" : "embed",
            readonly: view.state.readOnly
        });
        this.dispose.catch(() => {
            host.textContent = "This container could not be loaded.";
            host.classList.add("cm-note-embed-failed");
        });
        return root;
    }

    override destroy(): void {
        this.unwatch?.();
        this.unwatch = undefined;
        const pending = this.dispose;
        this.dispose = undefined;
        void pending?.then((dispose) => dispose()).catch(() => undefined);
    }

    /** Clicks, drags and keystrokes inside an embed belong to the embedded container, not to us. */
    override ignoreEvent(): boolean {
        return true;
    }
}

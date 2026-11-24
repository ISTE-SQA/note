import { EditorView, WidgetType } from "@codemirror/view";
import { createSizeGrips, setEmbedWidth, setImageWidth, showWidth } from "./embed-resize.js";
import { selectEmbed } from "./embed-select.js";
import { showIcon } from "./icons.js";
import { askForImagePreview } from "../preview.js";
import type { EmbedRef, TimestampFormat } from "@note/editor-model";
import { drawTimestamp } from "../timestamp.js";
import { openTimestampPicker } from "./timestamp-picker.js";
import { copyText } from "@note/ui/lib/clipboard";
import { chromeBox } from "./embed-extent.js";
import { createEmbedMenu, lineOf } from "./embed-menu.js";
import { attachReferenceMenu } from "./reference-menu.js";
import { drawnSizes, knownShapes, remeasureHeights, sizeKey, watchCard } from "./embed-size.js";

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

interface Drawing {
    /** The shell's mount, resolving to its disposer. */
    dispose?: Promise<() => void>;
    /** A card's size watcher. */
    unwatch?: () => void;
}

/** What each DOM an {@link EmbedWidget} drew is holding, keyed by the element `toDOM` returned. */
const drawings = new WeakMap<HTMLElement, Drawing>();

/**
 * An embedded container (§3.3), mounted by the shell.
 *
 * An `!embed[…]` drawn as the container itself (a block card) or as a badge in the line, mounted through
 * the host's {@link EmbedRenderer}. Equal regardless of width, so a resize does not remount it.
 *
 * The mount is asynchronous and the widget can be discarded before it resolves, so the disposer is
 * stored as a promise and `destroy` chains onto it. Dropping that would leak a container instance —
 * and with it a CRDT subscription — every time an embed scrolled out of the viewport.
 *
 * **Kept per drawing, not per widget** ({@link drawings}). One widget is drawn more than once: live
 * preview hands CodeMirror the same instance for a line it did not change, and a line redrawn for
 * another reason — a line decoration arriving, as the rule a block drop draws does — calls `toDOM`
 * again on it before `destroy` is called for the old DOM. Held on the instance, the second mount
 * overwrote the first's disposer and the old DOM's `destroy` then took down the **new** mount: a
 * badge whose page was dragged over went blank, an empty shadow root holding its place in the line,
 * and stayed that way (reported 2026-11-24, "existing references become invisible when I drag").
 */
export class EmbedWidget extends WidgetType {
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
     * How much room to keep for this card when it is not being drawn — `drawnSizes` (embed-size.ts), and the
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
        if (!this.block && this.ref.mode === "link") {
            // A badge has no ⋯ button; its commands — make it an embed again — are on its right-click.
            attachReferenceMenu(view, host);
        }

        const drawing: Drawing = {};
        drawings.set(root, drawing);
        if (this.block) {
            // Started before the mount rather than after it, because two of the three things it
            // measures are true of an empty card: where its trailing edge is, which is where the
            // resize handle stands, and where the ⋯ button goes. The observer catches the rest when
            // the container arrives and every time it changes size afterwards.
            drawing.unwatch = watchCard(view, root, host, sizeKey(this.ref));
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
        drawing.dispose = this.render(this.ref.containerId, host, {
            mode: this.ref.mode === "link" ? "reference" : "embed",
            readonly: view.state.readOnly
        });
        drawing.dispose.catch(() => {
            host.textContent = "This container could not be loaded.";
            host.classList.add("cm-note-embed-failed");
        });
        return root;
    }

    /** Tears down the mount drawn into `dom`, and only that one — see the class comment. */
    override destroy(dom: HTMLElement): void {
        const drawing = drawings.get(dom);
        drawings.delete(dom);
        drawing?.unwatch?.();
        // best-effort: a render that failed already said so in the card, and a teardown that throws
        // has nothing left to tear down for
        void drawing?.dispose?.then((dispose) => dispose()).catch(() => undefined);
    }

    /** Clicks, drags and keystrokes inside an embed belong to the embedded container, not to us. */
    override ignoreEvent(): boolean {
        return true;
    }
}

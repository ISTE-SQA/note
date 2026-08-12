import { type EditorView, WidgetType } from "@codemirror/view";
import { astToHtml, toAst, type EmbedRef } from "@note/editor-model";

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
 *   `true` and handle what they need themselves. An embed's clicks belong to the container inside it;
 *   the grip and the header are controls; the table maps the click to the cell you actually hit,
 *   which CodeMirror could not do because it sees one opaque block.
 */

/** Renders another container inline. Supplied by the host — `ContainerContext.ui.embed`. */
export type EmbedRenderer = (
    containerId: string,
    element: HTMLElement,
    options?: { mode?: "full" | "embed" | "sidebar" }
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
        span.setAttribute("title", "Drag to reorder");
        span.textContent = "⠿";
        return span;
    }

    /** The drag is `taskDrag`'s, and the caret must not move to the mark when the grip is grabbed. */
    override ignoreEvent(): boolean {
        return true;
    }
}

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
        copy.textContent = "Copy";
        copy.tabIndex = -1;
        copy.addEventListener("click", (event) => {
            event.preventDefault();
            void navigator.clipboard
                .writeText(this.code)
                .then(() => {
                    copy.textContent = "Copied";
                    copy.classList.add("cm-note-code-copied");
                    setTimeout(() => {
                        copy.textContent = "Copy";
                        copy.classList.remove("cm-note-code-copied");
                    }, 1200);
                })
                .catch(() => {
                    copy.textContent = "Failed";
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

export class ImageWidget extends WidgetType {
    constructor(
        private readonly src: string,
        private readonly alt: string
    ) {
        super();
    }

    override eq(other: ImageWidget): boolean {
        return other.src === this.src && other.alt === this.alt;
    }

    override toDOM(): HTMLElement {
        const image = document.createElement("img");
        image.className = "cm-note-image";
        image.src = this.src;
        image.alt = this.alt;
        return image;
    }

    override ignoreEvent(): boolean {
        return false;
    }
}

/**
 * A GFM table, rendered.
 *
 * Tables whose cells hold containers are a container type of their own (ADR 0001) and arrive here as
 * an embed, not as this. What this renders is the markdown table — which exists so that pasting one
 * in from anywhere else does not lose it, and so a document that only needs a grid of text does not
 * have to allocate a container to get one.
 */
export class TableWidget extends WidgetType {
    constructor(private readonly source: string) {
        super();
    }

    override eq(other: TableWidget): boolean {
        return other.source === this.source;
    }

    override toDOM(view: EditorView): HTMLElement {
        const wrapper = document.createElement("div");
        wrapper.className = "cm-note-table";
        // `astToHtml` escapes text and rejects dangerous URLs; this is the same renderer the export
        // path and the clipboard's `text/html` flavour use, so a table cannot look one way here and
        // another way in a PDF.
        wrapper.innerHTML = astToHtml(toAst(this.source));

        // Rendered rows map to source lines one for one, skipping the `| --- |` delimiter: the
        // header is line 0 and body row *n* is line *n + 1*. That correspondence is what lets a click
        // land in the cell it was aimed at instead of at the end of the table.
        const offsets = cellOffsets(this.source);
        wrapper.querySelectorAll("tr").forEach((row, index) => {
            const cells = offsets[index === 0 ? 0 : index + 1] ?? [];
            row.querySelectorAll("th, td").forEach((cell, column) => {
                const offset = cells[column];
                if (offset != null) {
                    cell.setAttribute("data-note-offset", String(offset));
                }
            });
        });

        wrapper.addEventListener("mousedown", (event) => {
            const cell = (event.target as HTMLElement | null)?.closest?.("[data-note-offset]");
            const offset = cell ? Number(cell.getAttribute("data-note-offset")) : 0;
            // `posAtDOM` rather than a stored offset: the table's position changes with every edit
            // above it, and holding it in the widget would mean rebuilding this on every keystroke.
            const base = view.posAtDOM(wrapper);
            event.preventDefault();
            view.focus();
            view.dispatch({
                selection: { anchor: Math.min(base + offset, base + this.source.length) },
                userEvent: "select.pointer"
            });
        });
        return wrapper;
    }

    /**
     * True — and the click handling above is why.
     *
     * Left to CodeMirror, a click anywhere in the table resolves to one position for the whole
     * replaced range, so every cell put the cursor in the same place. It sees a block; only this
     * widget knows the grid inside it.
     */
    override ignoreEvent(): boolean {
        return true;
    }
}

/**
 * The offset of each cell's content, per source line, relative to the start of the table.
 *
 * GFM rows are `|`-separated and line-based, so this is a scan rather than a parse. The pipes that
 * open and close a row are delimiters, not empty cells at either end, and a `\|` is content.
 */
function cellOffsets(source: string): number[][] {
    const rows: number[][] = [];
    let lineStart = 0;
    for (const line of source.split("\n")) {
        const cells: number[] = [];
        let start = line.startsWith("|") ? 1 : 0;
        for (let i = start; i <= line.length; i++) {
            const end = i === line.length;
            if (!end && !(line[i] === "|" && line[i - 1] !== "\\")) {
                continue;
            }
            const text = line.slice(start, i);
            // A trailing `|` closes the last cell rather than opening an empty one.
            if (!(end && text.trim() === "" && line[i - 1] === "|")) {
                cells.push(lineStart + start + (text.length - text.trimStart().length));
            }
            start = i + 1;
        }
        rows.push(cells);
        lineStart += line.length + 1;
    }
    return rows;
}

/**
 * An embedded container (§3.3), mounted by the shell.
 *
 * The mount is asynchronous and the widget can be discarded before it resolves, so the disposer is
 * stored as a promise and `destroy` chains onto it. Dropping that would leak a container instance —
 * and with it a CRDT subscription — every time an embed scrolled out of the viewport.
 */
export class EmbedWidget extends WidgetType {
    private dispose: Promise<() => void> | undefined;

    constructor(
        private readonly ref: EmbedRef,
        private readonly render: EmbedRenderer | undefined,
        private readonly block: boolean
    ) {
        super();
    }

    override eq(other: EmbedWidget): boolean {
        return (
            other.ref.containerId === this.ref.containerId &&
            other.ref.mode === this.ref.mode &&
            other.block === this.block
        );
    }

    override toDOM(): HTMLElement {
        const host = document.createElement(this.block ? "div" : "span");
        host.className = "cm-note-embed";
        host.setAttribute("data-note-embed", this.ref.containerId);

        // A block embed is wrapped: the wrapper owns the vertical space as padding, the card owns the
        // border. A margin on the card would be space CodeMirror's height map cannot see, and every
        // click below the embed would land a line low.
        let root = host;
        if (this.block) {
            root = document.createElement("div");
            root.className = "cm-note-embed-block";
            root.appendChild(host);
        }

        if (!this.render) {
            // Standalone use — mail compose before a draft exists, a unit test, the render service
            // rendering a fragment with no shell around it. Showing the reference is more honest than
            // showing nothing, and it is what the source says anyway.
            host.textContent = `!embed[${this.ref.containerId}]`;
            host.classList.add("cm-note-embed-unmounted");
            return root;
        }
        this.dispose = this.render(this.ref.containerId, host, { mode: "embed" });
        this.dispose.catch(() => {
            host.textContent = "This container could not be loaded.";
            host.classList.add("cm-note-embed-failed");
        });
        return root;
    }

    override destroy(): void {
        const pending = this.dispose;
        this.dispose = undefined;
        void pending?.then((dispose) => dispose()).catch(() => undefined);
    }

    /** Clicks, drags and keystrokes inside an embed belong to the embedded container, not to us. */
    override ignoreEvent(): boolean {
        return true;
    }
}

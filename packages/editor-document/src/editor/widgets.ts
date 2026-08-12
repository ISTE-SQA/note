import { syntaxTree } from "@codemirror/language";
import { WidgetType, type EditorView } from "@codemirror/view";
import { encodeEmbed, type EmbedRef } from "@note/editor-model";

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

/** Renders another container inline. Supplied by the host — `ContainerContext.ui.embed`. */
export type EmbedRenderer = (
    containerId: string,
    element: HTMLElement,
    options?: {
        mode?: "full" | "embed" | "sidebar";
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
 * The three states of the copy button, as lucide's own paths.
 *
 * Drawn by hand rather than imported: this package is the editor core, used by the shell, by the
 * render service and by plugins, and it has no icon dependency — one button is not a reason to give
 * it one. The geometry is lucide's `copy`, `check` and `x` at their published 24×24, so the button
 * matches every other icon in the product without either side knowing about the other.
 */
const iconPaths = {
    copy: [
        // Lucide draws the front sheet as a `<rect rx="2">`; the same shape as a path, so that one
        // loop can build any of these.
        "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z",
        "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"
    ],
    check: ["M20 6 9 17l-5-5"],
    x: ["M18 6 6 18", "m6 6 12 12"]
} as const;

/** Puts one of {@link iconPaths} in the button, with the label a screen reader gets instead. */
function show(button: HTMLElement, icon: keyof typeof iconPaths, label: string): void {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    for (const definition of iconPaths[icon]) {
        const path = document.createElementNS(ns, "path");
        path.setAttribute("d", definition);
        svg.appendChild(path);
    }
    button.replaceChildren(svg);
    button.setAttribute("aria-label", label);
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
        show(copy, "copy", "Copy");
        copy.addEventListener("click", (event) => {
            event.preventDefault();
            void navigator.clipboard
                .writeText(this.code)
                .then(() => {
                    show(copy, "check", "Copied");
                    copy.classList.add("cm-note-code-copied");
                    setTimeout(() => {
                        show(copy, "copy", "Copy");
                        copy.classList.remove("cm-note-code-copied");
                    }, 1200);
                })
                .catch(() => {
                    show(copy, "x", "Copy failed");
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
 * An embedded container (§3.3), mounted by the shell.
 *
 * The mount is asynchronous and the widget can be discarded before it resolves, so the disposer is
 * stored as a promise and `destroy` chains onto it. Dropping that would leak a container instance —
 * and with it a CRDT subscription — every time an embed scrolled out of the viewport.
 */
export class EmbedWidget extends WidgetType {
    private dispose: Promise<() => void> | undefined;
    /** Takes the menu's document-level listener off again; see {@link destroy}. */
    private release: (() => void) | undefined;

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
            // Not merely cosmetic: the flag decides what the container was *mounted* as, and a widget
            // kept across a change to it would keep the old mount.
            other.ref.editable === this.ref.editable &&
            other.block === this.block
        );
    }

    override toDOM(view: EditorView): HTMLElement {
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
            if (!view.state.readOnly) {
                root.appendChild(this.menu(view, host));
            }
        }

        if (!this.render) {
            // Standalone use — mail compose before a draft exists, a unit test, the render service
            // rendering a fragment with no shell around it. A placeholder is more honest than showing
            // nothing; it is deliberately *not* the source, because a uuid on the page tells the
            // reader how embeds are stored and nothing they can use.
            host.textContent = "Embedded container";
            host.classList.add("cm-note-embed-unmounted");
            return root;
        }
        // Read-only unless this embed says otherwise. `readonly` is a clamp on the way down — a
        // reading surface stays a reading surface — so "on" here means "as editable as the container
        // itself allows", never more.
        this.dispose = this.render(this.ref.containerId, host, { mode: "embed", readonly: !this.ref.editable });
        this.dispose.catch(() => {
            host.textContent = "This container could not be loaded.";
            host.classList.add("cm-note-embed-failed");
        });
        return root;
    }

    override destroy(): void {
        const pending = this.dispose;
        this.dispose = undefined;
        this.release?.();
        this.release = undefined;
        void pending?.then((dispose) => dispose()).catch(() => undefined);
    }

    /** Clicks, drags and keystrokes inside an embed belong to the embedded container, not to us. */
    override ignoreEvent(): boolean {
        return true;
    }

    /**
     * The embed's own controls: a `⋯` in the corner of the card, and the little menu it opens.
     *
     * The wrapper is a *corner zone* rather than a floating button — see the stylesheet. It is why
     * `data-open` is written here: while the menu is open the button has to stay visible even though
     * the pointer has moved off the zone and onto the menu it opened.
     *
     * Block embeds only. An inline embed is a chip inside a sentence with nowhere to put a button,
     * and nothing to gain from being editable in place either.
     *
     * It is built here rather than by the host because what it changes is the *source*: turning
     * editing on rewrites `!embed[…]{mode=embed}` into `…{mode=embed,edit=on}`, which is an edit to
     * the document like any other — it syncs, it undoes, and it copies with the text. The shell has
     * no way to write into a document it is only embedding a container into.
     */
    private menu(view: EditorView, host: HTMLElement): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "cm-note-embed-menu";

        const button = document.createElement("button");
        button.type = "button";
        button.className = "cm-note-embed-more";
        button.setAttribute("aria-label", "Embed options");
        button.setAttribute("aria-expanded", "false");
        button.tabIndex = -1;
        button.textContent = "⋯";

        const list = document.createElement("div");
        list.className = "cm-note-embed-menu-list";
        list.hidden = true;

        const open = (next: boolean): void => {
            list.hidden = !next;
            button.setAttribute("aria-expanded", String(next));
            wrap.toggleAttribute("data-open", next);
        };
        const close = (): void => open(false);
        // Any press anywhere else closes it, which is what every other menu in the product does.
        const onPointerDown = (event: MouseEvent): void => {
            if (!wrap.contains(event.target as Node)) {
                close();
            }
        };
        document.addEventListener("mousedown", onPointerDown, true);
        this.release = () => document.removeEventListener("mousedown", onPointerDown, true);

        for (const editable of [false, true]) {
            const item = document.createElement("button");
            item.type = "button";
            item.className = "cm-note-embed-menu-item";
            item.textContent = editable ? "Editable" : "Read-only";
            if (this.ref.editable === editable) {
                item.classList.add("cm-note-embed-menu-on");
            }
            item.addEventListener("click", (event) => {
                event.preventDefault();
                close();
                this.setEditable(view, host, editable);
            });
            list.appendChild(item);
        }

        button.addEventListener("click", (event) => {
            event.preventDefault();
            open(list.hidden);
        });

        wrap.append(button, list);
        return wrap;
    }

    /**
     * Rewrites this embed's source with the flag set.
     *
     * The range is looked up at the moment of the click rather than remembered: a widget survives
     * edits elsewhere in the document (that is what `eq` is for), so a position captured when it was
     * built is a position that has since moved.
     */
    private setEditable(view: EditorView, host: HTMLElement, editable: boolean): void {
        if (editable === this.ref.editable) {
            return;
        }
        const pos = view.posAtDOM(host);
        let node = syntaxTree(view.state).resolveInner(pos, 1);
        while (node.parent && node.name !== "Embed") {
            node = node.parent;
        }
        if (node.name !== "Embed") {
            return;
        }
        view.dispatch({
            changes: { from: node.from, to: node.to, insert: encodeEmbed({ ...this.ref, editable }) },
            userEvent: "input.embed.editable"
        });
    }
}

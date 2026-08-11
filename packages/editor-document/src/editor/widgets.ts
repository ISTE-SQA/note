import { WidgetType } from "@codemirror/view";
import { astToHtml, toAst, type EmbedRef } from "@note/editor-model";

/**
 * The rendered half of live preview: what stands in for source text when the cursor is elsewhere.
 *
 * Every widget here is plain DOM. That is deliberate — a widget is rebuilt whenever the decoration
 * set is, which is on every keystroke, so anything with a mount cost has to survive `eq()` rather
 * than be cheap to recreate. `eq()` is therefore the important method in this file, not `toDOM()`.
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

    override toDOM(): HTMLElement {
        const wrapper = document.createElement("div");
        wrapper.className = "cm-note-table";
        // `astToHtml` escapes text and rejects dangerous URLs; this is the same renderer the export
        // path and the clipboard's `text/html` flavour use, so a table cannot look one way here and
        // another way in a PDF.
        wrapper.innerHTML = astToHtml(toAst(this.source));
        return wrapper;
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
        host.className = this.block ? "cm-note-embed cm-note-embed-block" : "cm-note-embed";
        host.setAttribute("data-note-embed", this.ref.containerId);
        if (!this.render) {
            // Standalone use — mail compose before a draft exists, a unit test, the render service
            // rendering a fragment with no shell around it. Showing the reference is more honest than
            // showing nothing, and it is what the source says anyway.
            host.textContent = `!embed[${this.ref.containerId}]`;
            host.classList.add("cm-note-embed-unmounted");
            return host;
        }
        this.dispose = this.render(this.ref.containerId, host, { mode: "embed" });
        this.dispose.catch(() => {
            host.textContent = "This container could not be loaded.";
            host.classList.add("cm-note-embed-failed");
        });
        return host;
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

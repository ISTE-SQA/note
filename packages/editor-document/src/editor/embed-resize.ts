import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { blockEmbedLine } from "./embed-select.js";
import { decodeEmbed, encodeEmbed, encodeWidth, MIN_WIDTH, widthTail } from "@note/editor-model";

/**
 * Choosing how wide **this one** embed, table or picture should be (§7.1).
 *
 * A container type says how wide it wants to be in general (`ContainerTypeImpl.embedSize`) and the
 * stylesheet caps whatever has no opinion. That is the right default and it is only a default: a
 * diagram that has to be read beside its explanation wants the half of the page it is being explained
 * in, and the person reading the page is the only one who knows that.
 *
 * So the card carries a handle on its trailing edge, and dragging it writes a percentage into the
 * document — `!embed[…]{mode=embed,width=45}`, `![alt](src){width=45}`. Into the *document*, because
 * that is what makes the choice a fact about the page rather than about the session: it syncs, it
 * undoes, it copies with the text, and the reader on the other end of a share sees the layout that was
 * meant. Double-clicking the handle takes it out again and the default comes back.
 *
 * ## Why a percentage of the editor's content, and not of what is beside it
 *
 * The number is a percentage of the space the thing is offered, which for both a block embed and a
 * picture in a line is the width of `.cm-content`. Measuring the drag against that rather than against
 * pixels is what makes "half the page" still be half the page in a split pane, in a chat message and
 * on a page of an exported PDF. See `options.ts` for why there is no pixel form at all.
 */

/** The class on the handle. Restated from the shell's `.note-resizer` — see `style.css`. */
const GRIP = "cm-note-size-grip";

export interface SizeGripOptions {
    /** The element being sized, so a drag starts from the width it has rather than from a guess. */
    measure(): HTMLElement | null | undefined;
    /** Live feedback while the pointer is down. Nothing is written to the document until it comes up. */
    preview(width: number | undefined): void;
    /** The drag is over, or the handle was double-clicked: write it down. */
    commit(width: number | undefined): void;
}

/**
 * The handle itself.
 *
 * `pointerdown` is prevented as well as captured, and both halves matter. Prevented, because every
 * one of these sits inside a widget standing in for source text: without it the press moves the caret
 * onto that line, live preview reveals the markdown, and the element being dragged is destroyed
 * between the first and second frame of the gesture. Captured, because the whole point of the drag is
 * to leave the four pixels it started on.
 */
export function createSizeGrip(options: SizeGripOptions): HTMLElement {
    const grip = document.createElement("span");
    grip.className = GRIP;
    grip.setAttribute("aria-hidden", "true");
    grip.setAttribute("data-tip", "Drag to resize · double-click to reset");

    grip.addEventListener("mousedown", (event) => event.preventDefault());
    grip.addEventListener("dblclick", (event) => {
        event.preventDefault();
        options.preview(undefined);
        options.commit(undefined);
    });
    grip.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const element = options.measure();
        const frame = frameWidth(element);
        if (!element || frame <= 0) {
            return;
        }
        const from = event.clientX;
        const start = element.getBoundingClientRect().width;
        let chosen = percentOf(start, frame);

        const move = (moved: PointerEvent): void => {
            chosen = percentOf(start + (moved.clientX - from), frame);
            options.preview(chosen);
        };
        const done = (): void => {
            delete grip.dataset.dragging;
            grip.releasePointerCapture(event.pointerId);
            grip.removeEventListener("pointermove", move);
            grip.removeEventListener("pointerup", done);
            grip.removeEventListener("pointercancel", done);
            options.commit(chosen);
        };
        grip.dataset.dragging = "";
        grip.setPointerCapture(event.pointerId);
        grip.addEventListener("pointermove", move);
        grip.addEventListener("pointerup", done);
        grip.addEventListener("pointercancel", done);
    });
    return grip;
}

/**
 * What 100% means: the width of the editor's content column.
 *
 * Asked of the element's own layout rather than of the view, because the same handle is used inside a
 * table cell and in a document, and the containing block a percentage resolves against is whatever the
 * browser says it is. The offset parent is the nearest positioned ancestor, which for a block embed is
 * its wrapper and for a picture is the line it sits on — both of which are the content column's width.
 */
function frameWidth(element: HTMLElement | null | undefined): number {
    const line = element?.closest(".cm-line, .cm-note-embed-block");
    return line?.getBoundingClientRect().width ?? 0;
}

function percentOf(width: number, frame: number): number {
    return Math.min(100, Math.max(MIN_WIDTH, Math.round((width / frame) * 100)));
}

/** Applies a chosen width to an element, or takes it off again and lets the stylesheet decide. */
export function showWidth(element: HTMLElement | null | undefined, width: number | undefined): void {
    if (!element) {
        return;
    }
    // Both, and not one: `inline-size` is the width, and `max-inline-size` is what stops the
    // stylesheet's own cap — the measure a `fill` embed is held to — from cutting the chosen width
    // back down. Somebody who drags a diagram out to the full page means the full page.
    element.style.inlineSize = width === undefined ? "" : `${width}%`;
    element.style.maxInlineSize = width === undefined ? "" : `${width}%`;
}

/**
 * Writes a width onto the block embed whose card is `wrapper`, or takes it off with `undefined`.
 *
 * The line is read again at the moment of the write rather than closed over: the handle was held down
 * while the document could have changed under it, from this editor or from a collaborator.
 */
export function setEmbedWidth(view: EditorView, wrapper: HTMLElement, width: number | undefined): void {
    if (view.state.readOnly) {
        return;
    }
    let line;
    try {
        line = blockEmbedLine(view.state.doc, view.posAtDOM(wrapper));
    } catch {
        return;
    }
    const ref = line ? decodeEmbed(line.text) : null;
    if (!line || !ref) {
        return;
    }
    const insert = encodeEmbed({ ...ref, width });
    if (insert === line.text) {
        return;
    }
    view.dispatch({ changes: { from: line.from, to: line.to, insert }, userEvent: "input.resize" });
}

/** The `Image` node that starts at `pos`, and the option list already written after it. */
function imageAt(state: EditorState, pos: number): { to: number; tailTo: number } | null {
    let found: { to: number; tailTo: number } | null = null;
    syntaxTree(state).iterate({
        from: pos,
        to: Math.min(state.doc.length, pos + 1),
        enter(node) {
            if (node.name === "Image" && node.from === pos) {
                const after = state.doc.sliceString(node.to, Math.min(state.doc.length, node.to + 300));
                const tail = widthTail(after, 0);
                found = { to: node.to, tailTo: node.to + (tail?.to ?? 0) };
            }
        }
    });
    return found;
}

/**
 * The same for a picture, written as the `{width=…}` after it.
 *
 * Only the tail is rewritten, never the picture: the source between the brackets is somebody's alt
 * text and somebody's URL, and a resize that re-encoded them would be a resize that quietly
 * normalised an escape or dropped a title.
 */
export function setImageWidth(view: EditorView, element: HTMLElement, width: number | undefined): void {
    if (view.state.readOnly) {
        return;
    }
    let image;
    try {
        image = imageAt(view.state, view.posAtDOM(element));
    } catch {
        return;
    }
    if (!image) {
        return;
    }
    const insert = encodeWidth(width);
    if (insert === view.state.doc.sliceString(image.to, image.tailTo)) {
        return;
    }
    view.dispatch({ changes: { from: image.to, to: image.tailTo, insert }, userEvent: "input.resize" });
}

/**
 * Keeps every mounted card at the width its source says.
 *
 * A `ViewPlugin` that writes on the DOM rather than a property of the widget, for the reason
 * `embed-select.ts` gives about the ring it draws: an `EmbedWidget` that is not `eq` to its
 * replacement is torn down and built again, and that unmounts the container inside it. Resizing a
 * table by dragging its edge would have destroyed the table and made a new one, CRDT subscription and
 * all, on every frame of the drag.
 */
const embedWidths = ViewPlugin.fromClass(
    class {
        constructor(private readonly view: EditorView) {
            this.apply();
        }

        update(update: ViewUpdate): void {
            if (update.docChanged || update.viewportChanged) {
                this.apply();
            }
        }

        docViewUpdate(): void {
            this.apply();
        }

        apply(): void {
            for (const wrapper of this.view.dom.querySelectorAll<HTMLElement>(".cm-note-embed-block")) {
                let line;
                try {
                    line = blockEmbedLine(this.view.state.doc, this.view.posAtDOM(wrapper));
                } catch {
                    // On its way out of the view; it will not be asked again.
                    continue;
                }
                const ref = line ? decodeEmbed(line.text) : null;
                showWidth(wrapper.querySelector<HTMLElement>(".cm-note-embed"), ref?.width);
            }
        }
    }
);

export function embedResize(): Extension {
    return [embedWidths];
}

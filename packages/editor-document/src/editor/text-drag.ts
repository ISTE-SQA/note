import type { Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView, type PluginValue, type ViewUpdate } from "@codemirror/view";
import { isContainerDrag } from "./containers.js";
import { randomUUID } from "@note/ui/lib/ids";

/**
 * **Dragging text from one editor to another moves it**, and lands it where the pointer is.
 *
 * CodeMirror already does both, for a drag that begins and ends in the same view: `dragstart` puts
 * the dragged range in `inputState.draggedContent`, and `drop` deletes it in the same transaction
 * that inserts the text. The field is **private to the view that started the drag** — deliberately,
 * because a view has no way of knowing that some other view on the page is a sibling of it rather
 * than an unrelated widget — so between two views the delete simply does not happen and the gesture
 * is a copy.
 *
 * Until ADR 0072 a page was one view and that was invisible. Now a table cell is a view, a document
 * embedded in a cell is another, and a page with a table on it holds a dozen of them: dragging a word
 * from one cell to the next left it in both, and so did dragging it out of the table onto the page.
 * Reported on 2026-08-26 — "moving it inside a table copies it there instead of moving, same for
 * moving out of table" — and it is the same sentence as ADR 0077's, one gesture along: these are
 * separate documents, and the thing being dragged does not belong to either of them until it lands.
 *
 * ## How the two ends find each other
 *
 * The drag carries an **id** in `dataTransfer`, and the editor that takes the drop announces that id
 * on `document`; the editor holding that id deletes its range. It is the mechanism ADR 0077 chose for
 * the selected card, for the same three reasons: a DOM event crosses shadow roots and plugin bundles,
 * it needs no registry to keep in step, and an editor that is torn down mid-drag simply stops
 * listening — so the worst outcome of a lost end is a copy, which is what this used to do anyway.
 *
 * `dataTransfer` cannot be read during `dragover`, only its `types` can, which is exactly why the id
 * is a **type** rather than a field of the payload: "is this Note's own text" has to be answerable
 * while the pointer is still moving.
 *
 * ## And why the host can call in
 *
 * A view is not the box it is drawn in. A cell in a tall row is thirty pixels of editor at the top of
 * two hundred and fifty pixels of `<td>`, a page's content is centred inside a much wider scroller,
 * and a drop aimed at either of those margins reaches no editor at all. {@link offerTextDrag} and
 * {@link takeTextDrag} are what a host that owns such a box calls, so that the whole of it belongs to
 * the text in it — the same claim ADR 0076 makes about the cell, made for one more gesture.
 */

/** Names Note's own text in `dataTransfer`, and says which drag it is. Readable during `dragover`. */
const TEXT_DRAG_TYPE = "application/x-note-text-drag";

/** Fired on `document` by the editor that inserted the text; the one that lost it deletes its range. */
const TAKEN_EVENT = "note-text-taken";

/** Whether a drag carries text at all — a Note editor's, another application's, or a task item's. */
export function isTextDrag(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes("text/plain") === true;
}

/** Whether it is *ours*, which is the part that can be moved rather than copied. */
function isNoteTextDrag(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes(TEXT_DRAG_TYPE) === true;
}

/**
 * Whether this drop moves the text or copies it.
 *
 * CodeMirror's rule, restated because its default is not reachable from outside the facet: a modifier
 * held at the drop means copy. Both modifiers count, rather than the platform's one — Alt is the
 * gesture on macOS and Control everywhere else, and neither of them means anything else over an
 * editor mid-drag, so accepting both costs nothing and spares this file a platform test.
 */
function movesRatherThanCopies(event: DragEvent): boolean {
    return !event.ctrlKey && !event.altKey;
}

class TextDragPlugin implements PluginValue {
    /** The range this view has in the air, and the id that names it to whoever takes the drop. */
    private carried: { id: string; from: number; to: number } | null = null;

    constructor(private readonly view: EditorView) {
        document.addEventListener(TAKEN_EVENT, this.onTaken);
    }

    /** The range has to follow the document under it: a colleague may be typing above it as it flies. */
    update(update: ViewUpdate): void {
        const carried = this.carried;
        if (carried && update.docChanged) {
            this.carried = {
                id: carried.id,
                from: update.changes.mapPos(carried.from, 1),
                to: update.changes.mapPos(carried.to, -1)
            };
        }
    }

    destroy(): void {
        document.removeEventListener(TAKEN_EVENT, this.onTaken);
    }

    private readonly onTaken = (event: Event): void => {
        const carried = this.carried;
        if (!carried || !(event instanceof CustomEvent) || event.detail !== carried.id) {
            return;
        }
        this.carried = null;
        if (carried.to > carried.from) {
            this.view.dispatch({ changes: { from: carried.from, to: carried.to }, userEvent: "move.drop" });
        }
    };

    /**
     * A drag leaving this view.
     *
     * Only a selection being dragged: a grip fills `dataTransfer` with a container before this runs
     * (`block-drag.ts`, `containers.ts`), and a task item's grip is a widget whose `ignoreEvent` is
     * true, which means an editor handler registered the ordinary way never sees it at all.
     *
     * A read-only document registers nothing and marks nothing. Its text can still be dragged out —
     * CodeMirror fills `text/plain` either way — and what lands elsewhere is then a copy, which is
     * the only thing a document nobody may edit can give.
     */
    dragstart(event: DragEvent, view: EditorView): boolean {
        this.carried = null;
        const range = view.state.selection.main;
        if (range.empty || !event.dataTransfer || view.state.readOnly || isContainerDrag(event)) {
            return false;
        }
        const id = randomUUID();
        event.dataTransfer.setData(TEXT_DRAG_TYPE, id);
        this.carried = { id, from: range.from, to: range.to };
        return false;
    }

    dragend(): boolean {
        this.carried = null;
        return false;
    }

    /**
     * Saying what the drop would do, before the mouse comes up.
     *
     * The browser accepts a drop on `contenteditable` with nothing prevented, so this is not what
     * makes the drop possible — it is what makes the pointer tell the truth about it, and what stops
     * the shell's pane taking a drag the editor is already going to answer for
     * (`EditorPane.onDragOverBubble` stands back from anything already claimed).
     */
    dragover(event: DragEvent, view: EditorView): boolean {
        if (!isNoteTextDrag(event) || view.state.readOnly) {
            return false;
        }
        offer(event);
        return false;
    }

    drop(event: DragEvent, view: EditorView): boolean {
        return isNoteTextDrag(event) && this.take(event, view);
    }

    /**
     * Inserts the dragged text where the pointer is, and takes it out of wherever it came from.
     *
     * `posAtCoords(…, false)` rather than the precise form, because half the point of this file is
     * the drop that landed *outside* the content: imprecise never answers null, and its answer for a
     * point below the last line is the end of the document, which is where a person pointing at the
     * empty space under a cell's text means.
     *
     * The same-view move is one transaction — delete and insert together, as CodeMirror's own drop
     * does — so it is one step of undo rather than two, and no intermediate state exists in which the
     * text is nowhere.
     */
    take(event: DragEvent, view: EditorView): boolean {
        const text = event.dataTransfer?.getData("text/plain");
        if (!text || view.state.readOnly) {
            return false;
        }
        event.preventDefault();

        const id = isNoteTextDrag(event) ? event.dataTransfer?.getData(TEXT_DRAG_TYPE) : undefined;
        const moves = movesRatherThanCopies(event);
        // The three cases, and they are genuinely different: the drag came out of this view (delete
        // and insert in one transaction, as CodeMirror does), out of another Note editor (insert, and
        // tell that one to delete), or out of nothing this product owns (insert, and that is all).
        const own = id && this.carried?.id === id ? this.carried : null;
        const at = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
        const changes = view.state.changes(
            own && moves
                ? [
                      { from: own.from, to: own.to },
                      { from: at, insert: text }
                  ]
                : { from: at, insert: text }
        );
        this.carried = null;

        view.focus();
        view.dispatch({
            changes,
            selection: { anchor: changes.mapPos(at, -1), head: changes.mapPos(at, 1) },
            scrollIntoView: true,
            userEvent: own && moves ? "move.drop" : "input.drop"
        });

        if (id && !own && moves) {
            document.dispatchEvent(new CustomEvent(TAKEN_EVENT, { detail: id }));
        }
        return true;
    }
}

/** Marks the event as taken and says which way, so the pointer draws the right badge. */
function offer(event: DragEvent): void {
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = movesRatherThanCopies(event) ? "move" : "copy";
    }
}

/**
 * The drop cursor, for a pointer that is inside the host's box but outside the editor's.
 *
 * CodeMirror's `dropCursor` keeps its position in a state field this package cannot reach — nothing
 * but the extension itself is exported — and it moves that field from a `dragover` **observer** on
 * the content. So the way to tell it where the pointer is, is to tell it in the language it already
 * listens to: a `dragover` of our own, dispatched on the content with the real coordinates.
 *
 * `bubbles: false` keeps it from climbing back out to the host that sent it, and is also what makes
 * CodeMirror take it at all: an event that does not bubble belongs to the editor by definition
 * (`eventBelongsToEditor`), where one that arrives from a widget's DOM would be discarded. No
 * `dataTransfer` travels with it, because nothing that reads this needs one — the drop cursor asks
 * only where the pointer is, and the handlers that would want a payload check for theirs and find
 * none.
 */
function showDropCursor(view: EditorView, event: DragEvent): void {
    view.contentDOM.dispatchEvent(
        new DragEvent("dragover", { bubbles: false, cancelable: true, clientX: event.clientX, clientY: event.clientY })
    );
}

const textDragPlugin = ViewPlugin.define((view) => new TextDragPlugin(view), {
    eventHandlers: {
        dragstart(event, view) {
            return this.dragstart(event, view);
        },
        dragover(event, view) {
            return this.dragover(event, view);
        },
        drop(event, view) {
            return this.drop(event, view);
        },
        dragend() {
            return this.dragend();
        }
    }
});

/**
 * The editor's own margin, which is the same claim as the host's and is this package's to make.
 *
 * A page's content is centred in a much wider scroller and a cell's is inset by its padding; a drop
 * on either lands on `.cm-scroller` and reaches no handler above. This is `marginDrop` in
 * `containers.ts`, for text instead of a container — separate because the two answer to different
 * payloads and a shared one would have to take a predicate for each.
 *
 * **`defaultPrevented` first**, and it is not defensive. An embedded container is *not* inside its
 * host editor's `contentDOM` as far as `contains` is concerned — measured on 2026-08-26 — so a drop
 * anywhere in a table on this page arrives here looking exactly like a drop in the margin beside it.
 * Without this test a word dropped into a cell was inserted twice: once by the cell, which had
 * already claimed it, and once more by the page around it, at whatever position the pointer mapped to
 * out there. The page then deleted the range the drag came from and put it back somewhere else, which
 * is the same word in three places and reads as a copy that also scrambled the page.
 */
const marginText = ViewPlugin.define((view) => {
    const outside = (event: DragEvent): boolean => {
        const target = event.target;
        return !(target instanceof Node) || !view.contentDOM.contains(target);
    };
    const onDragOver = (event: DragEvent): void => {
        if (!event.defaultPrevented && outside(event) && isTextDrag(event)) {
            offerTextDrag(view, event);
        }
    };
    const onDrop = (event: DragEvent): void => {
        if (!event.defaultPrevented && outside(event) && isTextDrag(event)) {
            takeTextDrag(view, event);
        }
    };

    const dom = view.scrollDOM;
    dom.addEventListener("dragover", onDragOver);
    dom.addEventListener("drop", onDrop);
    return {
        destroy() {
            dom.removeEventListener("dragover", onDragOver);
            dom.removeEventListener("drop", onDrop);
        }
    };
});

export function textDrag(): Extension {
    return [textDragPlugin, marginText];
}

/**
 * Offers this editor as the target of a text drag whose pointer is outside it — a `dragover` handler
 * on the box the editor is drawn in. Answers whether it was taken.
 */
export function offerTextDrag(view: EditorView, event: DragEvent): boolean {
    if (view.state.readOnly || !isTextDrag(event)) {
        return false;
    }
    offer(event);
    showDropCursor(view, event);
    return true;
}

/** The drag has gone somewhere else: the box that offered itself puts its drop cursor away. */
export function endTextDrag(view: EditorView): void {
    view.contentDOM.dispatchEvent(new DragEvent("dragleave", { bubbles: false }));
}

/** Puts a text drag into this editor at the pointer, wherever in the host's box it was dropped. */
export function takeTextDrag(view: EditorView, event: DragEvent): boolean {
    return view.plugin(textDragPlugin)?.take(event, view) ?? false;
}

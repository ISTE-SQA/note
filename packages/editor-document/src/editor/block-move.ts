import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { CONTAINER_DRAG_TYPE, decodeContainerDrag, type ContainerDrag } from "@note/protocol";

/**
 * A block **moved** from one editor to another on the same page, rather than embedded a second time
 * (ADR 0012): the receiving editor announces that it has taken the block, and the editor it came from
 * deletes it.
 *
 * A module of its own because it is a small protocol between two editors that share nothing but the
 * DOM — an event on `document`, a drag id and a test of which page each editor is drawn on — and none
 * of it is about where the container lands.
 */

/**
 * A block that has been taken by another editor, so the editor it came from can let it go (ADR 0012).
 *
 * The event travels on `document`, for the reason ADR 0012 gives about `note-text-taken`: the two
 * editors may be in different plugin bundles with different copies of this module, so a shared
 * registry would be two objects and a direct call impossible. A DOM event needs neither.
 *
 * `into` is the receiving editor's own element, and it is what makes the move **stay inside one page**.
 */
const BLOCK_TAKEN = "note-block-taken";

interface BlockTaken {
    documentId: string;
    from: number;
    to: number;
    /** The drag this was, so the editor holding the block can be sure the drag was its own. */
    dragId: string | undefined;
    into: Node;
}

/**
 * The **outermost shadow root** a node is drawn in, which is the surface a tab put on screen.
 *
 * Every container the shell mounts gets a root of its own (`ContainerHost`), and an embedded one is a
 * root inside that root. So climbing out of them all and keeping the last stops at the page — for the
 * page's own text, for a table embedded in it, for a cell of that table, and for a document embedded
 * in one of those cells. A table opened as a tab of its own has no page above it, and the last root is
 * the table's, which is right for the same reason: it is the whole of what is on screen there.
 *
 * Null for an editor the shell mounts without a container around it, where the fallback below decides.
 */
function surfaceOf(node: Node): ShadowRoot | null {
    let current: Node | null = node;
    let outermost: ShadowRoot | null = null;
    while (current) {
        if (current instanceof ShadowRoot) {
            outermost = current;
            current = current.host;
            continue;
        }
        current = current.parentNode;
    }
    return outermost;
}

/**
 * Whether these two editors are on the same page, which is the whole of what makes a block **move**
 * rather than be embedded a second time (ADR 0012).
 *
 * The surface is the question, and it took two goes to ask it. `Node.contains` stops at a shadow
 * boundary, so the plain test answers no for a table cell that is visibly in the middle of the page;
 * climbing out by each root's host fixed that, and left one case behind — **two cells of one table**,
 * which are siblings in a single root and contain each other in neither direction. Measured on
 * 2026-08-28: a card dragged from one cell to another arrived in the second and stayed in the first.
 *
 * Comparing the surface answers all three at once, and keeps the refusal that matters: two documents
 * in two panes are two surfaces, so a block dropped there embeds and the original stays where it is.
 *
 * The containment test remains underneath for the editors that are in no shadow root at all — a
 * composer the shell mounts directly — where "the same surface" would otherwise be "the document",
 * which is everything.
 */
export function sharesAPage(a: Node, b: Node): boolean {
    const surface = surfaceOf(a);
    if (surface && surface === surfaceOf(b)) {
        return true;
    }
    const reaches = (ancestor: Node, node: Node): boolean => {
        let current: Node | null = node;
        while (current) {
            if (ancestor.contains(current)) {
                return true;
            }
            const root = current.getRootNode();
            current = root instanceof ShadowRoot ? root.host : null;
        }
        return false;
    };
    return reaches(a, b) || reaches(b, a);
}

/**
 * What a drop is carrying, read **while the drop is being handled** and not a moment later.
 *
 * `dataTransfer`'s store is readable only during the `drop` event's own dispatch; once the handler has
 * returned — and an `await` is enough — `getData` answers the empty string, with no error to say why.
 * A target that embeds the container first and announces afterwards (which is what
 * {@link announceBlockTaken} is for, and what a drop must do — see `containerDrop`) therefore has to
 * take the payload out of the event before it starts waiting, and hold on to it.
 */
export function draggedContainer(event: DragEvent): ContainerDrag | undefined {
    const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
    return data ? decodeContainerDrag(data) : undefined;
}

/**
 * Says that this editor has taken a block, so the one holding it can delete it.
 *
 * Called by every target that accepts a container drag of a block — the editor's own drop, and the
 * table cell's, which draws a box bigger than the editor in it and answers for the space around it.
 */
export function announceBlockTaken(drag: ContainerDrag, into: Node): void {
    if (drag.origin !== "block" || !drag.block) {
        return;
    }
    document.dispatchEvent(
        new CustomEvent<BlockTaken>(BLOCK_TAKEN, {
            detail: {
                documentId: drag.block.documentId,
                from: drag.block.from,
                to: drag.block.to,
                dragId: drag.block.dragId,
                into
            }
        })
    );
}

/**
 * The other half: this editor gives the block up, if it was this editor's and it went somewhere on
 * this page.
 *
 * **Whole lines.** The range names the block's source — an embed's line, a heading and its section —
 * and leaving the newline behind would leave a blank line where the card was, which is not what
 * "moved" looks like.
 */
export function blockMoveSource(documentId: string): Extension {
    return ViewPlugin.define((view) => {
        /**
         * The block this editor is holding in the air, if any.
         *
         * **The id is not enough to say which editor.** Every cell of a table is given the *table's*
         * container id (`TableView`'s `here`), so a `documentId` match names all of them at once — and
         * on 2026-08-27 that emptied a cell nobody had touched: dragging an embed out of one cell
         * deleted the same line range from every other cell in the table, so a cell reading
         * "test test test" lost its text to a drag that happened two columns away. The editor that
         * started the drag is the only one that may give anything up, and this is how it knows it did.
         *
         * Listened for on `view.dom` rather than on the content, so it runs after the handler that
         * fills `dataTransfer` — an editor's own `dragstart` is on `contentDOM`, and the payload does
         * not exist until it has run.
         */
        let inFlight: { from: number; to: number; dragId: string | undefined } | null = null;

        const onDragStart = (event: DragEvent): void => {
            const drag = draggedContainer(event);
            inFlight =
                drag?.origin === "block" && drag.block && drag.block.documentId === documentId
                    ? { from: drag.block.from, to: drag.block.to, dragId: drag.block.dragId }
                    : null;
        };
        /**
         * **`dragend` is not when the answer arrives.**
         *
         * A target embeds the container first and announces afterwards, because announcing first
         * deleted the block before the platform had said whether it could be embedded anywhere (see
         * `containerDrop`). The gesture is long over by then: the order, measured on 2026-08-28, is
         * `drop`, `dragend`, and only then the announcement — so disarming here is disarming a
         * heartbeat before the one event this exists to hear, and every move quietly became a copy.
         * Reported the same day, as "dragging an embed into a table copies again".
         *
         * So the arming outlives the drag, and what makes that safe is the `dragId`: a stale record
         * names a gesture that is over and can never be matched by another one. Only a drag with no id
         * — a payload from a bundle built before the id existed — still has to be given up here, since
         * for those the range is all there is and a table's cells all report the same document.
         */
        const onDragEnd = (): void => {
            if (!inFlight?.dragId) {
                inFlight = null;
            }
        };

        const onTaken = (event: Event): void => {
            const detail = (event as CustomEvent<BlockTaken>).detail;
            if (!inFlight || !detail || detail.documentId !== documentId || !(detail.into instanceof Node)) {
                return;
            }
            if (inFlight.dragId ? detail.dragId !== inFlight.dragId : detail.dragId !== undefined) {
                return;
            }
            if (detail.from !== inFlight.from || detail.to !== inFlight.to) {
                return;
            }
            if (!sharesAPage(view.dom, detail.into)) {
                return;
            }
            inFlight = null;
            const doc = view.state.doc;
            const from = doc.lineAt(Math.min(Math.max(detail.from, 0), doc.length)).from;
            const to = Math.min(doc.length, doc.lineAt(Math.min(Math.max(detail.to, 0), doc.length)).to + 1);
            if (to > from) {
                view.dispatch({ changes: { from, to, insert: "" } });
            }
        };

        view.dom.addEventListener("dragstart", onDragStart);
        view.dom.addEventListener("dragend", onDragEnd);
        document.addEventListener(BLOCK_TAKEN, onTaken);
        return {
            destroy: () => {
                view.dom.removeEventListener("dragstart", onDragStart);
                view.dom.removeEventListener("dragend", onDragEnd);
                document.removeEventListener(BLOCK_TAKEN, onTaken);
            }
        };
    });
}

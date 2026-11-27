import { platform } from "./context.js";
import { encodeEmbed } from "@note/editor-model";
import { CONTAINER_DRAG_TYPE, decodeContainerDrag } from "@note/protocol";
import { dropPointAt } from "@note/editor-document";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { useDropHighlight } from "@note/ui/lib/drop-highlight";
import type { Ref } from "vue";

/**
 * Dropping a container into something you are **saying**: the agent's composer, and by the same rule
 * a mail being written and a RocketChat message (Note.md §7.6, §7.7, ADR 0012).
 *
 * It is always a **reference**, and never an embed or a move. Not a limitation of the editor — the
 * same editor embeds happily inside a document — but a fact about what a message is:
 *
 * - **An embed would change after it was sent.** A message is a record of what was said at a moment.
 *   Embedding a container in one means the recipient reads whatever that container says *now*, which
 *   is a different sentence from the one that was sent, arriving without anybody having edited it.
 * - **A move would take something out of a tree.** Sending a message is not a filing operation, and
 *   nobody dragging a document into a chat is asking for it to leave the folder it lives in.
 *
 * A reference is neither: a badge naming the container, which resolves to its title when it is
 * rendered and opens it when it is clicked. It says "this thing" and stays saying it.
 *
 * Shift changes nothing here, deliberately. Everywhere else shift asks for the smaller of two
 * outcomes; here the smaller one is the only one, so the modifier has nothing to choose between.
 */
export function chatDrop(): Extension {
    return EditorView.domEventHandlers({
        dragover(event) {
            if (!event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE)) {
                return false;
            }
            // Nothing to say about a drag with no container behind it — a start page, or the agent
            // before its first message.
            const dragged = platform().ui.drag.active.value;
            if (dragged && !dragged.containerId) {
                return false;
            }
            event.preventDefault();
            // `link` in both senses: the pointer's badge, and what this will actually leave behind.
            event.dataTransfer.dropEffect = "link";
            return true;
        },
        drop(event, view) {
            const containerId = payloadOf(event)?.containerId;
            if (!containerId) {
                return false;
            }
            event.preventDefault();
            // And stopped, for the reason {@link useChatDropTarget} stops its own: the whole page is
            // a drop target for this, the composer is inside the page, and a drop on the composer is
            // therefore two drops. Returning `true` tells CodeMirror the event is dealt with and says
            // nothing to the DOM, so the reference was inserted twice — visible only as a second
            // badge, and quietly fatal to the click that comes next, which lands on it and opens the
            // container instead of putting the caret after it.
            event.stopPropagation();
            platform().ui.drag.end();

            // `dropPointAt`, which is what the caret over the box was drawn from: the precise
            // `posAtCoords` answers `null` for a point on a line with no text under it — which is
            // every point in an empty composer, and an empty composer is what somebody dragging a
            // container in to ask about it is looking at.
            const at = dropPointAt(view, event);
            // A space after it, because a reference is a word in a sentence and the next thing typed
            // is the rest of that sentence.
            const text = `${encodeEmbed({ containerId, mode: "link" })} `;
            view.dispatch({
                changes: { from: at, insert: text },
                selection: { anchor: at + text.length },
                scrollIntoView: true
            });
            view.focus();
            return true;
        }
    });
}

/**
 * The **whole page** of a chat as one drop target, for the surfaces the composer's own handler cannot
 * reach.
 *
 * Dropping a container on a conversation means "let us talk about this", and the only place a question
 * can go is the composer — so where on the page the pointer happens to be says nothing about intent.
 * `ChatView` already worked on that basis, and it covers only the part of the page it draws: a saved
 * conversation's toolbar strip (drawn by `ChatContainerView` *above* it) and the whole of a draft
 * (`DraftChat`, which has no `ChatView` at all) were dead. The draft is the worst of the three,
 * because a new chat is exactly when somebody has something in hand to ask about, and the only live
 * target on that screen was the box itself.
 *
 * Every element that uses this stops the event, so nesting two of them — the container view around the
 * chat view — resolves to whichever is innermost rather than inserting the reference twice.
 *
 * `insert` is a getter rather than the composer, because the composer a draft renders is replaced the
 * moment the first message creates the conversation.
 */
export function useChatDropTarget(
    page: Readonly<Ref<HTMLElement | null | undefined>>,
    insert: (containerId: string) => void,
    disabled?: () => boolean
): {
    dropping: Ref<boolean>;
    onDragOver: (event: DragEvent) => void;
    onDrop: (event: DragEvent) => void;
} {
    // The outline every surface that takes a drop draws (`@note/ui/lib/drop-highlight`), which also
    // ends it when the drag leaves the page or the composer's own handler takes the drop and stops it.
    const highlight = useDropHighlight(page);

    return {
        dropping: highlight.dropping,
        onDragOver(event: DragEvent): void {
            // A drag carrying no container — a start page, or the agent before its first message —
            // has nothing to reference, and claiming it would only deaden the pane's own handling.
            const accepts = !disabled?.() && carriesContainer(event) && !!platform().ui.drag.active.value?.containerId;
            highlight.over(event, accepts);
            if (!accepts) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) {
                // `link` in both senses: the badge under the pointer, and what this leaves behind.
                event.dataTransfer.dropEffect = "link";
            }
        },
        onDrop(event: DragEvent): void {
            if (disabled?.()) {
                return;
            }
            const containerId = payloadOf(event)?.containerId;
            if (!containerId) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            platform().ui.drag.end();
            insert(containerId);
        }
    };
}

/**
 * The container on a drop.
 *
 * `dataTransfer` first, because it is the only source a drag from **another window** has — and the
 * shell's own record of the drag second, because `getData` is not guaranteed to answer even on
 * `drop`: a synthetic drag (a test, an accessibility tool) sets the type without the payload, and
 * without the fallback the drop silently does nothing.
 *
 * The *hover* half of this file has no such choice: `getData` never answers during `dragover`, which
 * is exactly why the shell keeps what it started (`ctx.ui.drag.active`).
 */
function payloadOf(event: DragEvent): { containerId: string | null } | undefined {
    const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
    if (data) {
        return decodeContainerDrag(data) ?? undefined;
    }
    return carriesContainer(event) ? platform().ui.drag.active.value : undefined;
}

/** Whether this drag is carrying a container at all — answerable during `dragover`. */
function carriesContainer(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE) === true;
}

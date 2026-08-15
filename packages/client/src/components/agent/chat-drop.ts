import { activeDrag, dragPayload, endDrag, isContainerDrag } from "@/state/drag";
import { encodeEmbed } from "@note/editor-model";
import { CONTAINER_DRAG_TYPE } from "@note/protocol";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { ref, type Ref } from "vue";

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
            if (activeDrag.value && !activeDrag.value.containerId) {
                return false;
            }
            event.preventDefault();
            // `link` in both senses: the pointer's badge, and what this will actually leave behind.
            event.dataTransfer.dropEffect = "link";
            return true;
        },
        drop(event, view) {
            const containerId = dragPayload(event)?.containerId;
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
            endDrag();

            const at = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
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
    insert: (containerId: string) => void,
    disabled?: () => boolean
): {
    dropping: Ref<boolean>;
    onDragOver: (event: DragEvent) => void;
    onDragLeave: () => void;
    onDrop: (event: DragEvent) => void;
} {
    const dropping = ref(false);

    return {
        dropping,
        onDragOver(event: DragEvent): void {
            // A drag carrying no container — a start page, or the agent before its first message —
            // has nothing to reference, and claiming it would only deaden the pane's own handling.
            if (disabled?.() || !isContainerDrag(event) || !activeDrag.value?.containerId) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) {
                // `link` in both senses: the badge under the pointer, and what this leaves behind.
                event.dataTransfer.dropEffect = "link";
            }
            dropping.value = true;
        },
        onDragLeave(): void {
            dropping.value = false;
        },
        onDrop(event: DragEvent): void {
            dropping.value = false;
            if (disabled?.()) {
                return;
            }
            const containerId = dragPayload(event)?.containerId;
            if (!containerId) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            endDrag();
            insert(containerId);
        }
    };
}

import { activeDrag, dragPayload, endDrag } from "@/state/drag";
import { encodeEmbed } from "@note/editor-model";
import { CONTAINER_DRAG_TYPE } from "@note/protocol";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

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

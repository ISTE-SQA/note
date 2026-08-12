export { tableImport } from "./table-import.js";

import type { SlashCommand } from "@note/editor-document";
import { encodeEmbed } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";
import { CONTAINER_DRAG_TYPE } from "@note/protocol";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/**
 * The two ways an embed gets into a document (§7.1): the slash command and dragging a container out
 * of the sidebar.
 *
 * Both produce the same thing — `!embed[<id>]` in the markdown source — which is the whole benefit of
 * ADR 0001's decision to keep embeds in the text: there is no separate structure to keep in step, and
 * an embed that arrives by drag is indistinguishable from one that arrives by paste.
 */

export function embedCommands(ctx: ContainerContext): SlashCommand[] {
    return [
        {
            id: "table",
            label: "Table",
            keywords: ["grid", "rows", "columns"],
            /**
             * Creating a table means creating a *container*, which is why this command cannot live in
             * the editor's own list with the headings and the divider: those insert text, and this
             * one needs the platform.
             *
             * The container is a child of the document it is inserted into, so it is carried along by
             * the tree — a table has no life of its own away from the page it was made on, and
             * leaving it at the root would fill the sidebar with orphans named "Table".
             */
            async apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
                const container = await ctx.containers.create({
                    type: "table",
                    parentId: ctx.containerId,
                    title: "Table"
                });
                const text = `${encodeEmbed({ containerId: container.id, mode: "embed", editable: false })}\n`;
                view.dispatch({
                    changes: { from, insert: text },
                    selection: { anchor: from + text.length },
                    scrollIntoView: true
                });
                view.focus();
            }
        },
        {
            id: "embed",
            label: "Embed a container",
            keywords: ["link", "reference", "insert"],
            async apply(view, from, to) {
                // Cleared first: the picker is a modal, and leaving `/embed` on screen behind it
                // looks like the command failed.
                view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
                const containerId = await ctx.ui.pickContainer({ title: "Embed a container" });
                if (!containerId) {
                    return;
                }
                const text = encodeEmbed({ containerId, mode: "embed", editable: false });
                view.dispatch({
                    changes: { from, insert: text },
                    selection: { anchor: from + text.length },
                    scrollIntoView: true
                });
                view.focus();
            }
        }
    ];
}

/**
 * Dropping a sidebar row into the text.
 *
 * The insertion point is the drop point, not the cursor: dragging something to a particular line and
 * having it land where the caret happened to be is the kind of small wrongness that makes an editor
 * feel untrustworthy.
 */
export function containerDrop(): Extension {
    return EditorView.domEventHandlers({
        dragover(event) {
            if (event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE)) {
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
                return true;
            }
            return false;
        },
        drop(event, view) {
            const containerId = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
            if (!containerId) {
                return false;
            }
            event.preventDefault();

            const at = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
            const line = view.state.doc.lineAt(at);
            // An embed is a block: it goes on a line of its own rather than into the middle of a
            // sentence, which is also what makes the live-preview widget render full width.
            const prefix = line.text.slice(0, at - line.from).trim() === "" ? "" : "\n";
            const suffix = line.text.slice(at - line.from).trim() === "" ? "\n" : "\n";
            const text = `${prefix}${encodeEmbed({ containerId, mode: "embed", editable: false })}${suffix}`;

            view.dispatch({
                changes: { from: at, insert: text },
                selection: { anchor: at + text.length },
                scrollIntoView: true
            });
            return true;
        }
    });
}

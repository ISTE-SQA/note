export { tableImport } from "./table-import.js";

import type { SlashCommand, SlashResult } from "@note/editor-document";
import { encodeEmbed, type EmbedMode } from "@note/editor-model";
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
                const text = `${encodeEmbed({ containerId: container.id, mode: "embed" })}\n`;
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
            detail: "type to search",
            keywords: ["insert", "container", "table", "document"],
            /**
             * Bare `/embed` still opens the picker — sometimes you know the container by where it is
             * rather than by its name, and the picker is a tree. Typing after it searches instead,
             * inline in the same menu, which is the common case (see {@link SlashCommand.search}).
             */
            async apply(view, from, to) {
                // Cleared first: the picker is a modal, and leaving `/embed` on screen behind it
                // looks like the command failed.
                view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
                const containerId = await ctx.ui.pickContainer({ title: "Embed a container" });
                if (containerId) {
                    await insertRef(ctx, view, from, from, containerId, "embed");
                }
            },
            search: (query) => findContainers(ctx, query, "embed")
        },
        {
            id: "reference",
            label: "Reference a container",
            detail: "type to search",
            keywords: ["link", "mention", "badge", "@"],
            async apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
                const containerId = await ctx.ui.pickContainer({ title: "Reference a container" });
                if (containerId) {
                    await insertRef(ctx, view, from, from, containerId, "link");
                }
            },
            search: (query) => findContainers(ctx, query, "link")
        }
    ];
}

/**
 * The results behind `/embed …` and `/reference …`.
 *
 * The two differ only in what picking one writes: an embed renders the container where it stands, a
 * reference is a badge naming it (§7.1). Both are `!embed[…]` in the source — one syntax, one
 * backlink table, one thing for the server to mirror.
 */
async function findContainers(ctx: ContainerContext, query: string, mode: EmbedMode): Promise<SlashResult[]> {
    const hits = await ctx.containers.search(query, { limit: 8 });
    return hits
        .filter((hit) => hit.id !== ctx.containerId)
        .map((hit) => ({
            id: hit.id,
            label: hit.title || "Untitled",
            detail: hit.type,
            apply: (view: EditorView, from: number, to: number) => insertRef(ctx, view, from, to, hit.id, mode)
        }));
}

/**
 * The mode an embed of `containerId` may actually be written in.
 *
 * `embed` is a request, not a guarantee. An embed mounts what it points at, so a ring of them —
 * a document embedding a table whose cell embeds that document — has no bottom and mounts containers
 * until the tab dies. The platform holds the embed graph and answers whether this one closes a ring;
 * when it does, the insertion becomes a **link**, which renders as a badge naming the container and
 * mounts nothing, so it may point anywhere at all.
 *
 * Downgrading rather than refusing is deliberate. The gesture was "put this container here", and a
 * badge that opens it is a smaller version of that; a refusal is nothing, plus a message explaining
 * that nothing happened.
 */
async function resolveMode(ctx: ContainerContext, containerId: string, mode: EmbedMode): Promise<EmbedMode> {
    if (mode === "link" || (await ctx.containers.canEmbed(ctx.containerId, containerId))) {
        return mode;
    }
    ctx.ui.toast("Added as a reference instead", {
        kind: "info",
        description: "Embedding this container here would put the page inside itself."
    });
    return "link";
}

async function insertRef(
    ctx: ContainerContext,
    view: EditorView,
    from: number,
    to: number,
    containerId: string,
    requested: EmbedMode
): Promise<void> {
    const mode = await resolveMode(ctx, containerId, requested);
    // An embed is a block and goes on a line of its own; a reference is a word and stays in the
    // sentence it was typed into.
    const encoded = encodeEmbed({ containerId, mode });
    const text = mode === "embed" ? `${encoded}\n` : `${encoded} `;
    view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
        scrollIntoView: true
    });
    view.focus();
}

/**
 * Dropping a sidebar row into the text.
 *
 * The insertion point is the drop point, not the cursor: dragging something to a particular line and
 * having it land where the caret happened to be is the kind of small wrongness that makes an editor
 * feel untrustworthy.
 *
 * **Hold shift to drop a reference instead of an embed.** The two are the same gesture aimed at the
 * same place and differ only in how much of the container comes with it — the whole thing rendered
 * where it stands, or a badge naming it — so making the second one a second gesture (drop, undo, open
 * the slash menu, find the container again) would be asking for the same drag twice. Shift is the
 * modifier the rest of the product uses for "the smaller version of what you just asked for", and the
 * `dragover` below says which one is on offer before the mouse comes up, because a modifier whose
 * effect you can only discover by letting go is a modifier nobody presses.
 */
export function containerDrop(ctx: ContainerContext): Extension {
    return EditorView.domEventHandlers({
        dragover(event) {
            if (event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE)) {
                event.preventDefault();
                // `link`, so the cursor itself changes the moment shift goes down: the browser draws
                // a different badge for each effect, and both are in the sidebar's `effectAllowed`.
                event.dataTransfer.dropEffect = event.shiftKey ? "link" : "copy";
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

            // Read now, used after the await below: the pointer is gone by the time the platform has
            // answered, and `posAtCoords` on a stale coordinate would land the drop somewhere else.
            const at = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
            const requested: EmbedMode = event.shiftKey ? "link" : "embed";

            void (async () => {
                const mode = await resolveMode(ctx, containerId, requested);
                const line = view.state.doc.lineAt(at);
                // An embed is a block: it goes on a line of its own rather than into the middle of a
                // sentence, which is also what makes the live-preview widget render full width. A
                // reference is a word, and belongs in the sentence it was dropped into — so it takes
                // the drop point exactly as given, with nothing but a space after it.
                const prefix = mode === "embed" && line.text.slice(0, at - line.from).trim() !== "" ? "\n" : "";
                const suffix = mode === "embed" ? "\n" : " ";
                const text = `${prefix}${encodeEmbed({ containerId, mode })}${suffix}`;

                view.dispatch({
                    changes: { from: at, insert: text },
                    selection: { anchor: at + text.length },
                    scrollIntoView: true
                });
            })();
            return true;
        }
    });
}

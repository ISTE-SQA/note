export { tableImport } from "./table-import.js";

import { blockDrag, type SlashCommand, type SlashResult } from "@note/editor-document";
import { encodeEmbed, type EmbedMode } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";
import { CONTAINER_DRAG_TYPE, decodeContainerDrag, encodeContainerDrag, type ContainerDrag } from "@note/protocol";

/** The core type one heading of a document becomes (ADR 0011). */
const SECTION_TYPE = "document.section";
import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";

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
            const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
            const drag = data ? decodeContainerDrag(data) : undefined;
            const containerId = drag?.containerId;
            if (!drag || !containerId) {
                return false;
            }
            // A block dragged out of *this* document and dropped back into it is a move within one
            // page, which `blockDrag` in the editor handles as a text edit. Embedding a document's own
            // section into itself is the one thing this must not turn it into.
            if (drag.origin === "block" && drag.block?.documentId === ctx.containerId) {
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

/**
 * Picking up a block of this document — a heading with its section, a table, an embed (ADR 0012).
 *
 * The editor draws the grips and knows the source ranges; only the host can say *which container* a
 * block is, which is what makes the drag mean anything outside this page. An embed names its
 * container in the source, so that half is free. A heading is a `document.section` row (ADR 0011),
 * which has to be looked up.
 *
 * ## Why the outline is cached rather than fetched at `dragstart`
 *
 * `dragstart` is synchronous and it is the **only** moment `dataTransfer` may be written — the data
 * store goes protected immediately afterwards, so a payload that arrives one await later arrives
 * after every target has already decided the drag is carrying nothing. Resolving the section id
 * during the drag therefore does not work at all; it looked like it did, because the reorder inside
 * the page needs no container and kept working.
 *
 * So the section rows are held here, refreshed when the tree says they changed. The cost is one
 * listing per document per change burst; the benefit is that a grip is draggable the instant it
 * appears rather than one round trip later.
 */
export function blockSource(ctx: ContainerContext): Extension {
    const outline = new Map<string, string>();
    let generation = 0;

    /** Walks this document's section descendants into `path.join(".") → container id`. */
    const refresh = async (): Promise<void> => {
        const mine = ++generation;
        const next = new Map<string, string>();
        const walk = async (parentId: string, path: number[], depth: number): Promise<void> => {
            // Six levels is every heading markdown has. The bound is against a tree that disagrees
            // with the parser, not against a document somebody wrote.
            if (depth > 6) {
                return;
            }
            const page = await ctx.containers.children(parentId, { limit: 500 });
            const sections = page.items.filter((item) => item.type === SECTION_TYPE);
            for (const [index, section] of sections.entries()) {
                const here = [...path, index];
                next.set(here.join("."), section.id);
                await walk(section.id, here, depth + 1);
            }
        };
        try {
            await walk(ctx.containerId, [], 0);
        } catch {
            // A listing that fails leaves the previous outline in place: a stale grip that drags the
            // wrong section is worse than one that only reorders, and this retries on the next change.
            return;
        }
        if (mine === generation) {
            outline.clear();
            for (const [key, id] of next) {
                outline.set(key, id);
            }
        }
    };

    void refresh();
    // The projection creates and deletes these rows as the document is typed, so the outline follows
    // the tree rather than the text — a heading exists here once the row behind it does.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const stop = ctx.containers.onChanged(() => {
        clearTimeout(pending);
        pending = setTimeout(() => void refresh(), 300);
    });

    // Tied to the editor's own lifetime rather than to a shell event: this listener belongs to one
    // mounted view, and a document reopened in another tab sets up its own.
    const cleanup = ViewPlugin.define(() => ({
        destroy() {
            clearTimeout(pending);
            stop();
        }
    }));

    return [
        cleanup,
        blockDrag({
            begin(event, block) {
                const containerId = block.containerId ?? (block.path ? outline.get(block.path.join(".")) : undefined);
                const drag: ContainerDrag = {
                    origin: "block",
                    containerId: containerId ?? null,
                    block: { documentId: ctx.containerId, from: block.from, to: block.to }
                };
                if (event.dataTransfer) {
                    // `all` for the same reason every other source says it: the *target* picks the effect
                    // — move, copy for an embed, link for a reference — and one outside `effectAllowed`
                    // is refused silently, with no event and no error.
                    event.dataTransfer.effectAllowed = "all";
                    event.dataTransfer.setData(CONTAINER_DRAG_TYPE, encodeContainerDrag(drag));
                }
            }
        })
    ];
}

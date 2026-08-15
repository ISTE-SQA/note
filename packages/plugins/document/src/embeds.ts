export { tableImport } from "./table-import.js";

import {
    blockDrag,
    containerCommands,
    containerDrop as dropContainers,
    type SlashCommand
} from "@note/editor-document";
import { encodeEmbed } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";
import { CONTAINER_DRAG_TYPE, encodeContainerDrag, type ContainerDrag } from "@note/protocol";

/** The core type one heading of a document becomes (ADR 0011). */
const SECTION_TYPE = "document.section";
import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";

/**
 * What a *document* adds to the editor's own container gestures (§7.1).
 *
 * Embedding and referencing are `@note/editor-document`'s now, because a mail reply and a chat
 * message need exactly the same two commands and the same drop handler — see `editor/containers.ts`.
 * What is left here is what only a document has: a slash command that makes a **table** as a child of
 * this page, a drop that refuses a block dragged out of this page and back into it, and the grips
 * that pick a block up in the first place.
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
        ...containerCommands(ctx)
    ];
}

/**
 * Dropping a sidebar row into the page.
 *
 * The editor's own handler, with the one refusal a document has to make: a block dragged out of
 * *this* document and dropped back into it is a move within one page, which `blockDrag` handles as a
 * text edit, and embedding a document's own section into itself is the one thing this must not turn
 * it into.
 */
export function containerDrop(ctx: ContainerContext): Extension {
    return dropContainers(ctx, {
        reject: (drag) => drag.origin === "block" && drag.block?.documentId === ctx.containerId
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

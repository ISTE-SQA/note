import {
    blockSource as sourceBlocks,
    containerCommands,
    containerDrop as dropContainers,
    tableCommand,
    tableImport as importTables,
    type SlashCommand
} from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import type { Extension } from "@codemirror/state";

/**
 * What a *document* adds to the editor's own container gestures (§7.1).
 *
 * Embedding, referencing and making a table are `@note/editor-document`'s now, because a mail reply
 * and a chat message need exactly the same three commands and the same drop handler — see
 * `editor/containers.ts`. What is left here is what only a document has: a drop that refuses a block
 * dragged out of this page and back into it, and the grips that pick a block up in the first place.
 */

/**
 * `/table`, `/embed` and `/reference` — the editor's own list, with nothing taken out of it.
 *
 * For one day (ADR 0159) a page made no reference at all: the badge was reported as not working
 * there, and the answer was to stop offering it rather than to find out what was wrong. ADR 0176 puts
 * it back. Shift held over a drop is the only way to put a container *into a sentence* without
 * leaving the sentence, and the thing left in its place — type a markdown link, having first found
 * the id — is not the same gesture.
 */
export function embedCommands(ctx: ContainerContext): SlashCommand[] {
    return [tableCommand(ctx), ...containerCommands(ctx)];
}

/**
 * Dropping a sidebar row into the page.
 *
 * The editor's own handler, with the one refusal a document has to make: a block dragged out of
 * *this* document and dropped back into it is a move within one page, which `blockDrag` handles as a
 * text edit, and embedding a document's own section into itself is the one thing this must not turn
 * it into.
 *
 * A plain drop leaves a **reference** and shift embeds (`dropModeOf`, reported 2026-11-24): a page is
 * mostly prose, and a badge in the sentence is the smaller, more common thing to want there. A block
 * carried in from another editor is still embedded — it is being moved, not named.
 */
export function containerDrop(ctx: ContainerContext): Extension {
    return dropContainers(ctx, {
        reject: (drag) => drag.origin === "block" && drag.block?.documentId === ctx.containerId,
        prefer: "link"
    });
}

/**
 * Picking up a block of this page.
 *
 * The implementation is the editor's (`editor/block-source.ts`) — a composer has grips too. A
 * document is the case that wants the outline: each of its headings is a `document.section` container
 * that can be dragged out as itself.
 */
export function blockSource(ctx: ContainerContext): Extension {
    return sourceBlocks(ctx);
}

/** Pasted markdown tables become table containers — the editor's importer, aimed at this page. */
export function tableImport(ctx: ContainerContext): Extension {
    return importTables(ctx);
}

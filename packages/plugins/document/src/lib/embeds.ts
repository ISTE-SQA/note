export { tableImport } from "./table-import.js";

import {
    blockSource as sourceBlocks,
    containerCommands,
    containerDrop as dropContainers,
    tableCommand,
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
 * **No references in a document** (ADR 0159). A mail reply and a chat composer keep the badge — one
 * becomes the container's title when it is sent, the other is where a chip is what the reader wants —
 * but in a page it did not work, so the page offers no way to make one: no `/reference`, shift does
 * not change what a drop writes, and an embed that would contain its own page is refused rather than
 * quietly turned into one. A link to a container is still a link, pasted or typed.
 */
export function embedCommands(ctx: ContainerContext): SlashCommand[] {
    return [tableCommand(ctx), ...containerCommands(ctx, { references: false })];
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
        references: false,
        reject: (drag) => drag.origin === "block" && drag.block?.documentId === ctx.containerId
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

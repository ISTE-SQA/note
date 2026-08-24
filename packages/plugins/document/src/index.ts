import DocumentExport from "./views/DocumentExport.vue";
import DocumentView from "./views/DocumentView.vue";
import "./style.css";
import { manifest } from "../manifest";
import { documentText } from "@note/editor-document";
import { editorFor } from "./lib/editors";
import { isSourceRange, searchDocument } from "./lib/find";
import { deriveTitle, toPlainText } from "@note/editor-model";
import type { ContainerSearchHit, ContainerSearchRequest, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { Component } from "vue";

/**
 * The document container type (`Note.md` §7.1) — markdown source in a Loro text container, live
 * previewed (ADR 0001).
 *
 * The bundle imports Vue and `loro-crdt` for their types only; the build rewrites both to the shell's
 * instances (ADR 0004), because two Vue runtimes cannot patch each other's VNodes and two Loro WASM
 * instances cannot agree on a peer id.
 */
const document: ContainerTypeImpl = {
    type: "document",

    /**
     * One component for every mode. It reads `ctx.mode` and shows the editor only in `full`: an
     * embedded document is read there and edited by opening it, which is also the rule that keeps two
     * editors from binding the same CRDT text in one page.
     */
    render(): Component {
        return DocumentView;
    },

    /**
     * `Ctrl+F` inside a document: every occurrence, not the fact that there was one (ADR 0059).
     *
     * The platform's index holds one row per container, so left to itself the panel would answer a
     * search inside a document with the document — once. `lib/find.ts` has the reasoning about why
     * this matches the markdown **source** rather than the rendered text.
     */
    search(ctx, request: ContainerSearchRequest): AsyncIterable<ContainerSearchHit> {
        return searchDocument(ctx, request, async () => {
            const handle = await ctx.document(ctx.containerId);
            await handle.ready;
            return documentText(handle.doc).toString();
        });
    },

    /**
     * Selects the match and scrolls the editor to it.
     *
     * `false` — meaning "open it in a tab instead" — for the two cases that are not faults: a hit
     * from some other panel whose locator this type did not write, and a document with no editor,
     * which is every embedded or read-only rendering of one.
     */
    reveal(ctx, hit) {
        if (!isSourceRange(hit.locator)) {
            return false;
        }
        return editorFor(ctx)?.select(hit.locator.from, hit.locator.to) ?? false;
    },

    /**
     * A container dropped on an open document becomes an embed in it, at the point it was dropped
     * (`embeds.ts`). The shell needs to know before the drop, so it can leave the middle of the pane
     * alone and offer a split from the border only.
     */
    acceptsEmbeds: true,

    /**
     * The text projection (§5) — for the search index, the agent, and export.
     *
     * It is the markdown source with its markup removed, which is nearly free because the source *is*
     * the document. Embeds contribute nothing: the platform indexes the embedded container under its
     * own id, and inventing text for it here would return the same words twice for one search.
     */
    async toText(ctx) {
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        return toPlainText(documentText(handle.doc).toString());
    },

    /**
     * Every format gets the same component. A document's printable form does not depend on whether
     * the render service is about to emit a PDF or a PNG — that is the service's business, and a
     * plugin that tried to anticipate it would be guessing at a page size it cannot see.
     */
    async toExportable(): Promise<Component> {
        return DocumentExport;
    },

    actions: [
        {
            id: "document.titleFromHeading",
            label: "Rename from first heading",
            icon: "heading",
            requires: "edit",
            async run(ctx) {
                const handle = await ctx.document(ctx.containerId);
                await handle.ready;
                const title = deriveTitle(documentText(handle.doc).toString());
                if (!title) {
                    ctx.ui.toast("This document has no heading to take a title from", { kind: "warning" });
                    return;
                }
                await ctx.containers.update(ctx.containerId, { title });
            }
        }
    ]
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [document]
};

export default plugin;

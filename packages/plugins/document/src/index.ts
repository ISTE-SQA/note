import DocumentExport from "./views/DocumentExport.vue";
import DocumentView from "./views/DocumentView.vue";
import "./style.css";
import { manifest } from "../manifest";
import { documentText, writeShared } from "@note/editor-document";
import { editorFor, selectWhenReady } from "./lib/editors";
import { findInSource, isSourceRange, searchDocument } from "./lib/find";
import { locateInSource } from "./lib/locate";
import { deriveTitle, toPlainText } from "@note/editor-model";
import type {
    ContainerContext,
    ContainerSearchHit,
    ContainerSearchRequest,
    ContainerTypeImpl,
    NotePlugin,
    SearchScope
} from "@note/plugin-api";
import { readTextFile } from "@note/plugin-api";
import type { Component } from "vue";

/**
 * Puts the caret on the searched words, when the hit that opened this page carries them.
 *
 * The platform's index holds one row per container, so a hit on a document says *that* it matched and
 * never where — the page opened at the top, with the reader to find the word by eye in something they
 * searched for by name. The words themselves are the only thing left to look with, and looking is
 * exactly what this type's own `Ctrl+F` already does (`findInSource`).
 *
 * Quiet about every way it can miss, all of which leave the page open at the top, which is where it
 * would have been anyway: no words (an ordinary open), or words that are not literally in the source
 * because the index matched them with stemming or as a prefix.
 */
async function selectQuery(ctx: ContainerContext, query: string | undefined): Promise<void> {
    const needle = query?.trim();
    if (!needle) {
        return;
    }
    const handle = await ctx.document(ctx.containerId);
    await handle.ready;
    const source = documentText(handle.doc).toString();
    const container = ctx.container.value;
    const first = findInSource(source, needle, { id: ctx.containerId, type: container.type }).next();
    const range = first.done ? undefined : first.value.locator;
    if (isSourceRange(range)) {
        selectWhenReady(ctx, range.from, range.to);
    }
}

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
    /**
     * **This document, and then what it embeds** (ADR 0059).
     *
     * Two scopes over the same container, and they are two genuinely different questions. The first is
     * the source, answered here, which is every occurrence of the word in the page's own markdown. The
     * second is the index over the subtree — and a page's subtree is the containers on it: the tables,
     * the drawings, the sections (ADR 0084). A word typed into a cell was findable from the palette and
     * from the folder above, and *not* from the page it is on, which is the one place somebody looking
     * for it is standing. It is now the second section.
     *
     * The index's row for the page itself is dropped whenever the first section found anything, so the
     * page does not appear under its own matches saying that it matched.
     */
    searchContext(ctx): SearchScope[] {
        const page: SearchScope = { containerId: ctx.containerId, label: "This page", answeredHere: true };
        // Only when there is something to ask about. Most documents embed nothing, and a second
        // section for them is a request per keystroke that can only ever answer with this page again —
        // and, offline in a browser, an error line under a find bar that is working perfectly well.
        return ctx.container.value.hasChildren
            ? [page, { containerId: ctx.containerId, label: "What it embeds" }]
            : [page];
    },

    search(ctx, request: ContainerSearchRequest): AsyncIterable<ContainerSearchHit> {
        return searchDocument(ctx, request, async () => {
            const handle = await ctx.document(ctx.containerId);
            await handle.ready;
            return documentText(handle.doc).toString();
        });
    },

    /**
     * Going to a place in this document — a match, or a **block of it** (ADR 0059, ADR 0028).
     *
     * Two shapes, and the second is what capture asks for.
     *
     * **A match** carries a source range this type wrote itself, from `Ctrl+F` in this very document,
     * and the answer is to select it. `false` for a range this type did not write, and for a document
     * with no editor — every embedded or read-only rendering of one — which is the shell's cue to
     * open the thing in a tab instead.
     *
     * **A block** is a section, a code fence, a table, an embedded page: a container in its own right
     * (ADR 0084) whose content is a *range of this document's markdown*. Opening one on its own used
     * to give a read-only slice with an "Open the whole document" link under it, which is a paragraph
     * with no page around it — the exact shape ADR 0028 described for a chat message and left for
     * search alone to fix. The document now captures its subtree, so the page opens and this scrolls
     * to the block.
     *
     * A located block is a **success even when there is no editor to scroll**: the reader is on the
     * right page, and answering `false` there would leave the page open *and* open the block beside
     * it, which is two tabs for one click.
     */
    async reveal(ctx, target) {
        if (isSourceRange(target.locator)) {
            return editorFor(ctx)?.select(target.locator.from, target.locator.to) ?? false;
        }
        // The document itself, from the index or through capture: being on screen is most of showing
        // a page, and where the words are is the rest of it (see {@link selectQuery}).
        if (target.containerId === ctx.containerId) {
            await selectQuery(ctx, target.query);
            return true;
        }
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        const span = await locateInSource(documentText(handle.doc).toString(), ctx.containerId, target, ctx.containers);
        if (!span) {
            return false;
        }
        // Not `editorFor`: this runs the instant the tab appears, and CodeMirror is mounted after
        // that. `selectWhenReady` holds the span until there is an editor to give it to.
        selectWhenReady(ctx, span.from, span.to);
        return true;
    },

    /**
     * A container dropped on an open document becomes an embed in it, at the point it was dropped
     * (`embeds.ts`). The shell needs to know before the drop, so it can leave the middle of the pane
     * alone and offer a split from the border only.
     */
    acceptsEmbeds: true,

    /** Something shared from another app goes at the end of the page, files as embeds (`writeShared`). */
    async acceptShare(content, ctx) {
        await writeShared(ctx, ctx.containerId, content);
        return { open: ctx.containerId };
    },

    /**
     * A markdown or text file dropped on the sidebar, as the page's source (the manifest's `imports`).
     *
     * Nothing is converted, because nothing needs to be: the file is markdown and so is a document.
     * The one thing that is not a document any more is a pipe table, and it stays pipes here — the
     * import is headless, and `table-import.ts` turns tables into containers in the editor somebody
     * has focused, which is the first time this page is opened and clicked into.
     */
    async importFile(file, ctx) {
        const text = await readTextFile(file);
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        documentText(handle.doc).insert(0, text);
        handle.doc.commit();
    },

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

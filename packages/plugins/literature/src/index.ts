import CitationEmbed from "./views/CitationEmbed.vue";
import LibraryView from "./views/LibraryView.vue";
import LiteratureExport from "./views/LiteratureExport.vue";
import LiteratureView from "./views/LiteratureView.vue";
import { describeRow, sortRows } from "./lib/library.js";
import { isSourceLocator, searchLibrary } from "./lib/find.js";
import { shelfFor } from "./lib/shelves.js";
import { formatCitation, parseSources, readSource, sourceConfig, sourceToText, toBibtex } from "./lib/model.js";
import "./style.css";
import { bibtexArgs, manifest } from "../manifest.js";
import {
    everyChild,
    proseText,
    type ContainerContext,
    type ContainerTypeImpl,
    type NotePlugin
} from "@note/plugin-api";
import { TEXT_BIBTEX, defaultExportOffers, type ExportOffer } from "@note/protocol";
import type { Container, RenderMode } from "@note/protocol";
import type { Component } from "vue";
import { copyText } from "@note/ui/lib/clipboard";

/**
 * Literature sources and the shelves they stand on (`Note.md` §7.10).
 *
 * A source has two faces: a form when it is the page, a citation when it is quoted. A library has one
 * — the bibliography — and everything it draws comes out of the sources' own `config`, so it needs no
 * face of its own to be cheap. The BibTeX conversion underneath all of it is in `bibtex.ts`, and is
 * also what the capability below runs, so a `.bib` file imported by the agent, one pasted into the
 * editor and one pasted into a library produce the same containers.
 */

/** Every source on a shelf, in the order the list draws them. Used by `toText` and by the copy action. */
async function shelf(ctx: ContainerContext): Promise<Container[]> {
    const children = await everyChild(ctx.containers, ctx.containerId);
    return children.filter((child) => child.type === "literature");
}

const literature: ContainerTypeImpl = {
    type: "literature",

    render(mode: RenderMode): Component {
        return mode === "embed" ? CitationEmbed : LiteratureView;
    },

    /** A citation is a line of text, not a card in a box: it belongs in the sentence quoting it. */
    embedChrome: "none",

    /** And it wraps like the sentence around it, rather than in a column of its own half that width. */
    embedSize: "page",

    /**
     * The record, and then what we wrote about it (ADR 0024).
     *
     * "What did I think of this paper" is a question about the comment and not about the citation, so
     * a projection that stopped at the abstract would answer with the publisher's words and never
     * with the reader's.
     */
    async toText(ctx) {
        const container = ctx.container.value;
        const source = readSource(container.config, container.title);
        const record = sourceToText(source, container.title);
        const comment = source.commentId ? await proseText(ctx, source.commentId) : "";
        return comment.trim() ? `${record}\n\nComment:\n${comment.trim()}` : record;
    },

    /**
     * **BibTeX first** (§5.2).
     *
     * A citation *is* a BibTeX entry to every reference manager and every LaTeX document there has
     * ever been, and this plugin has been able to write one since it shipped — through
     * `literature.copyBibtex`, a context-menu action that puts it **on the clipboard**. That is a
     * perfectly good gesture and it was the only one: a citation dropped into a mail went out as a
     * picture of a citation, which the recipient has to retype into the manager they were going to
     * paste it into. One of the three side channels this contract exists to retire.
     *
     * `application/x-bibtex` rather than `text/plain`: it is the type every manager registers for, so
     * a mail attachment offers to open in the right application instead of in a text editor.
     */
    async exportFormats(): Promise<ExportOffer[]> {
        return [{ mimeType: TEXT_BIBTEX, via: "type", extension: "bib", label: "BibTeX" }, ...defaultExportOffers];
    },

    async toExportBytes(ctx): Promise<Blob> {
        const container = ctx.container.value;
        return new Blob([toBibtex(readSource(container.config, container.title), container.title)], {
            type: TEXT_BIBTEX
        });
    },

    async toExportable(): Promise<Component> {
        return LiteratureExport;
    },

    capabilities: [
        {
            name: "literature.fromBibtex",
            description: "Creates one literature container per BibTeX entry and answers with their ids.",
            argsSchema: bibtexArgs,

            /**
             * A `.bib` file becomes containers. Used by the editor's own paste box for the second and
             * subsequent entries, and by anything else that has a bibliography and nowhere to put it
             * — the agent, once §5.4's schemas are wired (M10), and a workflow after that.
             *
             * `skipFirst` exists for exactly one caller: the source view, which has already applied
             * the first entry to *itself* and wants the rest beside it.
             */
            async invoke(args, ctx): Promise<{ ids: string[] }> {
                const input = (args ?? {}) as { bibtex?: unknown; parentId?: unknown; skipFirst?: unknown };
                if (typeof input.bibtex !== "string" || !input.bibtex.trim()) {
                    throw new Error("literature.fromBibtex needs BibTeX text.");
                }
                const parentId =
                    typeof input.parentId === "string" ? input.parentId : (ctx.container.value.parentId ?? null);

                const parsed = parseSources(input.bibtex);
                const wanted = input.skipFirst === true ? parsed.slice(1) : parsed;
                const ids: string[] = [];

                for (const entry of wanted) {
                    const container = await ctx.containers.create({
                        type: "literature",
                        parentId,
                        title: entry.title || entry.source.citationKey || "Untitled source",
                        config: sourceConfig(entry.source)
                    });
                    ids.push(container.id);
                }
                return { ids };
            }
        }
    ],

    actions: [
        {
            id: "literature.copyBibtex",
            label: "Copy BibTeX",
            icon: "clipboard-copy",
            requires: "view",
            async run(ctx) {
                const container = ctx.container.value;
                const text = toBibtex(readSource(container.config, container.title), container.title);
                if (await copyText(text)) {
                    ctx.ui.toast("BibTeX copied", { kind: "success" });
                } else {
                    ctx.ui.toast("The clipboard is not available", { kind: "warning" });
                }
            }
        }
    ]
};

/**
 * A library.
 *
 * No `embed` face of its own: a shelf quoted inside a page is a claim about a hundred containers, and
 * the honest small rendering of one is the shell's own caption card with its title on it. What it does
 * have is a `toText` that is the bibliography — which is what the agent reads, and the reason "what
 * have I got on transformers?" is a question this type can answer at all.
 */
const library: ContainerTypeImpl = {
    type: "literature-library",

    render(): Component {
        return LibraryView;
    },

    /**
     * `Ctrl+F` on a shelf: the library's own filter, answering the panel (ADR 0059).
     *
     * The index would find these rows — they are containers — by the words in their abstracts, ranked
     * for prose. A bibliography is not searched that way: it is searched by author and year, by the
     * key somebody types into a citation, and by DOI. `lib/find.ts` has the reasoning; this is the
     * same `matches` the box above the list uses, so the two agree by construction.
     */
    search(ctx, request) {
        return searchLibrary(request, () => shelf(ctx));
    },

    /**
     * Selects the source in the list beside the panel, rather than opening it in a tab.
     *
     * The view is asked rather than told, because the row may be filtered out of the list by the
     * shelf's own search box and only the view knows that.
     */
    reveal(ctx, hit) {
        return isSourceLocator(hit.locator) ? (shelfFor(ctx)?.show(hit.locator.sourceId) ?? false) : false;
    },

    /**
     * The shelf as a list of citations, alphabetically, one per line.
     *
     * Citations rather than titles, and no abstracts: this is a *catalogue*, and the agent asking what
     * is in a library of two hundred papers wants to be able to read all of it. Each source's own
     * `toText` is where the abstract and the comment are, one container down.
     */
    async toText(ctx): Promise<string> {
        const rows = sortRows((await shelf(ctx)).map(describeRow), "author");
        const lines = rows.map((row) => formatCitation(row.source, row.title));
        return [ctx.container.value.title, ...lines].filter(Boolean).join("\n");
    },

    actions: [
        {
            id: "literature.copyLibraryBibtex",
            label: "Copy the library as BibTeX",
            icon: "clipboard-copy",
            requires: "view",
            async run(ctx) {
                const rows = sortRows((await shelf(ctx)).map(describeRow), "author");
                if (rows.length === 0) {
                    ctx.ui.toast("There is nothing on this shelf yet", { kind: "warning" });
                    return;
                }
                const text = rows.map((row) => toBibtex(row.source, row.title)).join("\n\n");
                if (await copyText(text)) {
                    ctx.ui.toast(`${rows.length} ${rows.length === 1 ? "entry" : "entries"} copied`, {
                        kind: "success"
                    });
                } else {
                    ctx.ui.toast("The clipboard is not available", { kind: "warning" });
                }
            }
        }
    ]
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [library, literature]
};

export default plugin;
export { formatCitation, readSource, sourceToText, type SourceFields } from "./lib/model.js";

import CitationEmbed from "./CitationEmbed.vue";
import LiteratureExport from "./LiteratureExport.vue";
import LiteratureView from "./LiteratureView.vue";
import { parseSources, readSource, sourceConfig, sourceToText, toBibtex } from "./model.js";
import "./style.css";
import { bibtexArgs, manifest } from "../manifest.js";
import { proseText, type ContainerTypeImpl, type NotePlugin } from "@note/plugin-api";
import type { RenderMode } from "@note/protocol";
import type { Component } from "vue";

/**
 * Literature sources (`Note.md` §7.10).
 *
 * One type, two faces: a form when it is the page, a citation when it is quoted. The BibTeX
 * conversion underneath both is in `bibtex.ts`, and is also what the capability below runs, so a
 * `.bib` file imported by the agent and one pasted into the editor produce the same containers.
 */

const literature: ContainerTypeImpl = {
    type: "literature",

    render(mode: RenderMode): Component {
        return mode === "embed" ? CitationEmbed : LiteratureView;
    },

    /** A citation is a line of text, not a card in a box: it belongs in the sentence quoting it. */
    embedChrome: "none",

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
                try {
                    await navigator.clipboard.writeText(text);
                    ctx.ui.toast("BibTeX copied", { kind: "success" });
                } catch {
                    ctx.ui.toast("The clipboard is not available", { kind: "warning" });
                }
            }
        }
    ]
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [literature]
};

export default plugin;
export { formatCitation, readSource, sourceToText, type SourceFields } from "./model.js";

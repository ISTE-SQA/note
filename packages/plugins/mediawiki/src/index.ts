import PageView from "./PageView.vue";
import { readPage } from "./config";
import { parseWikitext, toPlainText } from "./wikitext";
import { manifest } from "../manifest.js";
import { CONTENT } from "@note/editor-document";
import type { ContainerContext, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { Component } from "vue";
import "./style.css";

/**
 * MediaWiki in the browser (§7.8). A site is structural — the pages under it are its whole content —
 * and a page is one thing somebody wrote on the wiki.
 *
 * A page has a view of its own because it is a container like any other: it turns up in search, it
 * can be embedded in a document, and "the bit of the runbook about rolling back" is exactly the sort
 * of thing people paste into notes. What it does not have is an editor, anywhere.
 */

async function wikitextOf(ctx: ContainerContext, containerId: string): Promise<string> {
    const handle = await ctx.document(containerId);
    await handle.ready;
    return handle.doc.getText(CONTENT).toString();
}

const site: ContainerTypeImpl = {
    type: "mediawiki-site",
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 500 });
        return [ctx.container.value.title, ...page.items.map((child) => child.title)].join("\n");
    }
};

const page: ContainerTypeImpl = {
    type: "mediawiki-page",
    render(): Component {
        return PageView;
    },
    // A wiki page embedded in a document is part of that page's argument, not a quotation of another
    // system, so it is not boxed. The renderer already makes it look like the document around it.
    embedChrome: "none",
    /**
     * The page as prose (§5's `toText`), which is what the agent is given and what search indexes.
     *
     * Parsed and flattened rather than handed over as wikitext: §7.8 mirrors "for agent access", and
     * an agent asked about the deployment runbook should not have to know what `{|` means. Search
     * gets the same benefit — nobody wants `'''` in front of a result.
     */
    async toText(ctx): Promise<string> {
        const info = readPage(ctx.container.value);
        const source = await wikitextOf(ctx, ctx.containerId).catch(() => "");
        const body = toPlainText(parseWikitext(source));
        return `${info.wikiTitle}\n\n${body}`.trim();
    }
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [site, page]
};

export default plugin;

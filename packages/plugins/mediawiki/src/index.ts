import PageView from "./views/PageView.vue";
import { readPage } from "./lib/config";
import { manifest } from "../manifest.js";
import { CONTENT } from "@note/editor-document";
import { toPlainText } from "@note/editor-model";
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

async function markdownOf(ctx: ContainerContext, containerId: string): Promise<string> {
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

/**
 * The site's files (§7.8). Structural, like the site: it holds the File containers the mirror made
 * and has nothing of its own to draw, because a wiki's files *are* the list of them.
 */
const media: ContainerTypeImpl = {
    type: "mediawiki-media",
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
    // And the page's width with it: prose inside prose, in a narrower column and with no border to
    // explain the narrowing, reads as a rendering fault rather than as a quotation.
    embedSize: "page",
    /**
     * The page as prose (§5's `toText`), which is what the agent is given and what search indexes.
     *
     * The platform's own flattener, over the platform's own markdown — the wikitext was translated
     * once, by the mirror, and this is downstream of that like every other reader. It stays here
     * rather than being left to the server's projection because the title is on the container and not
     * in the text: a page called "Deployment runbook" whose body never repeats the phrase is exactly
     * the search everybody types.
     */
    async toText(ctx): Promise<string> {
        const info = readPage(ctx.container.value);
        const source = await markdownOf(ctx, ctx.containerId).catch(() => "");
        const categories = info.categories.length > 0 ? `\n\nCategories: ${info.categories.join(", ")}` : "";
        return `${info.wikiTitle}\n\n${toPlainText(source)}${categories}`.trim();
    }
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [site, media, page]
};

export default plugin;

import CategoryView from "./views/CategoryView.vue";
import PageView from "./views/PageView.vue";
import SiteView from "./views/SiteView.vue";
import { findInPage, isPlaceInPage, markPage, showInPage } from "./lib/finder";
import { isUpstream, revealUpstream, searchUpstream } from "./lib/upstream";
import { normaliseTitle, readCategory, readPage } from "./lib/config";
import { wikiPrefix, wikiTarget } from "./lib/links";
import { manifest } from "../manifest.js";
import { CONTENT } from "@note/editor-document";
import { toPlainText } from "@note/editor-model";
import { everyChild } from "@note/plugin-api";
import type { ContainerContext, ContainerSearchHit, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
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
    /**
     * A link to this wiki, wherever it was drawn — a document, a chat message, a mail — opens the page
     * here, mirrored on the way if it was not yet (ADR 0062's mirror-on-demand). A link that names no
     * article, or one the wiki does not have, goes to the browser as before.
     */
    links: {
        claims(container) {
            const url = container.config?.url;
            const prefix = typeof url === "string" ? wikiPrefix(url) : undefined;
            return prefix ? [prefix] : [];
        },
        async open(url, ctx) {
            const base = ctx.container.value.config?.url;
            const target = typeof base === "string" ? wikiTarget(base, url) : undefined;
            if (!target) {
                return undefined;
            }
            if ("mainPage" in target) {
                return ctx.containerId;
            }
            // A page already mirrored opens as it is — also for somebody who may only read this wiki,
            // who cannot mirror anything.
            const wanted = normaliseTitle(target.title);
            const page = await ctx.containers
                .children(ctx.containerId, { query: target.title, type: "mediawiki-page", limit: 50 })
                .then((found) =>
                    found.items.find((child) => normaliseTitle(readPage(child).wikiTitle || child.title) === wanted)
                )
                .catch(() => undefined);
            if (page) {
                return page.id;
            }
            try {
                // By title: the id is only used to find a row that is already here, and 0 finds none,
                // so the page is fetched by its name — redirects followed — and filed or found.
                return await ctx.containers.mirror(ctx.containerId, { pageId: 0, title: target.title });
            } catch {
                return undefined;
            }
        }
    },
    /** The wiki's main page, the way the wiki opens (`SiteView`). The pages are the row's children. */
    render(): Component {
        return SiteView;
    },
    async toText(ctx): Promise<string> {
        const children = await everyChild(ctx.containers, ctx.containerId);
        return [ctx.container.value.title, ...children.map((child) => child.title)].join("\n");
    },
    /**
     * What the *wiki* has, which the index cannot know about (ADR 0062).
     *
     * The platform's index is still the first answer and still the right one — instant, ranked, and
     * over every page anybody here has read. This is the second half, appended, for the wiki below
     * the window this instance mirrors.
     *
     * A site opens onto its main page now, so this is the site's own panel as well as a page's.
     */
    searchUpstream,
    /** The main page on screen, then the wiki — exactly a page's scope, because that is what is drawn. */
    searchContext(ctx) {
        return [{ containerId: ctx.containerId, label: ctx.container.value.title, answeredHere: true, upstream: true }];
    },
    async *search(ctx, request): AsyncGenerator<ContainerSearchHit> {
        for (const hit of findInPage(ctx, request.query)) {
            if (request.signal.aborted) {
                return;
            }
            yield hit;
        }
    },
    markHits(ctx, marks): void {
        markPage(ctx, marks.hits, marks.active);
    },
    /**
     * Clicking one of those: a place in the main page, or a page on the wiki that has to be fetched
     * before there is anything to open.
     *
     * A hit from the index names a container that already exists, and `false` sends the shell down the
     * path it has always taken for a wiki page: open it.
     */
    async reveal(ctx, hit): Promise<boolean> {
        if (isPlaceInPage(hit.locator)) {
            return showInPage(ctx, hit.locator);
        }
        return isUpstream(hit.locator) ? revealUpstream(ctx, hit.locator) : false;
    }
};

/**
 * The site's files (§7.8). Structural, like the site: it holds the File containers the mirror made
 * and has nothing of its own to draw, because a wiki's files *are* the list of them.
 */
const media: ContainerTypeImpl = {
    type: "mediawiki-media",
    async toText(ctx): Promise<string> {
        const children = await everyChild(ctx.containers, ctx.containerId);
        return [ctx.container.value.title, ...children.map((child) => child.title)].join("\n");
    }
};

/**
 * The drawer holding the category folders. Structural, like the site: what it is is the list of what
 * is in it, which is the children, so it has nothing of its own to draw.
 */
const categories: ContainerTypeImpl = {
    type: "mediawiki-categories",
    async toText(ctx): Promise<string> {
        const children = await everyChild(ctx.containers, ctx.containerId);
        return [ctx.container.value.title, ...children.map((child) => child.title)].join("\n");
    }
};

/**
 * One category, which is a page as well as a folder.
 *
 * It has a view because it has something to say: the `Category:` page's prose, which the mirror now
 * reads, with the members underneath it. That is also why it is no longer `structural` — a single
 * click opens it, the way a single click opens a page, instead of only expanding the row.
 *
 * `toText` is both halves for the same reason, and matches what the service answers `container.toText`
 * with (`service/main.ts`): "what is filed under Internal" is the list, and "what belongs in Internal"
 * is the description, and a reader given one without the other has half a category.
 */
const category: ContainerTypeImpl = {
    type: "mediawiki-category",
    render(): Component {
        return CategoryView;
    },
    async toText(ctx): Promise<string> {
        const info = readCategory(ctx.container.value);
        const children = await everyChild(ctx.containers, ctx.containerId);
        return [ctx.container.value.title, info.description, ...children.map((child) => `- ${child.title}`)]
            .filter(Boolean)
            .join("\n\n");
    }
};

const page: ContainerTypeImpl = {
    type: "mediawiki-page",
    render(): Component {
        return PageView;
    },
    /**
     * A wiki page quoted in a document is **somewhere else**, and the card says so.
     *
     * It used to ask for none, on the argument that a page is part of the argument of the document
     * quoting it and the renderer already makes it look like the prose around it. That argument is
     * the one `embedChrome` exists to settle, and it comes out the other way here: a mirrored page has
     * a life of its own on a wiki this instance does not own, and unboxed it was prose that appeared
     * mid-document with nothing to say whose it was, which page it is, or how to get to it — a
     * paragraph that had wandered in. `EmbeddedContainer`'s own rule is the test: a card is for a
     * container that "exists somewhere else and has a life of its own", and nothing in the product is
     * more that than a page of somebody's wiki. The caption strip comes with it, which is what puts
     * the title, the type and the path back within reach.
     */
    embedChrome: "card",
    /**
     * At a card's width, which is **not** the page's.
     *
     * It asked for `page` on the argument that prose inside prose, in a column narrower than the one
     * containing it, reads as a rendering fault — and that is a true argument about an embed with no
     * card. This one has a card, one line above: `page` is documented as the answer for a type that
     * refuses the chrome *because it is prose*, and a mirrored page is the opposite of that. Given the
     * whole column the card's border landed exactly on the page's own measure, so a quoted article was
     * indistinguishable from the document quoting it except for a caption strip — 1344px of card in a
     * 1344px column (reported 2026-09-17).
     *
     * The narrowing the old comment worried about is real and is what the border is for; it costs
     * lines only if the measure and the embed measure are unrelated, which since the same report they
     * are not (`--note-embed-measure`).
     */
    embedSize: "measure",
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
    },
    /**
     * `Ctrl+F` in a page finds words in the page — and then asks the **wiki** (ADR 0062).
     *
     * The scope jump is deliberate and is the reason the panel labels the second half *On the
     * server*: what is above the label is this page, and what is below it is somebody else's wiki.
     * It is here rather than only on the site because a site is `structural` — a click expands it and
     * there is no pane to press `Ctrl+F` in — while a page is the thing people actually have open,
     * and "the rest of the runbook is on the old wiki" is exactly the search they are running.
     *
     * The service resolves the site from the page, so what is searched is the whole wiki either way.
     */
    searchUpstream,
    /**
     * **This page, and then the wiki** (ADR 0059).
     *
     * One scope, which is the page itself, claimed and upstream at once — and that combination is the
     * whole of what `Ctrl+F` in a page should mean. The index cannot answer the first half at all: it
     * holds one row per container, so the most it can say about a page is that it matched, once, while
     * the reader is looking at the words. The wiki answers the second half, live, and covers every
     * other page including the ones that were never mirrored — which is why this type needs no scope
     * for the site above it.
     */
    searchContext(ctx) {
        return [
            {
                containerId: ctx.containerId,
                label: ctx.container.value.title,
                answeredHere: true,
                upstream: true
            }
        ];
    },
    /**
     * Where in the page, out of the page that is drawn (`lib/finder.ts`).
     *
     * Async only because the seam is: there is no network here and no document to open — the text was
     * rendered into the tree before anybody pressed `Ctrl+F`.
     */
    async *search(ctx, request): AsyncGenerator<ContainerSearchHit> {
        for (const hit of findInPage(ctx, request.query)) {
            if (request.signal.aborted) {
                return;
            }
            yield hit;
        }
    },
    /** And what stays lit while the query lives, which is the same walk over the same tree. */
    markHits(ctx, marks): void {
        markPage(ctx, marks.hits, marks.active);
    },
    /**
     * Clicking a row: a place in this page, or a page on the wiki that has to be fetched first.
     *
     * A hit from the index names a container that already exists, and `false` sends the shell down the
     * path it has always taken — open it.
     */
    async reveal(ctx, hit): Promise<boolean> {
        if (isPlaceInPage(hit.locator)) {
            return showInPage(ctx, hit.locator);
        }
        return isUpstream(hit.locator) ? revealUpstream(ctx, hit.locator) : false;
    }
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [site, media, categories, category, page]
};

export default plugin;

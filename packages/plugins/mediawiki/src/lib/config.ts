import { configOf, type Container } from "@note/protocol";

/** What the mirror wrote onto a page container, read back on the browser side. */
export interface PageInfo {
    pageId: number;
    /** The revision whose text is stored, or 0 for a page that has only been listed (ADR 0023). */
    revisionId: number;
    /** What the wiki had at the last listing pass. */
    latestRevisionId: number;
    wikiTitle: string;
    editedAt: string;
    /** `[[Category:X]]`, which the mirror keeps out of the text: it is filing, not prose. */
    categories: string[];
    /**
     * The revision whose **pictures** were mirrored, or 0 for a page whose files are not here.
     *
     * A second mark beside `revisionId` because they are two questions (ADR 0023): "fetch every
     * page's text" writes the text and no files, so a page can be current in text and behind in
     * pictures, and keeping the two in one field would mean re-reading the whole wiki to find out
     * which pages had a picture at all.
     *
     * Read on this side because it is the *reader* who asks for what is missing, and until it was
     * read here nobody ever did — see {@link isMirrored}.
     */
    filesAt: number;
    /** Which {@link PAGE_FORMAT} the stored markdown was converted with; 1 for a page stored before it. */
    format: number;
}

/**
 * The version of the wikitext → markdown conversion, stamped on every page the mirror stores.
 *
 * Raise it when the conversion changes what a page *reads as*. The stored markdown is written once per
 * revision, so a fix to the parser otherwise reaches only pages the wiki happens to edit afterwards —
 * 2 is the release that stopped rendering `<!-- … -->` as text, and every page converted before it
 * still showed its comments. A page on an older format counts as not mirrored, so opening it converts
 * it again; the listing pass does not re-read the whole wiki to find them.
 */
export const PAGE_FORMAT = 2;

/**
 * Whether the text on this container is the revision the wiki currently has.
 *
 * False for a row the listing made and nobody has opened, and for one the wiki has moved past. Both
 * are the same request — fetch this page — which is why they are the same question here.
 */
export function hasText(info: PageInfo): boolean {
    return info.revisionId > 0 && info.revisionId === info.latestRevisionId;
}

/**
 * Whether this page's **pictures** are here, at the revision whose text is stored.
 *
 * The service's `hasFiles`, on this side of the wire and for the same page. It has to be asked
 * separately from {@link hasText} because the two marks move separately: `fetchAllPages` — the
 * "Fetch every page's text" menu item ADR 0023 says an instance runs once per site so the agent can
 * read the wiki — writes the text of every page and downloads nothing, leaving `filesAt` unset.
 */
export function hasFiles(info: PageInfo): boolean {
    return info.revisionId > 0 && info.filesAt === info.revisionId;
}

/**
 * Whether there is nothing left to fetch for this page: the text of the current revision, **and**
 * the pictures that revision embeds.
 *
 * Both halves, and the missing half is the bug this is named for. This was `hasText` alone, so a page
 * whose text was current answered "mirrored" however many of its pictures were absent — and since
 * this is the *only* thing that decides whether opening a page asks the wiki for anything
 * (`PageView.fetchIfMissing`), a text-only page never fetched its files, on any open, ever. The
 * service has always been willing: `WikiMirror.loadPage` refuses only when `isCurrent(page) &&
 * hasFiles(page)`, so it would have downloaded them the moment anybody asked. Nobody asked.
 *
 * What it looked like from outside was a wiki whose pictures were links to the wiki rather than
 * pictures — which is exactly what `storePage` writes when it has no file ids to embed, and is
 * honest, and never changed no matter how many times the page was opened.
 *
 * A page with no pictures at all is not a special case here: the mirror stamps `filesAt` for one
 * whichever menu item asked, so that "fetch the files too" does not re-read every text-only page on
 * the wiki to discover there was nothing to download.
 */
export function isMirrored(info: PageInfo): boolean {
    return hasText(info) && hasFiles(info) && info.format === PAGE_FORMAT;
}

/** A mirrored page's config, read defensively into what its view and the tree draw. */
export function readPage(container: Container): PageInfo {
    const config = configOf(container);
    return {
        pageId: typeof config.pageId === "number" ? config.pageId : 0,
        revisionId: typeof config.revisionId === "number" ? config.revisionId : 0,
        latestRevisionId: typeof config.latestRevisionId === "number" ? config.latestRevisionId : 0,
        wikiTitle: typeof config.wikiTitle === "string" ? config.wikiTitle : container.title,
        editedAt: typeof config.editedAt === "string" ? config.editedAt : "",
        categories: Array.isArray(config.categories)
            ? config.categories.filter((name) => typeof name === "string")
            : [],
        filesAt: typeof config.filesAt === "number" ? config.filesAt : 0,
        format: typeof config.format === "number" ? config.format : 1
    };
}

/**
 * What the mirror wrote onto a category folder.
 *
 * A category is two things at once and this is both of them: the *filing*, which is `size` against
 * what is actually linked here, and the *page*, which is the description somebody wrote about what
 * belongs in it. Most categories on a wiki have only the first — a category exists the moment a page
 * names it — so an empty `description` is the ordinary case rather than a failed fetch.
 */
export interface CategoryInfo {
    /** The name without its namespace: `Internal`, not `Category:Internal`. */
    name: string;
    /** What the wiki says it holds, pages, subcategories and files alike. */
    size: number;
    /** How many of those are here as links. Fewer, almost always: the mirror keeps a window. */
    linked: number;
    /** The `Category:` page as markdown, or empty where the wiki has no such page. */
    description: string;
    /** When that page was last edited on the wiki. */
    editedAt: string;
    /** What this category is itself filed under, from the `[[Category:X]]` on its page. */
    categories: string[];
}

/** A mirrored category's config, read defensively into what its view draws. */
export function readCategory(container: Container): CategoryInfo {
    const config = configOf(container);
    return {
        name: typeof config.categoryName === "string" ? config.categoryName : container.title,
        size: typeof config.size === "number" ? config.size : 0,
        linked: typeof config.linked === "number" ? Math.max(config.linked, 0) : 0,
        description: typeof config.description === "string" ? config.description : "",
        editedAt: typeof config.editedAt === "string" ? config.editedAt : "",
        categories: Array.isArray(config.categories) ? config.categories.filter((name) => typeof name === "string") : []
    };
}

/** `Wiki` → `Note (software)`, recorded by the mirror so links through a redirect still resolve. */
export function readRedirects(site: Container | undefined): Record<string, string> {
    if (!site) {
        return {};
    }
    const value = configOf(site).redirects;
    return value && typeof value === "object" ? (value as Record<string, string>) : {};
}

/**
 * A wiki title → the container mirroring it, for turning a link in the prose into somewhere to click.
 *
 * Redirects are followed once — the mirror records where each one points instead of storing a page
 * whose entire content is the name of another page — so `[[Wiki]]` lands on `Note (software)` the way
 * it does on the wiki itself.
 *
 * Shared by the page view and the category view because a category's description is wikitext with the
 * same links in it, and two implementations of "which container is `[[Export pipeline]]`" is a link
 * that silently resolves in one pane and not the other.
 */
export function pageIndex(pages: readonly Container[], site: Container | undefined): Map<string, string> {
    const map = new Map<string, string>();
    for (const container of pages) {
        if (container.type === "mediawiki-page") {
            map.set(normaliseTitle(readPage(container).wikiTitle), container.id);
        }
    }
    // `[[:Category:Platform]]` — a link *to* a category rather than filing under one — lands on the
    // folder mirroring it. Category pages are largely made of these cross-references, and the site
    // already carries the map because a page's chips need it.
    for (const [name, containerId] of Object.entries(readCategoryIds(site))) {
        map.set(normaliseTitle(`Category:${name}`), containerId);
    }
    for (const [from, to] of Object.entries(readRedirects(site))) {
        const target = map.get(normaliseTitle(to));
        if (target) {
            map.set(normaliseTitle(from), target);
        }
    }
    return map;
}

/**
 * `Internal` → the container of the folder mirroring that category.
 *
 * On the site rather than on each page, and written by the same pass that makes the folders, so a
 * page's `[[Category:X]]` chips become somewhere to click without a lookup of their own — the page
 * view already holds the site container. A category the mirror has not made a folder for is simply
 * absent, and its chip stays a label: the same shape, and the same reason, as `readRedirects`.
 */
export function readCategoryIds(site: Container | undefined): Record<string, string> {
    if (!site) {
        return {};
    }
    const value = configOf(site).categoryIds;
    return value && typeof value === "object" ? (value as Record<string, string>) : {};
}

/**
 * The wiki's own URL for a page — and the way back from one.
 *
 * Both halves are here, together, because they are one decision. The mirror writes internal links
 * into the markdown as URLs on the wiki (`markdown.ts`): it cannot write container ids, since the
 * page it links to may not be mirrored yet and would need every page rewritten when it was. So a link
 * is truthful and portable — copied into a document it still goes to the wiki — and this view turns it
 * back into a title on the way to a click, which is what makes `[[Export pipeline]]` open the
 * container beside it instead of a browser tab. A second implementation of either half is a link that
 * silently stops resolving.
 */
export function articleUrl(base: string, title: string): string {
    return `${base.replace(/\/+$/, "")}/index.php/${encodeURIComponent(title.replace(/ /g, "_"))}`;
}

/** The site's own address as its config holds it, or "" when it has none — the base its links are read against. */
export function siteBase(site: Container | undefined): string {
    const url = (site?.config as { url?: unknown } | null)?.url;
    return typeof url === "string" ? url : "";
}

/** The address of a page on the site's own wiki, when the site has an address. */
export function wikiUrl(site: Container | undefined, title: string): string | undefined {
    const url = site ? configOf(site).url : undefined;
    return typeof url === "string" && url ? articleUrl(url, title) : undefined;
}

/** The page title an article URL names, or undefined when the URL is not this wiki's. */
export function titleFromUrl(base: string, href: string): string | undefined {
    const prefix = `${base.replace(/\/+$/, "")}/index.php/`;
    if (!href.startsWith(prefix)) {
        return undefined;
    }
    try {
        return decodeURIComponent(href.slice(prefix.length)).replace(/_/g, " ");
    } catch {
        // A malformed escape is not this wiki's link as far as anybody here is concerned.
        return undefined;
    }
}

/**
 * MediaWiki titles are case-insensitive in their first letter and treat spaces and underscores as the
 * same character, so `[[export pipeline]]` and `[[Export_pipeline]]` both mean `Export pipeline`.
 * Link resolution keys on this rather than on the raw text.
 */
export function normaliseTitle(title: string): string {
    const cleaned = title.trim().replace(/_/g, " ").replace(/\s+/g, " ");
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** "13 August 2026" — a wiki page's timestamp is a date, not a time; nobody needs the seconds. */
export function editedLabel(iso: string): string {
    if (!iso) {
        return "";
    }
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
        return "";
    }
    return date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}

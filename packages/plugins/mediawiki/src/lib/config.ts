import type { Container } from "@note/protocol";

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
}

/**
 * Whether the text on this container is the revision the wiki currently has.
 *
 * False for a row the listing made and nobody has opened, and for one the wiki has moved past. Both
 * are the same request — fetch this page — which is why they are the same question here.
 */
export function isMirrored(info: PageInfo): boolean {
    return info.revisionId > 0 && info.revisionId === info.latestRevisionId;
}

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

export function readPage(container: Container): PageInfo {
    const config = configOf(container);
    return {
        pageId: typeof config.pageId === "number" ? config.pageId : 0,
        revisionId: typeof config.revisionId === "number" ? config.revisionId : 0,
        latestRevisionId: typeof config.latestRevisionId === "number" ? config.latestRevisionId : 0,
        wikiTitle: typeof config.wikiTitle === "string" ? config.wikiTitle : container.title,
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

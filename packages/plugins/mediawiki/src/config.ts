import type { Container } from "@note/protocol";

/** What the mirror wrote onto a page container, read back on the browser side. */
export interface PageInfo {
    pageId: number;
    revisionId: number;
    wikiTitle: string;
    editedAt: string;
}

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

export function readPage(container: Container): PageInfo {
    const config = configOf(container);
    return {
        pageId: typeof config.pageId === "number" ? config.pageId : 0,
        revisionId: typeof config.revisionId === "number" ? config.revisionId : 0,
        wikiTitle: typeof config.wikiTitle === "string" ? config.wikiTitle : container.title,
        editedAt: typeof config.editedAt === "string" ? config.editedAt : ""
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

/** The wiki's own URL for a page, for the one link that deliberately leaves Note. */
export function wikiUrl(site: Container | undefined, title: string): string | undefined {
    const url = site ? configOf(site).url : undefined;
    if (typeof url !== "string" || !url) {
        return undefined;
    }
    return `${url.replace(/\/+$/, "")}/index.php/${encodeURIComponent(title.replace(/ /g, "_"))}`;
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

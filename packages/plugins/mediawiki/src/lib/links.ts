/**
 * Where a link to a wiki goes, read from its address alone — for the shell's link handling, which
 * opens a link to a connected wiki as the mirrored page instead of a browser tab (2026-10-13).
 *
 * `articleUrl` in `config.ts` writes one shape, `<base>/index.php/<Title>`, and `titleFromUrl` reads
 * only that, which is enough for the links this mirror writes itself. A link somebody pasted is
 * whatever the wiki's own address bar showed, and MediaWiki has three common spellings of it.
 */

/** The prefix a site answers for: its origin, with the slash. Undefined for an address that is not one. */
export function wikiPrefix(base: string): string | undefined {
    try {
        const url = new URL(base);
        return /^https?:$/.test(url.protocol) ? `${url.origin}/` : undefined;
    } catch {
        return undefined;
    }
}

/** What a link names on the wiki at `base`: a page's title, the wiki itself, or nothing this can open. */
export type WikiTarget = { title: string } | { mainPage: true } | undefined;

/**
 * The page a link on this wiki names, from any of MediaWiki's spellings of an article:
 *
 * - `/index.php/Export_pipeline` — the path form, which is what this mirror writes;
 * - `/wiki/Export_pipeline` — the short URL most public wikis are set up with;
 * - `/w/index.php?title=Export_pipeline` — the query form, and the only one with an `action`.
 *
 * Not an article, and so left to the browser: another host, an `action` other than viewing (an edit,
 * a history), an old revision or a diff, a special page, and a file of the wiki's own — an image, a
 * script. The wiki's bare address is its main page, which is the site itself here.
 */
export function wikiTarget(base: string, href: string): WikiTarget {
    let url: URL;
    let site: URL;
    try {
        url = new URL(href);
        site = new URL(base);
    } catch {
        return undefined;
    }
    if (url.origin !== site.origin) {
        return undefined;
    }
    const action = url.searchParams.get("action");
    if ((action && action !== "view") || url.searchParams.has("oldid") || url.searchParams.has("diff")) {
        return undefined;
    }
    let raw = url.searchParams.get("title") ?? undefined;
    if (raw === undefined) {
        const path = url.pathname;
        const article = /\/index\.php\/(.+)$/.exec(path) ?? /^(?:\/[^/]+)*?\/wiki\/(.+)$/.exec(path);
        if (article) {
            raw = article[1]!;
            try {
                raw = decodeURIComponent(raw);
            } catch {
                return undefined;
            }
        } else if (
            path === "/" ||
            /\/index\.php$/.test(path) ||
            path.replace(/\/+$/, "") === site.pathname.replace(/\/+$/, "")
        ) {
            return url.search === "" ? { mainPage: true } : undefined;
        } else {
            return undefined;
        }
    }
    const title = raw.replace(/_/g, " ").trim();
    if (!title || /^(Special|Spezial):/i.test(title)) {
        return undefined;
    }
    return { title };
}

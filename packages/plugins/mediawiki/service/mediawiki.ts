import {
    MAX_SCAN,
    type WikiFileInfo,
    type WikiPageContent,
    type WikiPageStub,
    type WikiSiteSettings,
    type WikiSource
} from "./source.js";

/**
 * The MediaWiki action API, in the read-only slice §7.8 needs.
 *
 * Two calls do the whole job. `generator=allpages` with `prop=revisions|info` returns pages' current
 * revision ids and no text, 500 at a time — that is both the listing a new site starts as and the
 * periodic update check. `titles=` with `rvslots=main` then fetches the wikitext of the few pages
 * somebody asked for, fifty at a time, which is the API's own batch limit for anonymous callers.
 *
 * **Anonymous by default.** An internal wiki that lets its readers read needs no credential, so
 * `username` is optional and the common case sends no cookie at all. When one is configured the login
 * is `action=login` with a bot password, which grants reading and nothing else — MediaWiki's bot
 * passwords are scoped, and the scope this asks for does not include editing.
 */

interface ApiRevision {
    revid?: number;
    timestamp?: string;
    slots?: { main?: { "*"?: string } };
}

interface ApiImageInfo {
    url?: string;
    mime?: string;
    sha1?: string;
    size?: number;
    width?: number;
    height?: number;
}

interface ApiPage {
    pageid?: number;
    title?: string;
    missing?: string;
    /** Present (and empty) when the page is a redirect. `prop=info` puts it there. */
    redirect?: string;
    revisions?: ApiRevision[];
    imageinfo?: ApiImageInfo[];
}

interface ApiResponse {
    query?: {
        pages?: Record<string, ApiPage> | ApiPage[];
        redirects?: { from: string; to: string }[];
    };
    error?: { code?: string; info?: string };
    login?: { result?: string; lgusername?: string };
    continue?: Record<string, string>;
}

/** MediaWiki answers `pages` as a map keyed by page id on older wikis and an array on newer ones. */
function pagesOf(response: ApiResponse): ApiPage[] {
    const pages = response.query?.pages;
    if (!pages) {
        return [];
    }
    return Array.isArray(pages) ? pages : Object.values(pages);
}

export class MediaWikiSource implements WikiSource {
    /** Session cookies, only ever set when a username is configured. */
    private cookies = "";
    private loggedIn = false;

    constructor(private readonly settings: WikiSiteSettings) {}

    private get endpoint(): string {
        return `${this.settings.url}/api.php`;
    }

    private async call(params: Record<string, string>, method: "GET" | "POST" = "GET"): Promise<ApiResponse> {
        const query = new URLSearchParams({ format: "json", formatversion: "1", ...params });
        const headers: Record<string, string> = {
            // MediaWiki asks callers to identify themselves, and a wiki that rate-limits by agent
            // will otherwise treat this like a scraper.
            "user-agent": "Note/0.1 (mirror; +https://github.com/note)"
        };
        if (this.cookies) {
            headers.cookie = this.cookies;
        }

        let url = this.endpoint;
        let body: string | undefined;
        if (method === "POST") {
            headers["content-type"] = "application/x-www-form-urlencoded";
            body = query.toString();
        } else {
            url = `${this.endpoint}?${query.toString()}`;
        }

        const response = await fetch(url, { method, headers, body });
        if (!response.ok) {
            throw new Error(`${this.settings.url} answered ${response.status} ${response.statusText}`);
        }
        const setCookie = response.headers.getSetCookie?.() ?? [];
        if (setCookie.length > 0) {
            const jar = new Map(this.cookies ? this.cookies.split("; ").map((c) => [c.split("=")[0], c]) : []);
            for (const cookie of setCookie) {
                const pair = cookie.split(";")[0];
                jar.set(pair.split("=")[0], pair);
            }
            this.cookies = [...jar.values()].join("; ");
        }

        const data = (await response.json()) as ApiResponse;
        if (data.error) {
            throw new Error(`${data.error.code ?? "error"}: ${data.error.info ?? "the wiki refused the request"}`);
        }
        return data;
    }

    /** No credential configured means no login: an internal wiki that allows anonymous read needs none. */
    private async ensureLogin(): Promise<void> {
        if (this.loggedIn || !this.settings.username || !this.settings.password) {
            return;
        }
        const tokenResponse = await this.call({ action: "query", meta: "tokens", type: "login" });
        const token = (tokenResponse as { query?: { tokens?: { logintoken?: string } } }).query?.tokens?.logintoken;
        if (!token) {
            throw new Error("the wiki did not issue a login token");
        }
        const login = await this.call(
            {
                action: "login",
                lgname: this.settings.username,
                lgpassword: this.settings.password,
                lgtoken: token
            },
            "POST"
        );
        if (login.login?.result !== "Success") {
            throw new Error(`login as ${this.settings.username} failed: ${login.login?.result ?? "unknown"}`);
        }
        this.loggedIn = true;
    }

    /**
     * The newest `limit` pages of a namespace, by last edit.
     *
     * `allpages` enumerates by title and there is no generator that enumerates by revision date over
     * *all* pages — `recentchanges` only reaches back as far as the wiki's retention, which is weeks.
     * So the walk is alphabetical and the sort is ours, over ids and timestamps: 500 pages per
     * request, no text, up to {@link MAX_SCAN}. What that buys is the property the setting has always
     * promised — the pages in the window are the ones being worked on.
     *
     * `prop=info` for `redirect`: a redirect must be recognisable without its text, because the text
     * is exactly what a listing pass no longer fetches.
     */
    async listPages(namespace: number, limit: number): Promise<WikiPageStub[]> {
        await this.ensureLogin();
        const stubs: WikiPageStub[] = [];
        let cont: Record<string, string> = {};

        while (stubs.length < MAX_SCAN) {
            const response = await this.call({
                action: "query",
                generator: "allpages",
                gapnamespace: String(namespace),
                // The API caps an anonymous request at 500 whatever is asked for.
                gaplimit: String(Math.min(MAX_SCAN - stubs.length, 500)),
                prop: "revisions|info",
                rvprop: "ids|timestamp",
                ...cont
            });

            for (const page of pagesOf(response)) {
                const revision = page.revisions?.[0];
                if (page.pageid === undefined || !page.title || revision?.revid === undefined) {
                    continue;
                }
                stubs.push({
                    pageId: page.pageid,
                    title: page.title,
                    revisionId: revision.revid,
                    editedAt: revision.timestamp ?? "",
                    redirect: page.redirect !== undefined
                });
            }

            if (!response.continue) {
                break;
            }
            cont = response.continue;
        }

        // Newest first, then cut. Ties and missing timestamps fall back to the page id so the window
        // is at least stable between passes — a window that reshuffles is a tree that reshuffles.
        stubs.sort(
            (left, right) =>
                Date.parse(right.editedAt || "0") - Date.parse(left.editedAt || "0") || right.pageId - left.pageId
        );
        return stubs.slice(0, limit);
    }

    async fetchPages(titles: string[]): Promise<WikiPageContent[]> {
        await this.ensureLogin();
        const out: WikiPageContent[] = [];
        // Fifty is the API's batch limit for anonymous callers; asking for more is an error, not a
        // truncation, so the batching is not optional.
        for (let start = 0; start < titles.length; start += 50) {
            const batch = titles.slice(start, start + 50);
            const response = await this.call({
                action: "query",
                titles: batch.join("|"),
                prop: "revisions",
                rvprop: "ids|timestamp|content",
                rvslots: "main"
            });
            for (const page of pagesOf(response)) {
                const revision = page.revisions?.[0];
                const text = revision?.slots?.main?.["*"];
                if (page.missing !== undefined || page.pageid === undefined || !page.title || text === undefined) {
                    continue;
                }
                out.push({
                    pageId: page.pageid,
                    title: page.title,
                    revisionId: revision?.revid ?? 0,
                    editedAt: revision?.timestamp ?? "",
                    wikitext: text
                });
            }
        }
        return out;
    }

    /**
     * Where a page's pictures are, in one request for all of them.
     *
     * `iiprop=url|mime|sha1|size` and no `iiurlwidth`: the original is what gets mirrored, because a
     * thumbnail is MediaWiki's answer to MediaWiki's layout, and in here the file plugin decides how a
     * picture is shown — at whatever size the page it lands in needs it.
     */
    async listFiles(names: string[]): Promise<WikiFileInfo[]> {
        await this.ensureLogin();
        const out: WikiFileInfo[] = [];
        for (let start = 0; start < names.length; start += 50) {
            const batch = names.slice(start, start + 50);
            const response = await this.call({
                action: "query",
                titles: batch.map((name) => `File:${name}`).join("|"),
                prop: "imageinfo",
                iiprop: "url|mime|sha1|size"
            });
            for (const page of pagesOf(response)) {
                const info = page.imageinfo?.[0];
                // A red-linked picture — described on the page, never uploaded — is missing here and
                // stays a link on ours. It is not an error; wikis are full of them.
                if (page.missing !== undefined || !page.title || !info?.url) {
                    continue;
                }
                out.push({
                    name: page.title.replace(/^[^:]*:/, ""),
                    url: info.url,
                    contentType: info.mime ?? "application/octet-stream",
                    sha1: info.sha1 ?? "",
                    size: info.size ?? 0,
                    ...(info.width && info.height ? { width: info.width, height: info.height } : {})
                });
            }
        }
        return out;
    }

    async downloadFile(file: WikiFileInfo): Promise<Uint8Array> {
        const headers: Record<string, string> = { "user-agent": "Note/0.1 (mirror; +https://github.com/note)" };
        if (this.cookies) {
            headers.cookie = this.cookies;
        }
        // Not `this.call`: a file is bytes on the wiki's own file path, not a JSON API answer.
        const response = await fetch(file.url, { headers });
        if (!response.ok) {
            throw new Error(`${file.url} answered ${response.status} ${response.statusText}`);
        }
        return new Uint8Array(await response.arrayBuffer());
    }

    async close(): Promise<void> {
        // Nothing to release: every call is a plain fetch, and the cookie jar dies with the instance.
    }
}

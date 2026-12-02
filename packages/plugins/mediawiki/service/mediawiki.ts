import { assertSameOrigin, escapeSnippet, readUpTo } from "@note/plugin-sdk-server";
import { pagesOf } from "./mediawiki/api.js";
import { MediaWikiSession } from "./mediawiki/session.js";
import {
    MAX_SCAN,
    type WikiCategoryMember,
    type WikiCategoryPageStub,
    type WikiCategoryStub,
    type WikiFileInfo,
    type WikiPageContent,
    type WikiPageStub,
    type WikiSearchHit,
    type WikiSiteSettings,
    type WikiSource
} from "./source.js";

/**
 * The MediaWiki action API, in the read-only slice the mirror needs.
 *
 * Two calls do the whole job. `generator=allpages` with `prop=revisions|info` returns pages' current
 * revision ids and no text, 500 at a time — that is both the listing a new site starts as and the
 * periodic update check. `titles=` with `rvslots=main` then fetches the wikitext of the few pages
 * somebody asked for, fifty at a time, which is the API's own batch limit for anonymous callers.
 *
 * **Anonymous by default, and signed in four ways** (ADR 0010). `auth: "none"` is the common case for
 * an internal wiki that lets its readers read, and it sends no cookie at all. The other three are
 * described on {@link WikiAuthMethod}; what they have in common is that the credential grants
 * *reading*, because there is nothing in this file that writes.
 *
 * **The API is found, not configured.** Somebody adding a wiki has its address in their browser's bar,
 * and that address is an article — `https://wiki.example.com/wiki/Main_Page` — whose relationship to
 * `api.php` is a wiki-by-wiki decision made years ago by whoever installed it. Asking for the script
 * path instead means asking a question most people cannot answer about a wiki they only read, so this
 * tries the handful of layouts that exist and remembers which one answered.
 */

/**
 * MediaWiki's own highlighted extract, as a snippet this product may render (ADR 0062).
 *
 * The wiki answers with HTML: the matched words in `<span class="searchmatch">`, and whatever else
 * its parser felt like emitting around them. `<mark>` is the only markup a snippet may carry — the
 * shell renders a snippet as markup in order to show the highlight — so this is a translation and a
 * boundary at once, and the boundary is the important half: **this is somebody else's HTML**.
 *
 * Three steps, in this order. The marks become bytes no wiki text can contain; every remaining tag
 * is dropped rather than trusted; what is left is escaped, so a page whose text contains `<script>`
 * arrives as the word. Only then do the marks come back.
 */
export function markedSnippet(html: string): string {
    const OPEN = "\u0001";
    const CLOSE = "\u0002";
    const marked = html
        .replaceAll(/<span class="searchmatch">/g, OPEN)
        .replaceAll(/<\/span>/g, CLOSE)
        // Anything else the wiki put in — a `<b>`, a stray `<div>`, an unclosed anything.
        .replaceAll(/<[^>]*>/g, "");
    // The entities the API escaped on the way out, undone before this escapes them again: without
    // this a page about `A&B` reads as `A&amp;B` in the result list.
    const text = marked
        .replaceAll("&quot;", '"')
        .replaceAll("&#039;", "'")
        .replaceAll("&#39;", "'")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&nbsp;", " ")
        .replaceAll("&amp;", "&");
    return escapeSnippet(text).replaceAll(OPEN, "<mark>").replaceAll(CLOSE, "</mark>");
}

/**
 * The largest picture this mirrors, and how many hops it will follow to reach one.
 *
 * 64 MiB is well past any illustration and well short of what a pass can hold in memory beside
 * everything else it is doing; a wiki's video of a lecture is not something a page needs a copy of.
 * The hop count is a browser's patience, for a wiki that serves its uploads through one or two
 * internal redirects — and a bound rather than "follow them all", because a redirect loop with an
 * authorisation header on it is a loop this service pays for.
 */
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_FILE_REDIRECTS = 5;

/**
 * The body, read in chunks and given up on the moment it passes `limit`.
 *
 * `arrayBuffer()` would hold whatever arrives, however much that is — a `content-length` is what the
 * server chose to say, not a promise, and a server that is hostile or merely wrong can send more. So
 * the bytes are counted as they come and the connection is dropped when the count passes the bound.
 */
async function readBounded(response: Response, limit: number, name: string): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    if (!reader) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > limit) {
            throw new Error(`${name} is larger than the ${limit} bytes this mirrors`);
        }
        return bytes;
    }
    const bytes = await readUpTo(reader, limit);
    if (!bytes) {
        throw new Error(`${name} is larger than the ${limit} bytes this mirrors`);
    }
    return bytes;
}

/** One MediaWiki site over its action API, signed in with the site's credentials when it has them. */
export class MediaWikiSource implements WikiSource {
    /** The wiki's `api.php`, the sign-in and the session it keeps: everything below asks through it. */
    private readonly session: MediaWikiSession;

    constructor(private readonly settings: WikiSiteSettings) {
        this.session = new MediaWikiSession(settings);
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
        await this.session.ensureLogin();
        const stubs: WikiPageStub[] = [];
        let cont: Record<string, string> = {};

        while (stubs.length < MAX_SCAN) {
            const response = await this.session.call({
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

    /**
     * The main page: its title from `siteinfo`, then that title resolved through `redirects` — a wiki
     * whose `MediaWiki:Mainpage` names `Main Page`, which redirects to `Portal:Start`, opens on the
     * portal, as the wiki itself does.
     */
    async mainPage(): Promise<WikiPageStub | undefined> {
        await this.session.ensureLogin();
        const info = await this.session.call({ action: "query", meta: "siteinfo", siprop: "general" });
        const title = info.query?.general?.mainpage;
        if (!title) {
            return undefined;
        }
        const response = await this.session.call({
            action: "query",
            titles: title,
            redirects: "1",
            prop: "revisions",
            rvprop: "ids|timestamp"
        });
        const page = pagesOf(response)[0];
        const revision = page?.revisions?.[0];
        if (!page || page.missing !== undefined || page.pageid === undefined || !page.title || !revision?.revid) {
            return undefined;
        }
        return {
            pageId: page.pageid,
            title: page.title,
            revisionId: revision.revid,
            editedAt: revision.timestamp ?? "",
            redirect: false
        };
    }

    /**
     * Every category the wiki files anything under, biggest first.
     *
     * `list=allcategories` rather than `allpages` in namespace 14, and the difference is the whole
     * feature: a category exists on a wiki the moment a page names it, and most wikis never get round
     * to writing the `Category:` page itself. Enumerating the *pages* would therefore mirror the
     * documented minority and silently drop the filing everybody actually uses.
     *
     * The walk is alphabetical and the sort is ours, exactly as in {@link listPages} and for the same
     * reason: MediaWiki offers no ordering here either, so a window taken off the front of the
     * alphabet would mean "every category up to Barometer". `acprop=size` is what makes a better one
     * affordable — one number per category, in the listing, which is also the update check.
     */
    async listCategories(limit: number): Promise<WikiCategoryStub[]> {
        if (limit <= 0) {
            return [];
        }
        await this.session.ensureLogin();
        const found: WikiCategoryStub[] = [];
        let cont: Record<string, string> = {};

        while (found.length < MAX_SCAN) {
            const response = await this.session.call({
                action: "query",
                list: "allcategories",
                aclimit: String(Math.min(MAX_SCAN - found.length, 500)),
                acprop: "size",
                ...cont
            });
            for (const row of response.query?.allcategories ?? []) {
                const name = row["*"];
                if (name) {
                    found.push({ name, size: row.size ?? 0 });
                }
            }
            if (!response.continue) {
                break;
            }
            cont = response.continue;
        }

        // Ties broken by name so the window is stable between passes — a window that reshuffles is a
        // tree that reshuffles, which is the same rule the page listing sorts by.
        found.sort((left, right) => right.size - left.size || left.name.localeCompare(right.name));
        return found.slice(0, limit);
    }

    /**
     * What one category holds: its pages and its subcategories.
     *
     * `cmtype` leaves files out. A wiki's uploads are mirrored once under the site's `Media` folder
     * and a category is a way of finding *pages*, so a category folder full of links to pictures
     * would describe the wiki wrongly and duplicate a listing that already exists.
     */
    async categoryMembers(name: string, limit: number): Promise<WikiCategoryMember[]> {
        await this.session.ensureLogin();
        const members: WikiCategoryMember[] = [];
        let cont: Record<string, string> = {};

        while (members.length < limit) {
            const response = await this.session.call({
                action: "query",
                list: "categorymembers",
                cmtitle: `Category:${name}`,
                cmlimit: String(Math.min(limit - members.length, 500)),
                cmtype: "page|subcat",
                cmprop: "ids|title|type",
                ...cont
            });
            for (const row of response.query?.categorymembers ?? []) {
                if (typeof row.pageid !== "number" || typeof row.title !== "string") {
                    continue;
                }
                members.push({ pageId: row.pageid, title: row.title, kind: row.type === "subcat" ? "subcat" : "page" });
            }
            if (!response.continue) {
                break;
            }
            cont = response.continue;
        }
        return members.slice(0, limit);
    }

    /**
     * The `Category:` pages that exist for these names, at the revision each is currently at.
     *
     * `titles=` with `prop=revisions` and **no `rvslots`**, which is the whole point: fifty categories
     * per request, ids and timestamps only, and a category nobody ever wrote a page for comes back
     * `missing` and is dropped. That is the same listing-then-fetch split `listPages` and
     * `fetchPages` are, moved to the one namespace that used to be mirrored as folders alone.
     *
     * The name is recovered by stripping the namespace the wiki answered with rather than the one
     * that was asked for: `Category:` is the canonical English name and a German wiki says
     * `Kategorie:`, so matching on the prefix that was sent would drop every row on a localised wiki.
     */
    async categoryPages(names: string[]): Promise<WikiCategoryPageStub[]> {
        if (names.length === 0) {
            return [];
        }
        await this.session.ensureLogin();
        const out: WikiCategoryPageStub[] = [];
        const pages = await this.session.queryPages(
            names.map((name) => `Category:${name}`),
            { prop: "revisions", rvprop: "ids|timestamp" }
        );
        for (const page of pages) {
            const revision = page.revisions?.[0];
            if (page.missing !== undefined || page.pageid === undefined || !page.title) {
                continue;
            }
            if (revision?.revid === undefined) {
                continue;
            }
            out.push({
                name: page.title.replace(/^[^:]*:/, ""),
                pageId: page.pageid,
                revisionId: revision.revid,
                editedAt: revision.timestamp ?? ""
            });
        }
        return out;
    }

    /**
     * What the wiki's own search finds (ADR 0062).
     *
     * One request for the whole site — `list=search` spans the namespace rather than the window this
     * mirror keeps — and the query goes through untouched, so `insource:` and `intitle:` work here
     * exactly as they do in the wiki's own search box.
     *
     * `srnamespace` is the site's own setting: a mirror that lists articles should not answer with
     * talk pages nobody asked to see, and MediaWiki defaults to article space alone.
     */
    async search(query: string, limit: number): Promise<WikiSearchHit[]> {
        await this.session.ensureLogin();
        const response = await this.session.call({
            action: "query",
            list: "search",
            srsearch: query,
            srlimit: String(limit),
            srnamespace: String(this.settings.namespace),
            srprop: "snippet|timestamp"
        });
        return (response.query?.search ?? [])
            .filter(
                (hit): hit is { pageid: number; title: string; snippet?: string; timestamp?: string } =>
                    typeof hit.pageid === "number" && typeof hit.title === "string"
            )
            .map((hit) => ({
                pageId: hit.pageid,
                title: hit.title,
                snippet: markedSnippet(hit.snippet ?? ""),
                editedAt: hit.timestamp ?? ""
            }));
    }

    /**
     * The current revision of named pages, without their text.
     *
     * `listPages` for one page instead of a namespace: same properties, same `prop=revisions|info`,
     * and the answer is a few hundred bytes whatever the page weighs. That is the point of it — a
     * reader opening a mirrored page asks this before deciding whether anything needs fetching, and
     * an open that finds nothing changed has cost one small request and no writes.
     *
     * `prop=info` for `redirect` for the same reason `listPages` asks for it: a page that has become
     * a signpost since it was mirrored must be recognisable without reading it.
     *
     * A title the wiki does not have comes back `missing` and is simply absent from the answer, which
     * is how a caller learns that a page was deleted or renamed upstream.
     */
    async pageStubs(titles: string[]): Promise<WikiPageStub[]> {
        if (titles.length === 0) {
            return [];
        }
        await this.session.ensureLogin();
        const out: WikiPageStub[] = [];
        // Fifty per request, the API's batch limit, exactly as `fetchPages` below.
        for (const page of await this.session.queryPages(titles, { prop: "revisions|info", rvprop: "ids|timestamp" })) {
            const revision = page.revisions?.[0];
            if (page.missing !== undefined || page.pageid === undefined || !page.title) {
                continue;
            }
            if (revision?.revid === undefined) {
                continue;
            }
            out.push({
                pageId: page.pageid,
                title: page.title,
                revisionId: revision.revid,
                editedAt: revision.timestamp ?? "",
                redirect: page.redirect !== undefined
            });
        }
        return out;
    }

    async fetchPages(titles: string[]): Promise<WikiPageContent[]> {
        await this.session.ensureLogin();
        const out: WikiPageContent[] = [];
        const pages = await this.session.queryPages(titles, {
            prop: "revisions",
            rvprop: "ids|timestamp|content",
            rvslots: "main"
        });
        for (const page of pages) {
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
        return out;
    }

    /**
     * The timestamp of a page's **first** revision — when somebody created it.
     *
     * `rvdir=newer` with `rvlimit=1` is the oldest revision, and both are why this is one title per
     * call: MediaWiki refuses `rvlimit` for a multi-title query, so there is no batched form of this
     * question. The mirror calls it once per page, ever.
     */
    async firstEditedAt(title: string): Promise<string | undefined> {
        await this.session.ensureLogin();
        const response = await this.session.call({
            action: "query",
            titles: title,
            prop: "revisions",
            rvprop: "timestamp",
            rvdir: "newer",
            rvlimit: "1"
        });
        const page = pagesOf(response)[0];
        return page?.revisions?.[0]?.timestamp;
    }

    /**
     * Where a page's pictures are, in one request for all of them.
     *
     * `iiprop=url|mime|sha1|size` and no `iiurlwidth`: the original is what gets mirrored, because a
     * thumbnail is MediaWiki's answer to MediaWiki's layout, and in here the file plugin decides how a
     * picture is shown — at whatever size the page it lands in needs it.
     */
    async listFiles(names: string[]): Promise<WikiFileInfo[]> {
        await this.session.ensureLogin();
        const out: WikiFileInfo[] = [];
        const pages = await this.session.queryPages(
            names.map((name) => `File:${name}`),
            { prop: "imageinfo", iiprop: "url|timestamp|mime|sha1|size" }
        );
        for (const page of pages) {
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
                uploadedAt: info.timestamp ?? "",
                ...(info.width && info.height ? { width: info.width, height: info.height } : {})
            });
        }
        return out;
    }

    async downloadFile(file: WikiFileInfo): Promise<Uint8Array> {
        await this.session.ensureLogin();
        // The same credential as every API call: a private wiki serves its uploads through the same
        // permission check as its pages, and a download with no session is an HTML login page with an
        // image's name on it.
        const headers = this.session.fileHeaders();
        // **A picture the wiki says is enormous is not fetched at all.** `imageinfo` gives the size
        // before anything is dialled, and a mirror pass that pulls a 3 GB video into memory to store it
        // is a pass that takes the service down with it. Past the ceiling the page keeps its link to
        // the wiki, which is what a picture that could not be mirrored has always drawn as.
        if (file.size > MAX_FILE_BYTES) {
            throw new Error(`${file.name} is ${file.size} bytes, past the ${MAX_FILE_BYTES} this mirrors`);
        }
        const endpoint = await this.session.endpoint();
        // **`file.url` came out of the wiki's API, not out of our configuration**, and this request
        // carries the wiki's credentials. A wiki that named `http://169.254.169.254/…` — because it is
        // hostile, or because somebody pointed a mirror at a server they control — would have this
        // service fetch it *and hand over the authorisation header on the way*. So the address is held
        // to the origin the endpoint was actually discovered at: a file lives on the wiki it belongs
        // to, and anywhere else is not a file.
        //
        // **Every hop is held to it, not only the first.** `fetch`'s own redirect following would undo
        // the check the moment the wiki answered `302` with an address of somebody else's — the exact
        // shape `safePublicFetch` walks by hand for a public address (ADR 0034). The rule here is
        // stricter than that one, because a wiki's uploads are on the wiki.
        let current = file.url;
        let response: Response | undefined;
        for (let hop = 0; hop <= MAX_FILE_REDIRECTS; hop += 1) {
            assertSameOrigin(current, endpoint);
            // Not `this.call`: a file is bytes on the wiki's own file path, not a JSON API answer.
            const hopped = await fetch(current, { headers, redirect: "manual" });
            const location = hopped.headers.get("location");
            if (hopped.status >= 300 && hopped.status < 400 && location) {
                current = new URL(location, current).toString();
                continue;
            }
            response = hopped;
            break;
        }
        if (!response) {
            throw new Error(`${file.url} redirects more than ${MAX_FILE_REDIRECTS} times`);
        }
        if (!response.ok) {
            throw new Error(`${current} answered ${response.status} ${response.statusText}`);
        }
        // What the server says it is about to send, before a byte of it is held. A server that says
        // nothing, or lies, is caught by the reader below counting what actually arrives.
        const declared = Number(response.headers.get("content-length") ?? "");
        if (Number.isFinite(declared) && declared > MAX_FILE_BYTES) {
            throw new Error(`${file.name} is ${declared} bytes, past the ${MAX_FILE_BYTES} this mirrors`);
        }
        return await readBounded(response, MAX_FILE_BYTES, file.name);
    }

    async close(): Promise<void> {
        // Nothing to release: every call is a plain fetch. The session is dropped rather than left in
        // a jar somebody could still reach, and the next pass signs in again.
        this.session.drop();
    }
}

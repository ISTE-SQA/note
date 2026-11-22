import { assertAllowedHost, assertSameOrigin, escapeSnippet } from "@note/plugin-sdk-server";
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
 * The MediaWiki action API, in the read-only slice §7.8 needs.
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

interface ApiRevision {
    revid?: number;
    timestamp?: string;
    slots?: { main?: { "*"?: string } };
}

interface ApiImageInfo {
    url?: string;
    timestamp?: string;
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
        search?: { pageid?: number; title?: string; snippet?: string; timestamp?: string }[];
        allcategories?: { "*"?: string; size?: number }[];
        categorymembers?: { pageid?: number; title?: string; type?: string }[];
        redirects?: { from: string; to: string }[];
        general?: { mainpage?: string };
        tokens?: { logintoken?: string };
        userinfo?: { id?: number; name?: string };
    };
    error?: { code?: string; info?: string };
    login?: { result?: string; reason?: string; lgusername?: string };
    clientlogin?: {
        status?: string;
        message?: string;
        messagecode?: string;
        username?: string;
        redirecttarget?: string;
    };
    continue?: Record<string, string>;
}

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

/** An API error that kept its code, so a caller can tell "wrong password" from "session expired". */
class ApiError extends Error {
    constructor(
        readonly code: string,
        message: string
    ) {
        super(message);
        this.name = "ApiError";
    }
}

/**
 * The `api.php` addresses worth trying for a wiki somebody has pasted the address of, best first.
 *
 * MediaWiki separates the *article* path from the *script* path, and every wiki chooses differently:
 * `/wiki/Page` with `/api.php` beside it is the layout Wikipedia made standard, `/wiki/Page` with
 * `/w/api.php` is the other common one, and a wiki installed in a subdirectory has both under it. The
 * address in somebody's browser is an article, so the script path is derived from it rather than
 * asked for: every ancestor directory of what was pasted, then the two conventional subdirectories.
 *
 * Exported for its tests: this is the part where being wrong is silent — a wrong candidate answers
 * `200` with a *page* saying the request was odd, which is why {@link looksLikeApi} judges the body
 * and not the status.
 */
export function apiCandidates(raw: string): string[] {
    const text = raw.trim();
    let parsed: URL;
    try {
        parsed = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
        return [];
    }

    const out: string[] = [];
    const add = (path: string): void => {
        const url = `${parsed.origin}${path}/api.php`.replace(/\/{2,}api\.php$/, "/api.php");
        if (!out.includes(url)) {
            out.push(url);
        }
    };

    const segments = parsed.pathname.split("/").filter(Boolean);
    // `api.php` itself, `index.php`, and `Special:UserLogin` are pages and scripts, not directories.
    if (segments.length > 0) {
        const last = segments[segments.length - 1];
        if (last.includes(".") || last.includes(":")) {
            segments.pop();
        }
    }
    // The address as given, then upwards: a wiki under `/intranet/wiki/` is reached from a link to a
    // page inside it, and so is one at the root.
    for (let depth = segments.length; depth >= 0; depth -= 1) {
        add(`/${segments.slice(0, depth).join("/")}`);
    }
    add("/w");
    add("/mediawiki");
    return out;
}

/**
 * Whether a body is the API answering, rather than the wiki's own 404 or login page.
 *
 * `error` counts, and has to: a wiki that requires signing in answers `readapidenied` here, which is
 * the correct endpoint refusing the request, and rejecting it would send discovery on to a path that
 * does not exist.
 */
function looksLikeApi(data: unknown): boolean {
    if (typeof data !== "object" || data === null) {
        return false;
    }
    const keys = ["query", "error", "batchcomplete", "warnings", "login", "clientlogin", "paraminfo"];
    return keys.some((key) => key in (data as Record<string, unknown>));
}

/**
 * Where each wiki's API turned out to be, kept for the life of the process.
 *
 * The mirror builds a fresh source for every pass, and discovery is up to four requests: without this
 * a wiki whose API is not at the first candidate would pay for finding it again every five minutes,
 * for ever.
 */
const resolvedEndpoints = new Map<string, string>();

/**
 * `MEDIAWIKI_ALLOWED_HOSTS` — the wikis this instance may reach, comma-separated, a leading `.`
 * meaning "and its subdomains". Empty allows any host, which is the default and what a development
 * checkout needs. See {@link assertAllowedHost} for why this is a list rather than an address rule.
 */
const allowedHosts = (process.env.MEDIAWIKI_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

/** MediaWiki asks callers to say who they are, and a wiki that rate-limits by agent counts on it. */
const USER_AGENT = "Note/0.1 (mirror; +https://github.com/note)";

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
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        total += value.byteLength;
        if (total > limit) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`${name} is larger than the ${limit} bytes this mirrors`);
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.byteLength;
    }
    return bytes;
}
/** Which half of the credential to name in "you did not give me one". */
function credentialWord(settings: WikiSiteSettings): string {
    return settings.username ? "password" : "username";
}

/** MediaWiki answers `pages` as a map keyed by page id on older wikis and an array on newer ones. */
function pagesOf(response: ApiResponse): ApiPage[] {
    const pages = response.query?.pages;
    if (!pages) {
        return [];
    }
    return Array.isArray(pages) ? pages : Object.values(pages);
}

/** One MediaWiki site over its action API, signed in with the site's credentials when it has them. */
export class MediaWikiSource implements WikiSource {
    /** Session cookies. Only ever set by a method that has a session — `botPassword` and `password`. */
    private cookies = "";
    private signedIn = false;
    /** Set while the sign-in itself is in flight, so its own calls do not assert a session it is creating. */
    private signingIn = false;
    private endpointUrl: string | undefined;

    constructor(private readonly settings: WikiSiteSettings) {}

    /**
     * The wiki's `api.php`, found once and remembered.
     *
     * The candidates are tried in order and the first one that answers *like the API* wins — see
     * {@link looksLikeApi}, which is the whole reason this is not a loop over status codes. A wiki
     * where none of them answer is a configuration error worth naming precisely, so the failure lists
     * what was tried rather than reporting the last 404.
     */
    private async endpoint(): Promise<string> {
        if (this.endpointUrl) {
            return this.endpointUrl;
        }
        const remembered = resolvedEndpoints.get(this.settings.url);
        if (remembered) {
            this.endpointUrl = remembered;
            return remembered;
        }

        // The wiki's address comes from a container's configuration, which means any approved account
        // chose it. Mirroring an *internal* wiki is the normal case, so refusing private addresses
        // here would refuse the feature — the operator's allowlist is the control that fits, and an
        // empty one keeps every existing deployment working exactly as it did.
        assertAllowedHost(this.settings.url, allowedHosts);

        const candidates = apiCandidates(this.settings.url);
        if (candidates.length === 0) {
            throw new Error(`${this.settings.url} is not an address`);
        }
        for (const candidate of candidates) {
            try {
                const response = await fetch(`${candidate}?action=query&meta=siteinfo&format=json&formatversion=1`, {
                    headers: { "user-agent": USER_AGENT },
                    signal: AbortSignal.timeout(20_000)
                });
                if (!response.ok) {
                    continue;
                }
                if (looksLikeApi(await response.json().catch(() => undefined))) {
                    resolvedEndpoints.set(this.settings.url, candidate);
                    this.endpointUrl = candidate;
                    return candidate;
                }
            } catch {
                // Unreachable, not JSON, or timed out. The next candidate is the useful response.
            }
        }
        throw new Error(`no MediaWiki API answered at ${this.settings.url} (tried ${candidates.join(", ")})`);
    }

    /**
     * One API call, with the session recovered underneath it.
     *
     * `assert=user` goes on every request made while signed in, and it is the reason a dropped session
     * is a *reported* failure instead of an empty wiki: without it MediaWiki answers a logged-out
     * request by telling you about the pages an anonymous reader can see, which on a private wiki is
     * none of them — and a mirror would take that for "every page was deleted". With it the wiki says
     * `assertuserfailed`, which is a thing this can act on: sign in again and repeat the call, once.
     */
    private async call(params: Record<string, string>, method: "GET" | "POST" = "GET"): Promise<ApiResponse> {
        try {
            return await this.send(params, method);
        } catch (error) {
            const code = error instanceof ApiError ? error.code : "";
            if (code !== "assertuserfailed" && code !== "readapidenied") {
                throw error;
            }
            if (this.settings.auth === "none") {
                // Not a lost session — there was never one. This is the wiki this plugin is most
                // likely to be pointed at getting the answer it always gives to strangers.
                throw new Error(
                    "this wiki does not let anonymous readers read it. Make a bot password at " +
                        "Special:BotPasswords on the wiki, grant it Basic rights, and set this site's " +
                        "sign-in to Bot password.",
                    { cause: error }
                );
            }
            if (!this.signedIn || this.signingIn) {
                throw error;
            }
            // The cookie outlived the session behind it. Everything the jar holds is now about a
            // session that no longer exists, so it goes with the flag.
            this.signedIn = false;
            this.cookies = "";
            await this.ensureLogin();
            try {
                return await this.send(params, method);
            } catch (again) {
                const repeated = again instanceof ApiError ? again.code : "";
                if (repeated !== "assertuserfailed" && repeated !== "readapidenied") {
                    throw again;
                }
                // Signing in appeared to work and the very next request was anonymous again. For a
                // bearer token that is what a revoked or mistyped one looks like — there is no login
                // step to fail — so this is where it gets said.
                throw new Error(
                    this.settings.auth === "oauth2"
                        ? "the wiki did not accept the access token"
                        : `the wiki signed ${this.settings.username} in and then treated the next request as anonymous`,
                    { cause: again }
                );
            }
        }
    }

    private async send(params: Record<string, string>, method: "GET" | "POST"): Promise<ApiResponse> {
        const query = new URLSearchParams({
            format: "json",
            formatversion: "1",
            ...(this.signedIn && !this.signingIn ? { assert: "user" } : {}),
            ...params
        });
        const headers: Record<string, string> = {
            // MediaWiki asks callers to identify themselves, and a wiki that rate-limits by agent
            // will otherwise treat this like a scraper.
            "user-agent": USER_AGENT,
            ...this.authHeaders()
        };
        if (this.cookies) {
            headers.cookie = this.cookies;
        }

        let url = await this.endpoint();
        let body: string | undefined;
        if (method === "POST") {
            headers["content-type"] = "application/x-www-form-urlencoded";
            body = query.toString();
        } else {
            url = `${url}?${query.toString()}`;
        }

        const response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(60_000) });
        if (!response.ok) {
            throw new Error(`${this.settings.url} answered ${response.status} ${response.statusText}`);
        }
        this.keepCookies(response);

        const data = (await response.json()) as ApiResponse;
        if (data.error) {
            throw new ApiError(
                data.error.code ?? "error",
                `${data.error.code ?? "error"}: ${data.error.info ?? "the wiki refused the request"}`
            );
        }
        return data;
    }

    /** The bearer token, for the one method that authenticates per request rather than per session. */
    private authHeaders(): Record<string, string> {
        return this.settings.auth === "oauth2" && this.settings.token
            ? { authorization: `Bearer ${this.settings.token}` }
            : {};
    }

    private keepCookies(response: Response): void {
        const setCookie = response.headers.getSetCookie?.() ?? [];
        if (setCookie.length === 0) {
            return;
        }
        const jar = new Map(this.cookies ? this.cookies.split("; ").map((c) => [c.split("=")[0], c]) : []);
        for (const cookie of setCookie) {
            const pair = cookie.split(";")[0];
            jar.set(pair.split("=")[0], pair);
        }
        this.cookies = [...jar.values()].join("; ");
    }

    /**
     * Signs in, by whichever of the four ways this site was told to use (ADR 0010).
     *
     * Called at the top of every public method rather than once in the constructor, because a
     * constructor cannot fail usefully and because the session can go away underneath us — see the
     * retry in {@link call}, which comes back through here.
     */
    private async ensureLogin(): Promise<void> {
        if (this.signedIn || this.settings.auth === "none") {
            return;
        }
        if (this.settings.auth === "oauth2") {
            if (!this.settings.token) {
                throw new Error("this wiki is set to sign in with an access token and none is stored");
            }
            // Nothing to negotiate: the header goes on every request. Marked signed in so that
            // `assert=user` goes on them too, which is what catches a token that has been revoked.
            this.signedIn = true;
            return;
        }
        if (!this.settings.username || !this.settings.password) {
            throw new Error(
                `this wiki is set to sign in as a user and its ${credentialWord(this.settings)} is missing`
            );
        }

        this.signingIn = true;
        try {
            const token = await this.loginToken();
            if (this.settings.auth === "botPassword") {
                await this.loginWithBotPassword(token);
            } else {
                await this.loginWithPassword(token);
            }
            this.signedIn = true;
        } finally {
            this.signingIn = false;
        }
    }

    private async loginToken(): Promise<string> {
        const response = await this.call({ action: "query", meta: "tokens", type: "login" });
        const token = response.query?.tokens?.logintoken;
        if (!token) {
            throw new Error("the wiki did not issue a login token");
        }
        return token;
    }

    /**
     * `action=login`, which is deprecated for everything **except** this and is the only way in on a
     * wiki behind single sign-on.
     *
     * MediaWiki checks a bot password against its own table before the login form's owner ever sees
     * the attempt, so a wiki whose humans authenticate through Shibboleth, OIDC or LDAP still accepts
     * one — measured against `wiki.example.org`, where `action=clientlogin` answers a
     * username and password with a redirect to the university's provider and this answers normally.
     *
     * The name is the whole `Ada@note` the wiki printed, not the account with the suffix left off:
     * without the suffix the attempt is an ordinary login and fails on exactly the wikis this is for.
     */
    private async loginWithBotPassword(token: string): Promise<void> {
        const login = await this.call(
            {
                action: "login",
                lgname: this.settings.username,
                lgpassword: this.settings.password,
                lgtoken: token
            },
            "POST"
        );
        if (login.login?.result === "Success") {
            return;
        }
        const reason = login.login?.reason ?? login.login?.result ?? "the wiki did not say why";
        const hint = this.settings.username.includes("@")
            ? ""
            : ` The username has no "@" in it, so the wiki read it as an ordinary account — a bot password is used as ${this.settings.username}@<the name you gave it>.`;
        throw new Error(`the wiki refused the bot password for ${this.settings.username}: ${reason}${hint}`);
    }

    /**
     * `action=clientlogin`: an ordinary account, on a wiki that still keeps its own passwords.
     *
     * `loginreturnurl` is required and is where a browser *would* be sent back to. Nothing is ever
     * sent there — a `REDIRECT` here means the wiki wants a human at a browser, which is a thing a
     * mirror cannot be, and the useful thing to do with that answer is say so in the words of the fix
     * rather than retry it.
     */
    private async loginWithPassword(token: string): Promise<void> {
        const login = await this.call(
            {
                action: "clientlogin",
                loginreturnurl: `${this.settings.url}/`,
                username: this.settings.username,
                password: this.settings.password,
                logintoken: token
            },
            "POST"
        );
        const status = login.clientlogin?.status;
        if (status === "PASS") {
            return;
        }
        if (status === "REDIRECT" || status === "UI") {
            throw new Error(
                "this wiki does not accept a password from a program — it signs people in through its " +
                    "own provider. Make a bot password at Special:BotPasswords on the wiki and set this " +
                    "site's sign-in to Bot password."
            );
        }
        // MediaWiki's own messages end in a full stop and the advice below starts a sentence.
        // MediaWiki's own messages wrap across lines and end in a full stop; the advice below starts a
        // sentence, and all of this ends up on one line of a log or a toast.
        const said = (login.clientlogin?.message ?? status ?? "the wiki did not say why")
            .replace(/\s+/g, " ")
            .replace(/\.\s*$/, "");
        throw new Error(
            `the wiki refused the login for ${this.settings.username}: ${said}${await this.passwordAdvice()}`
        );
    }

    /**
     * Whether the wiki has local passwords at all, asked only once a login has already failed.
     *
     * A wiki behind single sign-on does not answer a wrong password differently from a right one —
     * measured against `wiki.example.org`, which says "the supplied credentials could
     * not be authenticated" to a password it was never going to check. Somebody reading that will
     * retype their password, correctly, for as long as they have patience. The wiki *does* say which
     * login methods it has, so the failure path asks and turns "wrong password" into the real reason.
     */
    private async passwordAdvice(): Promise<string> {
        const info = (await this.call({
            action: "query",
            meta: "authmanagerinfo",
            amirequestsfor: "login"
        }).catch(() => undefined)) as { query?: { authmanagerinfo?: { requests?: { id?: string }[] } } } | undefined;
        const requests = info?.query?.authmanagerinfo?.requests;
        if (!requests || requests.some((request) => (request.id ?? "").includes("PasswordAuthenticationRequest"))) {
            return "";
        }
        return (
            ". This wiki has no password of its own to check — it signs people in through its own " +
            "provider. Make a bot password at Special:BotPasswords on the wiki and set this site's " +
            "sign-in to Bot password."
        );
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

    /**
     * The main page: its title from `siteinfo`, then that title resolved through `redirects` — a wiki
     * whose `MediaWiki:Mainpage` names `Main Page`, which redirects to `Portal:Start`, opens on the
     * portal, as the wiki itself does.
     */
    async mainPage(): Promise<WikiPageStub | undefined> {
        await this.ensureLogin();
        const info = await this.call({ action: "query", meta: "siteinfo", siprop: "general" });
        const title = info.query?.general?.mainpage;
        if (!title) {
            return undefined;
        }
        const response = await this.call({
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
        await this.ensureLogin();
        const found: WikiCategoryStub[] = [];
        let cont: Record<string, string> = {};

        while (found.length < MAX_SCAN) {
            const response = await this.call({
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
        await this.ensureLogin();
        const members: WikiCategoryMember[] = [];
        let cont: Record<string, string> = {};

        while (members.length < limit) {
            const response = await this.call({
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
        await this.ensureLogin();
        const out: WikiCategoryPageStub[] = [];
        for (let start = 0; start < names.length; start += 50) {
            const batch = names.slice(start, start + 50);
            const response = await this.call({
                action: "query",
                titles: batch.map((name) => `Category:${name}`).join("|"),
                prop: "revisions",
                rvprop: "ids|timestamp"
            });
            for (const page of pagesOf(response)) {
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
        await this.ensureLogin();
        const response = await this.call({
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
        await this.ensureLogin();
        const out: WikiPageStub[] = [];
        // Fifty per request, the API's batch limit, exactly as `fetchPages` below.
        for (let start = 0; start < titles.length; start += 50) {
            const batch = titles.slice(start, start + 50);
            const response = await this.call({
                action: "query",
                titles: batch.join("|"),
                prop: "revisions|info",
                rvprop: "ids|timestamp"
            });
            for (const page of pagesOf(response)) {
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
        }
        return out;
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
     * The timestamp of a page's **first** revision — when somebody created it.
     *
     * `rvdir=newer` with `rvlimit=1` is the oldest revision, and both are why this is one title per
     * call: MediaWiki refuses `rvlimit` for a multi-title query, so there is no batched form of this
     * question. The mirror calls it once per page, ever.
     */
    async firstEditedAt(title: string): Promise<string | undefined> {
        await this.ensureLogin();
        const response = await this.call({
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
        await this.ensureLogin();
        const out: WikiFileInfo[] = [];
        for (let start = 0; start < names.length; start += 50) {
            const batch = names.slice(start, start + 50);
            const response = await this.call({
                action: "query",
                titles: batch.map((name) => `File:${name}`).join("|"),
                prop: "imageinfo",
                iiprop: "url|timestamp|mime|sha1|size"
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
                    uploadedAt: info.timestamp ?? "",
                    ...(info.width && info.height ? { width: info.width, height: info.height } : {})
                });
            }
        }
        return out;
    }

    async downloadFile(file: WikiFileInfo): Promise<Uint8Array> {
        await this.ensureLogin();
        // The same credential as every API call: a private wiki serves its uploads through the same
        // permission check as its pages, and a download with no session is an HTML login page with an
        // image's name on it.
        const headers: Record<string, string> = { "user-agent": USER_AGENT, ...this.authHeaders() };
        if (this.cookies) {
            headers.cookie = this.cookies;
        }
        // **A picture the wiki says is enormous is not fetched at all.** `imageinfo` gives the size
        // before anything is dialled, and a mirror pass that pulls a 3 GB video into memory to store it
        // is a pass that takes the service down with it. Past the ceiling the page keeps its link to
        // the wiki, which is what a picture that could not be mirrored has always drawn as.
        if (file.size > MAX_FILE_BYTES) {
            throw new Error(`${file.name} is ${file.size} bytes, past the ${MAX_FILE_BYTES} this mirrors`);
        }
        const endpoint = await this.endpoint();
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
        this.cookies = "";
        this.signedIn = false;
    }
}

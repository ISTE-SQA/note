import { assertAllowedHost } from "@note/plugin-sdk-server";
import { pagesOf, type ApiPage, type ApiResponse } from "./api.js";
import type { WikiSiteSettings } from "../source.js";

/**
 * Talking to one wiki's `api.php`: finding it, signing in by whichever of the four ways the site was
 * told to use (ADR 0010), and one call with the session recovered underneath it.
 *
 * A module of its own because it is the transport under every question `MediaWikiSource` asks, and
 * owns the only state a source has — the cookies, whether it is signed in, where the API turned out
 * to be. Nothing in it knows what a page or a category is.
 */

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

/** Which half of the credential to name in "you did not give me one". */
function credentialWord(settings: WikiSiteSettings): string {
    return settings.username ? "password" : "username";
}

/** The session with one wiki: its endpoint, its credential and the cookies the wiki handed back. */
export class MediaWikiSession {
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
    async endpoint(): Promise<string> {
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
                // A body that is not JSON is not the API, and the next candidate is asked.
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
     * The pages the wiki answers for `titles` under the query `params`, asked fifty titles at a time,
     * in order.
     */
    async queryPages(titles: string[], params: Record<string, string>): Promise<ApiPage[]> {
        const pages: ApiPage[] = [];
        // Fifty is the API's batch limit for anonymous callers; asking for more is an error, not a
        // truncation, so the batching is not optional.
        for (let start = 0; start < titles.length; start += 50) {
            const batch = titles.slice(start, start + 50);
            const response = await this.call({ action: "query", titles: batch.join("|"), ...params });
            pages.push(...pagesOf(response));
        }
        return pages;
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
    async call(params: Record<string, string>, method: "GET" | "POST" = "GET"): Promise<ApiResponse> {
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
    async ensureLogin(): Promise<void> {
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
        // An optional probe: a wiki that does not answer it gets no advice, and the login error stands.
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
     * The headers a request outside the JSON API carries — a file download — so it is made with the
     * same credential as every call: the user agent, the bearer token and the session cookies.
     */
    fileHeaders(): Record<string, string> {
        const headers: Record<string, string> = { "user-agent": USER_AGENT, ...this.authHeaders() };
        if (this.cookies) {
            headers.cookie = this.cookies;
        }
        return headers;
    }

    /** Forgets the session — cookies and signed-in state — so the next call signs in again. */
    drop(): void {
        this.cookies = "";
        this.signedIn = false;
    }
}

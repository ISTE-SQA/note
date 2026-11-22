import { MediaWikiSource } from "../service/mediawiki.js";
import { apiCandidates } from "../service/mediawiki/session.js";
import { MAX_SCAN, readSettings } from "../service/source.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Signing in to a wiki (ADR 0010), against a fake `api.php`.
 *
 * The properties worth holding are the ones that were expensive to learn from the real thing: that
 * the API is *found* rather than configured, that a wiki with no local passwords is told about
 * itself instead of being retried, that a dropped session is noticed at all, and that a site
 * configured before any of this existed still behaves exactly as it used to.
 */

interface Call {
    url: string;
    params: URLSearchParams;
}

/** A wiki whose `api.php` is wherever `endpoint` says, answering from a handler per action. */
function fakeWiki(options: {
    endpoint: string;
    handle: (params: URLSearchParams, calls: Call[]) => unknown;
    /** What every other path answers: a wiki's own "this is not the API" page. */
}): { calls: Call[]; fetch: typeof fetch } {
    const calls: Call[] = [];
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const params =
            init?.method === "POST" ? new URLSearchParams(String(init.body)) : new URLSearchParams(url.search.slice(1));
        const path = `${url.origin}${url.pathname}`;
        if (path !== options.endpoint) {
            // What a wiki answers on a path that is not its API: its skin, with a status of 200.
            return new Response("<!DOCTYPE html><html><title>Login required</title></html>", {
                status: 200,
                headers: { "content-type": "text/html" }
            });
        }
        calls.push({ url: path, params });
        return new Response(JSON.stringify(options.handle(params, calls)), {
            status: 200,
            headers: { "content-type": "application/json" }
        });
    }) as unknown as typeof fetch;
    return { calls, fetch: fetcher };
}

const listing = {
    query: { pages: [{ pageid: 1, title: "Onboarding", revisions: [{ revid: 7, timestamp: "2026-01-01T00:00:00Z" }] }] }
};

function source(config: Record<string, unknown>, secrets: Record<string, string> = {}): MediaWikiSource {
    return new MediaWikiSource(readSettings({ url: "https://wiki.example.com/wiki/Main_Page", ...config }, secrets));
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("finding the API", () => {
    it("derives candidates from a page's address, then the conventional layouts", () => {
        expect(apiCandidates("https://wiki.example.com/wiki/Special:UserLogin")).toEqual([
            "https://wiki.example.com/wiki/api.php",
            "https://wiki.example.com/api.php",
            "https://wiki.example.com/w/api.php",
            "https://wiki.example.com/mediawiki/api.php"
        ]);
    });

    it("keeps a subdirectory install's own path and everything above it", () => {
        expect(apiCandidates("https://example.com/intranet/wiki/index.php")).toEqual([
            "https://example.com/intranet/wiki/api.php",
            "https://example.com/intranet/api.php",
            "https://example.com/api.php",
            "https://example.com/w/api.php",
            "https://example.com/mediawiki/api.php"
        ]);
    });

    it("assumes https for an address pasted without one, and answers nothing for a non-address", () => {
        expect(apiCandidates("wiki.example.com")[0]).toBe("https://wiki.example.com/api.php");
        expect(apiCandidates("not a url")).toEqual([]);
    });

    /**
     * The measured case: `/wiki/api.php` answers `200` with the wiki's *skin*, because MediaWiki
     * serves its article path for anything under it. A discovery that judged status codes would stop
     * there and report the wiki as broken.
     */
    it("walks past a path that answers 200 with a page instead of the API", async () => {
        const wiki = fakeWiki({ endpoint: "https://wiki.example.com/api.php", handle: () => listing });
        vi.stubGlobal("fetch", wiki.fetch);

        const pages = await source({ auth: "none" }).listPages(0, 10);
        expect(pages.map((page) => page.title)).toEqual(["Onboarding"]);
    });
});

describe("signing in", () => {
    it("sends no credential and no session assertion when the method is none", async () => {
        const wiki = fakeWiki({ endpoint: "https://wiki.example.com/api.php", handle: () => listing });
        vi.stubGlobal("fetch", wiki.fetch);

        await source({ auth: "none" }).listPages(0, 10);
        expect(wiki.calls.every((call) => call.params.get("assert") === null)).toBe(true);
        expect(wiki.calls.some((call) => call.params.get("action") === "login")).toBe(false);
    });

    it("uses the old action=login for a bot password, and asserts the session afterwards", async () => {
        const wiki = fakeWiki({
            endpoint: "https://wiki.example.com/api.php",
            handle: (params) => {
                if (params.get("meta") === "tokens") {
                    return { query: { tokens: { logintoken: "t0ken" } } };
                }
                if (params.get("action") === "login") {
                    return { login: { result: "Success", lgusername: "Ada" } };
                }
                return listing;
            }
        });
        vi.stubGlobal("fetch", wiki.fetch);

        await source({ auth: "botPassword", username: "Ada@note" }, { password: "secret" }).listPages(0, 10);

        const login = wiki.calls.find((call) => call.params.get("action") === "login");
        expect(login?.params.get("lgname")).toBe("Ada@note");
        expect(login?.params.get("lgtoken")).toBe("t0ken");
        // The listing is the only call after the login, and it is the one that must assert.
        expect(wiki.calls.at(-1)?.params.get("assert")).toBe("user");
    });

    it("uses clientlogin for an account password", async () => {
        const wiki = fakeWiki({
            endpoint: "https://wiki.example.com/api.php",
            handle: (params) => {
                if (params.get("meta") === "tokens") {
                    return { query: { tokens: { logintoken: "t0ken" } } };
                }
                if (params.get("action") === "clientlogin") {
                    return { clientlogin: { status: "PASS", username: "Ada" } };
                }
                return listing;
            }
        });
        vi.stubGlobal("fetch", wiki.fetch);

        await source({ auth: "password", username: "Ada" }, { password: "secret" }).listPages(0, 10);
        expect(wiki.calls.some((call) => call.params.get("action") === "clientlogin")).toBe(true);
    });

    it("sends an access token as a bearer header and never logs in", async () => {
        let authorization: string | null = null;
        const wiki = fakeWiki({ endpoint: "https://wiki.example.com/api.php", handle: () => listing });
        const spy = (async (input: string | URL, init?: RequestInit) => {
            const header = new Headers(init?.headers);
            authorization ??= header.get("authorization");
            return wiki.fetch(input as string, init);
        }) as unknown as typeof fetch;
        vi.stubGlobal("fetch", spy);

        await source({ auth: "oauth2" }, { token: "abc123" }).listPages(0, 10);
        expect(authorization).toBe("Bearer abc123");
        expect(wiki.calls.some((call) => call.params.get("action") === "login")).toBe(false);
    });
});

describe("when the wiki says no", () => {
    it("tells an anonymous reader of a private wiki what to do about it", async () => {
        const wiki = fakeWiki({
            endpoint: "https://wiki.example.com/api.php",
            handle: () => ({ error: { code: "readapidenied", info: "You need read permission." } })
        });
        vi.stubGlobal("fetch", wiki.fetch);

        await expect(source({ auth: "none" }).listPages(0, 10)).rejects.toThrow(/Special:BotPasswords/);
    });

    /**
     * A wiki behind single sign-on answers a password it never checked with "could not be
     * authenticated", which reads as a typo. It does say which login methods it has, so a failed
     * login asks — and the answer is the difference between retyping a password forever and going to
     * make a bot password.
     */
    it("explains that a wiki with no local passwords will never accept one", async () => {
        const wiki = fakeWiki({
            endpoint: "https://wiki.example.com/api.php",
            handle: (params) => {
                if (params.get("meta") === "tokens") {
                    return { query: { tokens: { logintoken: "t0ken" } } };
                }
                if (params.get("meta") === "authmanagerinfo") {
                    return {
                        query: {
                            authmanagerinfo: {
                                requests: [{ id: "MediaWiki\\Extension\\PluggableAuth\\BeginAuthenticationRequest" }]
                            }
                        }
                    };
                }
                return {
                    clientlogin: { status: "FAIL", message: "The supplied credentials could not be authenticated." }
                };
            }
        });
        vi.stubGlobal("fetch", wiki.fetch);

        await expect(source({ auth: "password", username: "Ada" }, { password: "x" }).listPages(0, 10)).rejects.toThrow(
            /no password of its own/
        );
    });

    it("names the missing half of a bot password rather than the wiki's generic refusal", async () => {
        const wiki = fakeWiki({
            endpoint: "https://wiki.example.com/api.php",
            handle: (params) => {
                if (params.get("meta") === "tokens") {
                    return { query: { tokens: { logintoken: "t0ken" } } };
                }
                return { login: { result: "Failed", reason: "The supplied credentials could not be authenticated." } };
            }
        });
        vi.stubGlobal("fetch", wiki.fetch);

        await expect(
            source({ auth: "botPassword", username: "Ada" }, { password: "x" }).listPages(0, 10)
        ).rejects.toThrow(/has no "@" in it/);
    });

    it("signs in again when the session has gone, rather than reporting an empty wiki", async () => {
        let sessions = 0;
        let asserted = 0;
        const wiki = fakeWiki({
            endpoint: "https://wiki.example.com/api.php",
            handle: (params) => {
                if (params.get("meta") === "tokens") {
                    return { query: { tokens: { logintoken: "t0ken" } } };
                }
                if (params.get("action") === "login") {
                    sessions += 1;
                    return { login: { result: "Success" } };
                }
                asserted += 1;
                // The first listing after the first login finds the session gone.
                return asserted === 1
                    ? { error: { code: "assertuserfailed", info: "You are no longer logged in." } }
                    : listing;
            }
        });
        vi.stubGlobal("fetch", wiki.fetch);

        const pages = await source({ auth: "botPassword", username: "Ada@note" }, { password: "x" }).listPages(0, 10);
        expect(pages.map((page) => page.title)).toEqual(["Onboarding"]);
        expect(sessions).toBe(2);
    });
});

describe("a site configured before sign-in was a question", () => {
    it("keeps behaving as it did: a stored credential means a bot password, and none means anonymous", () => {
        expect(readSettings({ url: "https://w.example.com", username: "Ada@note" }, { password: "x" }).auth).toBe(
            "botPassword"
        );
        expect(readSettings({ url: "https://w.example.com" }, {}).auth).toBe("none");
        // An explicit choice always wins over the guess, including the choice to sign in as nobody.
        expect(
            readSettings({ url: "https://w.example.com", auth: "none", username: "Ada" }, { password: "x" }).auth
        ).toBe("none");
    });
});

/**
 * "All", which the configure dialog stores as `null` (`x-note-unlimited`).
 *
 * The distinction that matters is `null` against *absent*: absent is a site added before the field
 * existed and its answer is the default, and reading the two the same way is how All would silently
 * become 200 again.
 */
describe("a window that says All", () => {
    const site = { url: "https://w.example.com" };

    it("mirrors as much as a pass can reach", () => {
        const settings = readSettings({ ...site, pages: null, categories: null }, {});
        expect(settings.pages).toBe(MAX_SCAN);
        expect(settings.categories).toBe(MAX_SCAN);
    });

    it("is not the same as leaving the field out, which is the default", () => {
        const settings = readSettings(site, {});
        expect(settings.pages).toBe(200);
        expect(settings.categories).toBe(100);
    });

    it("still clamps a number, and 0 categories still means none", () => {
        expect(readSettings({ ...site, pages: 90000 }, {}).pages).toBe(MAX_SCAN);
        expect(readSettings({ ...site, pages: 0 }, {}).pages).toBe(1);
        expect(readSettings({ ...site, categories: 0 }, {}).categories).toBe(0);
    });
});

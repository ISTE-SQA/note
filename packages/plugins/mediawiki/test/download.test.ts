import { MediaWikiSource } from "../service/mediawiki.js";
import { readSettings } from "../service/source.js";
import type { WikiFileInfo } from "../service/source.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Fetching a picture the wiki named.
 *
 * `imageinfo`'s `url` is the wiki's answer rather than our configuration, and this request carries the
 * wiki's credentials, so where it may lead and how much it may weigh are the two questions (security
 * review 2026-09-17, L20). The origin check was there and stopped at the first hop; the size was not
 * checked at all.
 */

const endpoint = "https://wiki.example.com/api.php";

function fileInfo(overrides: Partial<WikiFileInfo> = {}): WikiFileInfo {
    return {
        name: "Logo.png",
        url: "https://wiki.example.com/images/Logo.png",
        contentType: "image/png",
        sha1: "abc",
        size: 1024,
        uploadedAt: "2026-01-01T00:00:00Z",
        ...overrides
    };
}

/** A wiki that answers its API, and its files from a handler the test writes. */
function fakeWiki(files: (url: string) => Response): { asked: string[]; fetch: typeof fetch } {
    const asked: string[] = [];
    const fetcher = (async (input: string | URL) => {
        const url = String(input);
        asked.push(url);
        if (url.startsWith(endpoint)) {
            return new Response(JSON.stringify({ query: { pages: [] } }), {
                status: 200,
                headers: { "content-type": "application/json" }
            });
        }
        return files(url);
    }) as unknown as typeof fetch;
    return { asked, fetch: fetcher };
}

function source(): MediaWikiSource {
    return new MediaWikiSource(readSettings({ url: "https://wiki.example.com/wiki/Main_Page", auth: "none" }, {}));
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("downloading a wiki's picture", () => {
    it("fetches one served from the wiki itself", async () => {
        const wiki = fakeWiki(() => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
        vi.stubGlobal("fetch", wiki.fetch);

        expect(Array.from(await source().downloadFile(fileInfo()))).toEqual([1, 2, 3]);
    });

    it("follows a redirect that stays on the wiki", async () => {
        const wiki = fakeWiki((url) =>
            url.endsWith("/images/Logo.png")
                ? new Response(null, { status: 302, headers: { location: "/images/archive/Logo.png" } })
                : new Response(new Uint8Array([4]), { status: 200 })
        );
        vi.stubGlobal("fetch", wiki.fetch);

        expect(Array.from(await source().downloadFile(fileInfo()))).toEqual([4]);
    });

    it("refuses a redirect off the wiki, without dialling it", async () => {
        const wiki = fakeWiki(
            () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } })
        );
        vi.stubGlobal("fetch", wiki.fetch);

        await expect(source().downloadFile(fileInfo())).rejects.toThrow(/169.254.169.254|not https:\/\/wiki/);
        expect(wiki.asked.some((url) => url.includes("169.254.169.254"))).toBe(false);
    });

    it("gives up on a redirect that never arrives anywhere", async () => {
        const wiki = fakeWiki((url) => new Response(null, { status: 302, headers: { location: `${url}x` } }));
        vi.stubGlobal("fetch", wiki.fetch);

        await expect(source().downloadFile(fileInfo())).rejects.toThrow(/redirects more than/);
    });

    it("does not fetch a file the wiki says is enormous", async () => {
        const wiki = fakeWiki(() => new Response(new Uint8Array([1]), { status: 200 }));
        vi.stubGlobal("fetch", wiki.fetch);

        await expect(source().downloadFile(fileInfo({ size: 200 * 1024 * 1024 }))).rejects.toThrow(/past the/);
        expect(wiki.asked.some((url) => url.includes("Logo.png"))).toBe(false);
    });

    it("refuses a body the server announces as larger than the ceiling", async () => {
        const wiki = fakeWiki(
            () =>
                new Response(new Uint8Array([1]), {
                    status: 200,
                    headers: { "content-length": String(200 * 1024 * 1024) }
                })
        );
        vi.stubGlobal("fetch", wiki.fetch);

        await expect(source().downloadFile(fileInfo())).rejects.toThrow(/past the/);
    });

    it("stops reading a body that turns out to be larger than it said", async () => {
        const wiki = fakeWiki(
            () =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        pull(controller) {
                            // Chunks for ever: what a server that lied about `content-length` sends.
                            controller.enqueue(new Uint8Array(1024 * 1024));
                        }
                    }),
                    { status: 200 }
                )
        );
        vi.stubGlobal("fetch", wiki.fetch);

        await expect(source().downloadFile(fileInfo())).rejects.toThrow(/larger than/);
    });
});

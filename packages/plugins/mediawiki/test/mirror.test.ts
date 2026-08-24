import { WikiMirror } from "../service/mirror.js";
import type { WikiFileInfo, WikiPageContent, WikiPageStub, WikiSearchHit, WikiSource } from "../service/source.js";
import type { JobControl, PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The wiki mirror against a fake wiki, testing the same properties as mail's and chat's — what the
 * *second* pass does, that nothing bulk-loads, and that three passes at once behave as one — plus the
 * ones that are this integration's own: that adding a site reads no page at all, that opening one
 * reads exactly that one, that an unchanged page is never fetched, and that nothing anywhere writes
 * upstream.
 */

let nextId = 0;

function fakePlatform() {
    const containers = new Map<string, Container>();
    /** One jar for the whole fake platform: the tests here only ever have one site with one password. */
    const secrets: Record<string, string> = {};
    const content = new Map<string, string>();
    const blobs = new Map<string, { containerId: string; bytes: Uint8Array }>();

    const make = (input: Record<string, unknown>): Container => {
        const id = `c${++nextId}`;
        const container: Container = {
            id,
            type: String(input.type),
            pluginId: "dev.note.mediawiki",
            parentId: (input.parentId as string | null) ?? null,
            sortKey: id,
            title: String(input.title ?? ""),
            icon: (input.icon as string | null) ?? null,
            color: null,
            ownerId: "owner",
            config: (input.config as Record<string, unknown> | null) ?? null,
            linkTo: null,
            hasChildren: false,
            permission: "edit",
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            deletedAt: null
        };
        containers.set(id, container);
        return container;
    };

    const client = {
        async *iterateByType(type: string) {
            for (const container of containers.values()) {
                if (container.type === type) {
                    yield container;
                }
            }
        },
        async *iterateChildren(parentId: string) {
            for (const container of containers.values()) {
                if (container.parentId === parentId) {
                    yield container;
                }
            }
        },
        async getContainer(id: string) {
            return containers.get(id)!;
        },
        async getSecrets() {
            return { ...secrets };
        },
        async createContainer(input: Record<string, unknown>) {
            return make(input);
        },
        async updateContainer(id: string, patch: { title?: string; config?: Record<string, unknown> }) {
            const existing = containers.get(id)!;
            const updated = {
                ...existing,
                title: patch.title ?? existing.title,
                config: patch.config ?? existing.config
            };
            containers.set(id, updated);
            return updated;
        },
        async writeContent(id: string, text: string) {
            content.set(id, text);
            return text.length;
        },
        async uploadBlob(containerId: string, bytes: Uint8Array) {
            const id = `b${++nextId}`;
            blobs.set(id, { containerId, bytes });
            return { id };
        }
    } as unknown as PluginServiceClient;

    return { client, containers, content, blobs, secrets, make };
}

const logger = { debug() {}, info() {}, warn() {}, error() {} };

interface FakePage {
    title: string;
    pageId: number;
    revisionId: number;
    wikitext: string;
    /** What the wiki's own listing says: a redirect is flagged there, not discovered by reading it. */
    redirect?: boolean;
    editedAt?: string;
}

/** A wiki that records what was asked of it, so the tests can assert on what was *not* fetched. */
function fakeWiki(pages: FakePage[], files: { name: string; sha1: string }[] = []) {
    const fetched: string[][] = [];
    const downloaded: string[] = [];
    /** Every upstream search this fake was asked, so a test can check that one was — or was not. */
    const searched: string[] = [];
    let listCalls = 0;
    const source: WikiSource = {
        async listFiles(names: string[]): Promise<WikiFileInfo[]> {
            return files
                .filter((file) => names.includes(file.name))
                .map((file) => ({
                    name: file.name,
                    url: `http://wiki.test/images/${file.name}`,
                    contentType: "image/png",
                    sha1: file.sha1,
                    size: 3
                }));
        },
        async downloadFile(file: WikiFileInfo): Promise<Uint8Array> {
            downloaded.push(file.name);
            return new Uint8Array([1, 2, 3]);
        },
        async listPages(_namespace: number, limit: number): Promise<WikiPageStub[]> {
            listCalls += 1;
            return pages.slice(0, limit).map(({ title, pageId, revisionId, redirect, editedAt }) => ({
                title,
                pageId,
                revisionId,
                editedAt: editedAt ?? "2026-08-13T10:00:00Z",
                redirect: redirect === true
            }));
        },
        async fetchPages(titles: string[]): Promise<WikiPageContent[]> {
            fetched.push([...titles]);
            return pages
                .filter((page) => titles.includes(page.title))
                .map(({ title, pageId, revisionId, wikitext, editedAt }) => ({
                    title,
                    pageId,
                    revisionId,
                    wikitext,
                    editedAt: editedAt ?? "2026-08-13T10:00:00Z"
                }));
        },
        async search(query: string, limit: number): Promise<WikiSearchHit[]> {
            searched.push(query);
            return pages
                .filter((page) => page.wikitext.toLowerCase().includes(query.toLowerCase()))
                .slice(0, limit)
                .map(({ pageId, title, editedAt }) => ({
                    pageId,
                    title,
                    snippet: `…<mark>${query}</mark>…`,
                    editedAt: editedAt ?? "2026-08-13T10:00:00Z"
                }));
        },
        async close() {}
    };
    return {
        source,
        fetched,
        searched,
        downloaded,
        get listCalls() {
            return listCalls;
        }
    };
}

function siteWith(platform: ReturnType<typeof fakePlatform>) {
    return platform.make({ type: "mediawiki-site", title: "Wiki", config: { url: "http://wiki.test", pages: 200 } });
}

/** A job that never waits, for tests that are about what is fetched rather than how slowly. */
function fakeJob(cancelAfter = Number.POSITIVE_INFINITY): JobControl {
    let done = 0;
    return {
        get cancelled() {
            return done >= cancelAfter;
        },
        async pace() {},
        get done() {
            return done;
        },
        progress(count: number) {
            done += count;
        }
    };
}

function pagesOf(platform: ReturnType<typeof fakePlatform>): Container[] {
    return [...platform.containers.values()].filter((c) => c.type === "mediawiki-page");
}

function pageNamed(platform: ReturnType<typeof fakePlatform>, title: string): Container {
    return pagesOf(platform).find((c) => c.title === title)!;
}

describe("the wiki mirror", () => {
    it("lists every page as a row and reads none of them", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "'''Note''' is a platform." },
            { title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }
        ]);

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncSite(site.id);

        expect(
            pagesOf(platform)
                .map((p) => p.title)
                .sort()
        ).toEqual(["Glossary", "Note (software)"]);
        // The whole point: a wiki with ten thousand pages costs the listing and nothing else.
        expect(wiki.fetched).toEqual([]);
        expect(platform.content.size).toBe(0);
        expect(pageNamed(platform, "Glossary").config).toMatchObject({
            pageId: 5,
            revisionId: 0,
            latestRevisionId: 5,
            wikiTitle: "Glossary"
        });
    });

    it("fetches one page when it is opened, and only that one", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "'''Note''' is a platform." },
            { title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }
        ]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        const note = pageNamed(platform, "Note (software)");
        await mirror.loadPage(note.id);

        expect(wiki.fetched).toEqual([["Note (software)"]]);
        expect(platform.content.get(note.id)).toBe("**Note** is a platform.\n");
        expect(platform.containers.get(note.id)!.config).toMatchObject({ revisionId: 2, latestRevisionId: 2 });
        // Its neighbour is untouched: a page's links are other rows, not things it drags in with it.
        expect(platform.content.has(pageNamed(platform, "Glossary").id)).toBe(false);
    });

    it("does not fetch a page twice because it was opened twice", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        const glossary = pageNamed(platform, "Glossary");
        await mirror.loadPage(glossary.id);
        const second = await mirror.loadPage(glossary.id);

        expect(second).toEqual({ fetched: false, upToDate: true });
        expect(wiki.fetched).toEqual([["Glossary"]]);
    });

    it("fetches nothing on a second pass when no revision moved", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        await mirror.loadPage(pageNamed(platform, "Glossary").id);
        await mirror.syncSite(site.id);

        // Two update checks, one content fetch: the second pass compared revision ids and stopped.
        expect(wiki.listCalls).toBe(2);
        expect(wiki.fetched).toEqual([["Glossary"]]);
    });

    it("re-fetches a mirrored page whose revision moved, and leaves an unread one listed", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const pages: FakePage[] = [
            { title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" },
            { title: "Runbook", pageId: 4, revisionId: 4, wikitext: "== Before ==" }
        ];
        const wiki = fakeWiki(pages);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        await mirror.loadPage(pageNamed(platform, "Runbook").id);
        pages[0] = { ...pages[0]!, revisionId: 8, wikitext: "== Terms ==\n\nA glossary." };
        pages[1] = { ...pages[1]!, revisionId: 9, wikitext: "== Before ==\n\nDrain the replica." };
        await mirror.syncSite(site.id);

        // Only the one somebody had read. The other is a row whose text nobody has ever asked for,
        // and re-reading a page that was never read is a fetch with no reader on the end of it.
        expect(wiki.fetched[1]).toEqual(["Runbook"]);
        const runbook = pageNamed(platform, "Runbook");
        expect(platform.content.get(runbook.id)).toBe("## Before\n\nDrain the replica.\n");
        expect(runbook.config).toMatchObject({ revisionId: 9, latestRevisionId: 9 });
        expect(pageNamed(platform, "Glossary").config).toMatchObject({ revisionId: 0, latestRevisionId: 8 });
    });

    it("follows a page renamed on the wiki rather than making a second container", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const pages: FakePage[] = [{ title: "Runbook", pageId: 4, revisionId: 4, wikitext: "text" }];
        const wiki = fakeWiki(pages);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        pages[0] = { title: "Deployment runbook", pageId: 4, revisionId: 7, wikitext: "text" };
        await mirror.syncSite(site.id);

        const mirrored = pagesOf(platform);
        expect(mirrored).toHaveLength(1);
        expect(mirrored[0]!.title).toBe("Deployment runbook");
        // A rename is a listing fact. It costs no request for the page itself.
        expect(wiki.fetched).toEqual([]);
    });

    it("records a redirect instead of mirroring it as a page", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "The platform." },
            { title: "Wiki", pageId: 6, revisionId: 6, redirect: true, wikitext: "#REDIRECT [[Note (software)]]" }
        ]);

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncSite(site.id);

        expect(pagesOf(platform).map((p) => p.title)).toEqual(["Note (software)"]);
        // The signpost is the one thing a listing pass still reads: it is fifty bytes, and it is what
        // makes every other page's links land.
        expect(wiki.fetched).toEqual([["Wiki"]]);
        expect(platform.containers.get(site.id)!.config).toMatchObject({
            redirects: { Wiki: "Note (software)" }
        });
    });

    it("fetches nothing on a second pass when the only stub that moved is a redirect it knows", async () => {
        // A redirect has no container to carry a revision id, so "has it changed?" had no answer and
        // was read as yes — every pass fetched it, every pass wrote the site, and the write came back
        // as an update event that started the next pass. The wiki saw 38 requests a second.
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "The platform." },
            { title: "Wiki", pageId: 6, revisionId: 6, redirect: true, wikitext: "#REDIRECT [[Note (software)]]" }
        ]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        await mirror.syncSite(site.id);
        await mirror.syncSite(site.id);

        expect(wiki.fetched).toEqual([["Wiki"]]);
        expect(platform.containers.get(site.id)!.config).toMatchObject({
            redirects: { Wiki: "Note (software)" },
            redirectRevisions: { 6: 6 }
        });
    });

    it("forgets a redirect the moment the listing says it is a page", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const pages: FakePage[] = [
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "The platform." },
            { title: "Wiki", pageId: 6, revisionId: 6, redirect: true, wikitext: "#REDIRECT [[Note (software)]]" }
        ];
        const wiki = fakeWiki(pages);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        pages[1] = { title: "Wiki", pageId: 6, revisionId: 11, wikitext: "== What a wiki is ==" };
        await mirror.syncSite(site.id);

        expect(
            pagesOf(platform)
                .map((p) => p.title)
                .sort()
        ).toEqual(["Note (software)", "Wiki"]);
        // Gone from both maps, so nothing sends [[Wiki]] anywhere but to the page now called that.
        expect(platform.containers.get(site.id)!.config).toMatchObject({ redirects: {}, redirectRevisions: {} });
    });

    it("does not mirror again because its own bookkeeping write came back as a change", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        // What the service does on every container-updated event for a site — including the update
        // the pass above caused by writing `lastCheckedAt`.
        await mirror.syncIfSettingsChanged(platform.containers.get(site.id)!);

        expect(wiki.listCalls).toBe(1);
    });

    /**
     * The change somebody makes while watching: a password that was wrong, corrected. It leaves the
     * site's `config` byte-for-byte identical, so a mirror comparing only that sees no reason to try
     * again and the fix appears not to have worked until the next scheduled pass.
     */
    it("mirrors again when only the stored credential changed", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        platform.secrets.password = "the-wrong-one";
        await mirror.syncSite(site.id);

        platform.secrets.password = "the-right-one";
        await mirror.syncIfSettingsChanged(platform.containers.get(site.id)!);

        expect(wiki.listCalls).toBe(2);
    });

    it("mirrors again when the site is pointed at another wiki", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        const moved = await platform.client.updateContainer(site.id, {
            config: { ...platform.containers.get(site.id)!.config, url: "http://other.test" }
        });
        await mirror.syncIfSettingsChanged(moved);

        expect(wiki.listCalls).toBe(2);
    });

    it("bounds what it lists by the site's page limit", async () => {
        const platform = fakePlatform();
        const site = platform.make({
            type: "mediawiki-site",
            title: "Wiki",
            config: { url: "http://wiki.test", pages: 2 }
        });
        const wiki = fakeWiki(
            Array.from({ length: 10 }, (_unused, index) => ({
                title: `Page ${index}`,
                pageId: index,
                revisionId: 1,
                wikitext: "text"
            }))
        );

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncSite(site.id);

        expect(pagesOf(platform)).toHaveLength(2);
    });

    it("treats three overlapping passes as one", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await Promise.all([mirror.syncSite(site.id), mirror.syncSite(site.id), mirror.syncSite(site.id)]);

        expect(wiki.listCalls).toBe(1);
        expect(pagesOf(platform)).toHaveLength(1);
    });

    it("skips a site that has no URL yet rather than failing the whole run", async () => {
        const platform = fakePlatform();
        platform.make({ type: "mediawiki-site", title: "Unconfigured", config: {} });
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "x" }]);

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncAll();

        expect(wiki.listCalls).toBe(0);
    });
});

/**
 * Mirror-on-demand: one page, because somebody clicked it in a search (ADR 0062).
 *
 * A wiki's window is `pages` deep and a wiki is deeper, so the interesting case is a page the listing
 * has never mentioned — no row, no id, nothing here at all — becoming a container because a search
 * result was clicked.
 */
describe("mirroring one page on demand", () => {
    it("makes the row and its text for a page the listing never reached", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "'''Note''' is a platform." },
            { title: "Rollback runbook", pageId: 9, revisionId: 3, wikitext: "Stop the writer first." }
        ]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });
        // A window of one: the runbook exists on the wiki and is nowhere in this tree.
        await platform.client.updateContainer(site.id, { config: { url: "http://wiki.test", pages: 1 } });
        await mirror.syncSite(site.id);
        expect(pagesOf(platform).map((page) => page.title)).toEqual(["Note (software)"]);

        const id = await mirror.storeOne(site.id, 9, "Rollback runbook");

        expect(id).toBeDefined();
        const stored = platform.containers.get(id!)!;
        expect(stored.title).toBe("Rollback runbook");
        expect(stored.parentId).toBe(site.id);
        // The text too, and the revision with it — a row with neither would be a search result that
        // opens onto an empty page and offers to fetch itself.
        expect(platform.content.get(id!)).toBe("Stop the writer first.\n");
        expect(stored.config).toMatchObject({ pageId: 9, revisionId: 3, latestRevisionId: 3 });
    });

    it("fills the empty row a listing already made, rather than making a second one", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });
        await mirror.syncSite(site.id);
        const listed = pageNamed(platform, "Glossary");
        expect(platform.content.has(listed.id)).toBe(false);

        const id = await mirror.storeOne(site.id, 5, "Glossary");

        expect(id).toBe(listed.id);
        expect(pagesOf(platform)).toHaveLength(1);
        expect(platform.content.get(listed.id)).toBe("## Terms\n");
    });

    it("costs nothing for a page whose text is already current", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });
        await mirror.syncSite(site.id);
        const glossary = pageNamed(platform, "Glossary");
        await mirror.loadPage(glossary.id);
        expect(wiki.fetched).toEqual([["Glossary"]]);

        // The same page found upstream as well as here — which is the normal case, because the index
        // and the wiki both hold it and neither is told about the other.
        expect(await mirror.storeOne(site.id, 5, "Glossary")).toBe(glossary.id);
        expect(wiki.fetched).toEqual([["Glossary"]]);
    });

    it("follows a redirect the wiki's search returned, to the page it points at", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "'''Note''' is a platform." },
            { title: "Wiki", pageId: 6, revisionId: 6, wikitext: "#REDIRECT [[Note (software)]]", redirect: true }
        ]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });
        await mirror.syncSite(site.id);
        // A redirect is a signpost and never a row, so the listing left it out — and the wiki's own
        // search returns it anyway, because it is a page with a title that matched.
        expect(pagesOf(platform).map((page) => page.title)).toEqual(["Note (software)"]);

        const id = await mirror.storeOne(site.id, 6, "Wiki");

        // The page it points at, which is what somebody who clicked "Wiki" meant. Not a container
        // whose whole content is the name of another container.
        expect(id).toBe(pageNamed(platform, "Note (software)").id);
        expect(pagesOf(platform)).toHaveLength(1);
        expect(platform.content.get(id!)).toBe("**Note** is a platform.\n");
    });

    it("answers with nothing when the wiki no longer has the page", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });
        await mirror.syncSite(site.id);

        // Deleted between the search and the click. Nothing is written, and the platform turns the
        // absence into "no longer available on the server it came from".
        expect(await mirror.storeOne(site.id, 404, "Deleted yesterday")).toBeUndefined();
        expect(pagesOf(platform)).toHaveLength(1);
    });
});

describe("fetching a whole wiki", () => {
    const wikiPages: FakePage[] = [
        { title: "Export pipeline", pageId: 2, revisionId: 2, wikitext: "[[File:Diagram.png|thumb|How it fits]]" },
        { title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }
    ];

    it("takes every page's text and no files at all", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(wikiPages, [{ name: "Diagram.png", sha1: "aaa" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        const report = await mirror.fetchEverything(site.id, { withFiles: false, job: fakeJob() });

        expect(report).toMatchObject({ pages: 2, files: 0, cancelled: false });
        expect(wiki.downloaded).toEqual([]);
        expect([...platform.containers.values()].filter((c) => c.type === "file")).toHaveLength(0);
        // The picture that was not fetched is a link to the wiki rather than a broken embed.
        expect(platform.content.get(pageNamed(platform, "Export pipeline").id)).toContain(
            "http://wiki.test/index.php/File%3ADiagram.png"
        );
    });

    it("takes the files too when asked, once each", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(
            [...wikiPages, { title: "Deployment runbook", pageId: 3, revisionId: 3, wikitext: "[[File:Diagram.png]]" }],
            [{ name: "Diagram.png", sha1: "aaa" }]
        );
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        const report = await mirror.fetchEverything(site.id, { withFiles: true, job: fakeJob() });

        expect(report).toMatchObject({ pages: 3, files: 1, cancelled: false });
        const file = [...platform.containers.values()].find((c) => c.type === "file")!;
        const media = [...platform.containers.values()].find((c) => c.type === "mediawiki-media")!;
        // A file on a wiki belongs to the wiki, not to whichever article happens to embed it.
        expect(media).toMatchObject({ parentId: site.id, title: "Media" });
        expect(file).toMatchObject({ parentId: media.id, title: "Diagram.png" });
        expect(wiki.downloaded).toEqual(["Diagram.png"]);
        for (const title of ["Export pipeline", "Deployment runbook"]) {
            expect(platform.content.get(pageNamed(platform, title).id)).toContain(`!embed[${file.id}]{mode=embed}`);
        }
    });

    it("goes back for the files without re-reading the pages that already have them", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(wikiPages, [{ name: "Diagram.png", sha1: "aaa" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.fetchEverything(site.id, { withFiles: false, job: fakeJob() });
        const report = await mirror.fetchEverything(site.id, { withFiles: true, job: fakeJob() });

        // Only the page with a picture in it: `Glossary` embeds nothing, so a text-only fetch already
        // finished it and the second run has no reason to ask the wiki about it again.
        expect(wiki.fetched.at(-1)).toEqual(["Export pipeline"]);
        expect(report).toMatchObject({ pages: 1, files: 1 });
    });

    it("does nothing on a second run when everything is already here", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(wikiPages, [{ name: "Diagram.png", sha1: "aaa" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.fetchEverything(site.id, { withFiles: true, job: fakeJob() });
        const before = wiki.fetched.length;
        const report = await mirror.fetchEverything(site.id, { withFiles: true, job: fakeJob() });

        // Nothing fetched and nothing downloaded: the counts are what this run did, not what is here.
        expect(report).toMatchObject({ pages: 0, files: 0 });
        expect(wiki.fetched.length).toBe(before);
    });

    it("stops when told, keeps what it fetched, and carries on when started again", async () => {
        const platform = fakePlatform();
        const site = platform.make({
            type: "mediawiki-site",
            title: "Wiki",
            config: { url: "http://wiki.test", pages: 200 }
        });
        // Sixty pages is two batches of fifty, so a job cancelled after the first stops with the
        // second still to do — which is the state the next run has to be able to pick up.
        const wiki = fakeWiki(
            Array.from({ length: 60 }, (_unused, index) => ({
                title: `Page ${index}`,
                pageId: index,
                revisionId: 1,
                wikitext: "text"
            }))
        );
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        const stopped = await mirror.fetchEverything(site.id, { withFiles: false, job: fakeJob(50) });
        expect(stopped).toMatchObject({ pages: 50, remaining: 10, cancelled: true });
        expect(platform.content.size).toBe(50);

        const resumed = await mirror.fetchEverything(site.id, { withFiles: false, job: fakeJob() });
        expect(resumed).toMatchObject({ pages: 10, cancelled: false });
        expect(platform.content.size).toBe(60);
    });

    it("does not download a picture again because the page around it was edited", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const pages: FakePage[] = [
            { title: "Export pipeline", pageId: 2, revisionId: 2, wikitext: "[[File:Diagram.png]]" }
        ];
        const wiki = fakeWiki(pages, [{ name: "Diagram.png", sha1: "aaa" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.fetchEverything(site.id, { withFiles: true, job: fakeJob() });
        pages[0] = { ...pages[0]!, revisionId: 3, wikitext: "A word about it. [[File:Diagram.png]]" };
        await mirror.fetchEverything(site.id, { withFiles: true, job: fakeJob() });

        expect(wiki.downloaded).toEqual(["Diagram.png"]);
        expect([...platform.containers.values()].filter((c) => c.type === "file")).toHaveLength(1);
    });
});

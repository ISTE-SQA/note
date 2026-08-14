import { WikiMirror } from "../service/mirror.js";
import type { WikiFileInfo, WikiPageContent, WikiPageStub, WikiSource } from "../service/source.js";
import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The wiki mirror against a fake wiki, testing the same properties as mail's and chat's — what the
 * *second* pass does, that nothing bulk-loads, and that three passes at once behave as one — plus the
 * two that are this integration's own: that an unchanged page is never fetched, and that nothing
 * anywhere writes upstream.
 */

let nextId = 0;

function fakePlatform() {
    const containers = new Map<string, Container>();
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
            return {};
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

    return { client, containers, content, blobs, make };
}

const logger = { debug() {}, info() {}, warn() {}, error() {} };

/** A wiki that records what was asked of it, so the tests can assert on what was *not* fetched. */
function fakeWiki(
    pages: { title: string; pageId: number; revisionId: number; wikitext: string }[],
    files: { name: string; sha1: string }[] = []
) {
    const fetched: string[][] = [];
    const downloaded: string[] = [];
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
            return pages.slice(0, limit).map(({ title, pageId, revisionId }) => ({
                title,
                pageId,
                revisionId,
                editedAt: "2026-08-13T10:00:00Z"
            }));
        },
        async fetchPages(titles: string[]): Promise<WikiPageContent[]> {
            fetched.push([...titles]);
            return pages
                .filter((page) => titles.includes(page.title))
                .map((page) => ({ ...page, editedAt: "2026-08-13T10:00:00Z" }));
        },
        async close() {}
    };
    return {
        source,
        fetched,
        downloaded,
        get listCalls() {
            return listCalls;
        }
    };
}

function siteWith(platform: ReturnType<typeof fakePlatform>) {
    return platform.make({ type: "mediawiki-site", title: "Wiki", config: { url: "http://wiki.test", pages: 200 } });
}

describe("the wiki mirror", () => {
    it("creates a page container per page and stores it as markdown", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "'''Note''' is a platform." },
            { title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }
        ]);

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncSite(site.id);

        const pages = [...platform.containers.values()].filter((c) => c.type === "mediawiki-page");
        expect(pages.map((p) => p.title).sort()).toEqual(["Glossary", "Note (software)"]);
        const note = pages.find((p) => p.title === "Note (software)")!;
        expect(platform.content.get(note.id)).toBe("**Note** is a platform.\n");
        expect(note.config).toMatchObject({ pageId: 2, revisionId: 2, wikiTitle: "Note (software)" });
    });

    it("fetches nothing on a second pass when no revision moved", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        await mirror.syncSite(site.id);

        // Two update checks, one content fetch: the second pass compared revision ids and stopped.
        expect(wiki.listCalls).toBe(2);
        expect(wiki.fetched).toEqual([["Glossary"]]);
    });

    it("re-fetches only the page whose revision moved", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const pages = [
            { title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" },
            { title: "Runbook", pageId: 4, revisionId: 4, wikitext: "== Before ==" }
        ];
        const wiki = fakeWiki(pages);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        pages[1] = { ...pages[1], revisionId: 9, wikitext: "== Before ==\n\nDrain the replica." };
        await mirror.syncSite(site.id);

        expect(wiki.fetched[1]).toEqual(["Runbook"]);
        const runbook = [...platform.containers.values()].find((c) => c.title === "Runbook")!;
        expect(platform.content.get(runbook.id)).toBe("## Before\n\nDrain the replica.\n");
        expect(runbook.config).toMatchObject({ revisionId: 9 });
    });

    it("follows a page renamed on the wiki rather than making a second container", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const pages = [{ title: "Runbook", pageId: 4, revisionId: 4, wikitext: "text" }];
        const wiki = fakeWiki(pages);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        pages[0] = { title: "Deployment runbook", pageId: 4, revisionId: 7, wikitext: "text" };
        await mirror.syncSite(site.id);

        const mirrored = [...platform.containers.values()].filter((c) => c.type === "mediawiki-page");
        expect(mirrored).toHaveLength(1);
        expect(mirrored[0].title).toBe("Deployment runbook");
    });

    it("records a redirect instead of mirroring it as a page", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "The platform." },
            { title: "Wiki", pageId: 6, revisionId: 6, wikitext: "#REDIRECT [[Note (software)]]" }
        ]);

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncSite(site.id);

        const mirrored = [...platform.containers.values()].filter((c) => c.type === "mediawiki-page");
        expect(mirrored.map((p) => p.title)).toEqual(["Note (software)"]);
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
            { title: "Wiki", pageId: 6, revisionId: 6, wikitext: "#REDIRECT [[Note (software)]]" }
        ]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        await mirror.syncSite(site.id);
        await mirror.syncSite(site.id);

        expect(wiki.fetched).toEqual([["Note (software)", "Wiki"]]);
        expect(platform.containers.get(site.id)!.config).toMatchObject({
            redirects: { Wiki: "Note (software)" },
            redirectRevisions: { 6: 6 }
        });
    });

    it("re-reads a redirect that was edited, and forgets it once it is a page again", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const pages = [
            { title: "Note (software)", pageId: 2, revisionId: 2, wikitext: "The platform." },
            { title: "Wiki", pageId: 6, revisionId: 6, wikitext: "#REDIRECT [[Note (software)]]" }
        ];
        const wiki = fakeWiki(pages);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        pages[1] = { title: "Wiki", pageId: 6, revisionId: 11, wikitext: "== What a wiki is ==" };
        await mirror.syncSite(site.id);

        expect(wiki.fetched[1]).toEqual(["Wiki"]);
        const mirrored = [...platform.containers.values()].filter((c) => c.type === "mediawiki-page");
        expect(mirrored.map((p) => p.title).sort()).toEqual(["Note (software)", "Wiki"]);
        // The signpost is gone from both maps, so nothing sends [[Wiki]] anywhere but to the page.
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

    it("bounds what it asks for by the site's page limit", async () => {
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

        expect([...platform.containers.values()].filter((c) => c.type === "mediawiki-page")).toHaveLength(2);
    });

    it("treats three overlapping passes as one", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await Promise.all([mirror.syncSite(site.id), mirror.syncSite(site.id), mirror.syncSite(site.id)]);

        expect(wiki.listCalls).toBe(1);
        expect([...platform.containers.values()].filter((c) => c.type === "mediawiki-page")).toHaveLength(1);
    });

    it("mirrors a picture as a file container under the page and embeds it in the text", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(
            [
                {
                    title: "Export pipeline",
                    pageId: 2,
                    revisionId: 2,
                    wikitext: "[[File:Diagram.png|thumb|How it fits]]"
                }
            ],
            [{ name: "Diagram.png", sha1: "aaa" }]
        );

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncSite(site.id);

        const page = [...platform.containers.values()].find((c) => c.type === "mediawiki-page")!;
        const media = [...platform.containers.values()].find((c) => c.type === "mediawiki-media")!;
        const file = [...platform.containers.values()].find((c) => c.type === "file")!;
        // A file on a wiki belongs to the wiki, not to whichever article happens to embed it.
        expect(media).toMatchObject({ parentId: site.id, title: "Media" });
        expect(file).toMatchObject({ parentId: media.id, title: "Diagram.png" });
        expect(file.config).toMatchObject({ contentType: "image/png", wikiFile: "Diagram.png", sha1: "aaa" });
        // The bytes are a container of ours, not a URL on the wiki: a plugin's page may not fetch from
        // another origin, so a linked picture would be a broken one in every reader's browser.
        expect([...platform.blobs.values()][0]).toMatchObject({ containerId: file.id });
        expect(platform.content.get(page.id)).toBe(`!embed[${file.id}]{mode=embed}\n\n*How it fits*\n`);
    });

    it("gives two pages embedding one picture the same container", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(
            [
                { title: "Export pipeline", pageId: 2, revisionId: 2, wikitext: "[[File:Diagram.png]]" },
                { title: "Deployment runbook", pageId: 3, revisionId: 3, wikitext: "See [[File:Diagram.png]]." }
            ],
            [{ name: "Diagram.png", sha1: "aaa" }]
        );

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncSite(site.id);

        const files = [...platform.containers.values()].filter((c) => c.type === "file");
        expect(files).toHaveLength(1);
        expect(wiki.downloaded).toEqual(["Diagram.png"]);
        // Both pages point at it; neither contains it.
        for (const page of [...platform.containers.values()].filter((c) => c.type === "mediawiki-page")) {
            expect(platform.content.get(page.id)).toContain(`!embed[${files[0].id}]{mode=embed}`);
        }
    });

    it("does not download a picture again because the page around it was edited", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const pages = [{ title: "Export pipeline", pageId: 2, revisionId: 2, wikitext: "[[File:Diagram.png]]" }];
        const wiki = fakeWiki(pages, [{ name: "Diagram.png", sha1: "aaa" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        pages[0].revisionId = 3;
        pages[0].wikitext = "A word about it. [[File:Diagram.png]]";
        await mirror.syncSite(site.id);

        expect(wiki.downloaded).toEqual(["Diagram.png"]);
        expect([...platform.containers.values()].filter((c) => c.type === "file")).toHaveLength(1);
    });

    it("skips a site that has no URL yet rather than failing the whole run", async () => {
        const platform = fakePlatform();
        platform.make({ type: "mediawiki-site", title: "Unconfigured", config: {} });
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "x" }]);

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncAll();

        expect(wiki.listCalls).toBe(0);
    });
});

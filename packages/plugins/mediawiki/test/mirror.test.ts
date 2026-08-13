import { WikiMirror } from "../service/mirror.js";
import type { WikiPageContent, WikiPageStub, WikiSource } from "../service/source.js";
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
        }
    } as unknown as PluginServiceClient;

    return { client, containers, content, make };
}

const logger = { debug() {}, info() {}, warn() {}, error() {} };

/** A wiki that records what was asked of it, so the tests can assert on what was *not* fetched. */
function fakeWiki(pages: { title: string; pageId: number; revisionId: number; wikitext: string }[]) {
    const fetched: string[][] = [];
    let listCalls = 0;
    const source: WikiSource = {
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
        get listCalls() {
            return listCalls;
        }
    };
}

function siteWith(platform: ReturnType<typeof fakePlatform>) {
    return platform.make({ type: "mediawiki-site", title: "Wiki", config: { url: "http://wiki.test", pages: 200 } });
}

describe("the wiki mirror", () => {
    it("creates a page container per page and stores the wikitext as its content", async () => {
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
        expect(platform.content.get(note.id)).toBe("'''Note''' is a platform.");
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
        expect(platform.content.get(runbook.id)).toBe("== Before ==\n\nDrain the replica.");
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

    it("skips a site that has no URL yet rather than failing the whole run", async () => {
        const platform = fakePlatform();
        platform.make({ type: "mediawiki-site", title: "Unconfigured", config: {} });
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "x" }]);

        await new WikiMirror({ client: platform.client, logger, connect: () => wiki.source }).syncAll();

        expect(wiki.listCalls).toBe(0);
    });
});

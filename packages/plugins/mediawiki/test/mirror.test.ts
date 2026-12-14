import { WikiMirror } from "../service/mirror.js";
import type {
    WikiCategoryMember,
    WikiCategoryPageStub,
    WikiCategoryStub,
    WikiFileInfo,
    WikiPageContent,
    WikiPageStub,
    WikiSearchHit,
    WikiSource
} from "../service/source.js";
import { hasFiles, hasText, isMirrored, readPage } from "../src/lib/config";
import { jsonbOrder } from "@note/plugin-sdk-server";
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
            // Through `jsonbOrder`, because the real platform stores this in a `jsonb` column and
            // hands it back with its keys reordered. A fake that preserves the order a service wrote
            // cannot fail on a guard that compares configs as text.
            config: jsonbOrder((input.config as Record<string, unknown> | null) ?? null),
            linkTo: (input.linkTo as string | null) ?? null,
            hasChildren: false,
            permission: "edit",
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            // What the writer claims about the upstream, kept and handed back (ADR 0184).
            sourceCreatedAt: (input.sourceCreatedAt as string | undefined) ?? null,
            sourceUpdatedAt: (input.sourceUpdatedAt as string | undefined) ?? null,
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
        async updateContainer(
            id: string,
            patch: {
                title?: string;
                config?: Record<string, unknown>;
                sourceCreatedAt?: string | null;
                sourceUpdatedAt?: string | null;
            }
        ) {
            const existing = containers.get(id)!;
            const updated = {
                ...existing,
                title: patch.title ?? existing.title,
                config: patch.config ? jsonbOrder(patch.config) : existing.config,
                // The platform keeps what a mirror claims about the upstream and leaves it alone when
                // a patch says nothing about it (ADR 0184).
                sourceCreatedAt: patch.sourceCreatedAt === undefined ? existing.sourceCreatedAt : patch.sourceCreatedAt,
                sourceUpdatedAt: patch.sourceUpdatedAt === undefined ? existing.sourceUpdatedAt : patch.sourceUpdatedAt
            };
            containers.set(id, updated);
            return updated;
        },
        async deleteContainer(id: string) {
            containers.delete(id);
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

/** A category on the fake wiki: what it is called, and the titles filed under it. */
interface FakeCategory {
    name: string;
    /** Page titles, and `Category:X` for a subcategory — exactly what `categorymembers` returns. */
    members: string[];
    /**
     * The `Category:` page describing it, for the categories somebody wrote one for.
     *
     * Absent on most of them, which is the truth about wikis: a category exists because pages name
     * it, and the page about it is a separate thing somebody may or may not have written.
     */
    page?: { pageId: number; revisionId: number; wikitext: string };
}

/** A wiki that records what was asked of it, so the tests can assert on what was *not* fetched. */
function fakeWiki(pages: FakePage[], files: { name: string; sha1: string }[] = [], categories: FakeCategory[] = []) {
    const fetched: string[][] = [];
    const downloaded: string[] = [];
    /** Every upstream search this fake was asked, so a test can check that one was — or was not. */
    const searched: string[] = [];
    /** Which categories were asked for their membership, so a test can prove one was *not*. */
    const memberCalls: string[] = [];
    /** Every batch of names asked "does this category have a page, and at what revision?". */
    const describeCalls: string[][] = [];
    /** Every page asked when it was created, so a test can prove it is asked once and not per pass. */
    const firstEdits: string[] = [];
    /** Every batch asked "what revision is this page at now?" — the check an open makes. */
    const stubbed: string[][] = [];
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
                    size: 3,
                    uploadedAt: "2026-08-12T09:00:00Z"
                }));
        },
        /** When the page was created. One call per page the mirror stores text for (ADR 0184). */
        async firstEditedAt(title: string): Promise<string | undefined> {
            firstEdits.push(title);
            return "2019-03-04T11:00:00Z";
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
        /** The per-page update check: what these pages are at now, without their text. */
        async pageStubs(titles: string[]): Promise<WikiPageStub[]> {
            stubbed.push([...titles]);
            return pages
                .filter((page) => titles.includes(page.title))
                .map(({ title, pageId, revisionId, redirect, editedAt }) => ({
                    title,
                    pageId,
                    revisionId,
                    editedAt: editedAt ?? "2026-08-13T10:00:00Z",
                    redirect: redirect === true
                }));
        },
        async fetchPages(titles: string[]): Promise<WikiPageContent[]> {
            fetched.push([...titles]);
            const articles = pages
                .filter((page) => titles.includes(page.title))
                .map(({ title, pageId, revisionId, wikitext, editedAt }) => ({
                    title,
                    pageId,
                    revisionId,
                    wikitext,
                    editedAt: editedAt ?? "2026-08-13T10:00:00Z"
                }));
            // A `Category:` page is a page like any other as far as the API is concerned: same
            // request, same batch, and missing for the categories nobody described.
            const described = categories.flatMap((category) =>
                category.page && titles.includes(`Category:${category.name}`)
                    ? [
                          {
                              title: `Category:${category.name}`,
                              pageId: category.page.pageId,
                              revisionId: category.page.revisionId,
                              wikitext: category.page.wikitext,
                              editedAt: "2026-08-13T10:00:00Z"
                          }
                      ]
                    : []
            );
            return [...articles, ...described];
        },
        async listCategories(limit: number): Promise<WikiCategoryStub[]> {
            return categories
                .slice(0, limit)
                .map((category) => ({ name: category.name, size: category.members.length }));
        },
        async categoryMembers(name: string, limit: number): Promise<WikiCategoryMember[]> {
            memberCalls.push(name);
            const category = categories.find((entry) => entry.name === name);
            return (category?.members ?? []).slice(0, limit).map((title) => {
                const subcategory = title.startsWith("Category:");
                // Page ids match the fake's own pages, so a member resolves to the container the
                // listing pass made for it — which is the whole thing the links are built from.
                return {
                    pageId: subcategory ? 0 : (pages.find((page) => page.title === title)?.pageId ?? -1),
                    title,
                    kind: subcategory ? ("subcat" as const) : ("page" as const)
                };
            });
        },
        async categoryPages(names: string[]): Promise<WikiCategoryPageStub[]> {
            describeCalls.push([...names]);
            return categories.flatMap((category) =>
                category.page && names.includes(category.name)
                    ? [
                          {
                              name: category.name,
                              pageId: category.page.pageId,
                              revisionId: category.page.revisionId,
                              editedAt: "2026-08-13T10:00:00Z"
                          }
                      ]
                    : []
            );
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
        stubbed,
        searched,
        downloaded,
        memberCalls,
        describeCalls,
        firstEdits,
        /** The pages themselves, so a test can move one on and run another pass over it. */
        pages,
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

    it("records the main page on the site, and lists it even when the window does not reach it", async () => {
        const platform = fakePlatform();
        const site = platform.make({
            type: "mediawiki-site",
            title: "Wiki",
            config: { url: "http://wiki.test", pages: 1 }
        });
        const wiki = fakeWiki([
            { title: "Recent", pageId: 7, revisionId: 70, wikitext: "new" },
            { title: "Main Page", pageId: 1, revisionId: 10, wikitext: "Welcome" }
        ]);
        const source: WikiSource = {
            ...wiki.source,
            async mainPage() {
                return { pageId: 1, title: "Main Page", revisionId: 10, editedAt: "", redirect: false };
            }
        };

        await new WikiMirror({ client: platform.client, logger, connect: () => source }).syncSite(site.id);

        const main = pageNamed(platform, "Main Page");
        expect(platform.containers.get(site.id)?.config).toMatchObject({ mainPageId: main.id });
        expect(main.config).toMatchObject({ pageId: 1, revisionId: 0, latestRevisionId: 10 });
        // A row, not a fetch: the text comes when somebody opens the site.
        expect(wiki.fetched).toEqual([]);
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

    /**
     * **A page has two dates and they are the wiki's** (ADR 0184): when somebody created it, and the
     * revision it is at now. Neither is when this instance happened to list or read it, which is the
     * same minute for every page of a site somebody added this morning.
     *
     * The creation date is the one that costs something — MediaWiki will not batch `rvdir=newer`, so
     * it is one request for one page — which is why it is asked when the text is stored and not on
     * the listing pass, and why it is asked once.
     */
    it("dates a page by its first revision and its latest, asking for the first only once", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            {
                title: "Note (software)",
                pageId: 2,
                revisionId: 2,
                editedAt: "2026-08-13T10:00:00Z",
                wikitext: "'''Note''' is a platform."
            }
        ]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        const listed = pageNamed(platform, "Note (software)");
        // The listing knows the latest revision and nothing about the beginning, so it says only that.
        expect(listed.sourceUpdatedAt).toBe("2026-08-13T10:00:00Z");
        expect(listed.sourceCreatedAt).toBeNull();
        expect(wiki.firstEdits).toEqual([]);

        await mirror.loadPage(listed.id);
        const read = platform.containers.get(listed.id)!;
        expect(read.sourceCreatedAt).toBe("2019-03-04T11:00:00Z");
        expect(read.sourceUpdatedAt).toBe("2026-08-13T10:00:00Z");
        expect(wiki.firstEdits).toEqual(["Note (software)"]);

        // Read again — a newer revision, a second fetch — and the wiki is not asked again when the
        // page was created, because that is the one fact about a page that cannot change.
        wiki.pages[0]!.revisionId = 3;
        wiki.pages[0]!.editedAt = "2026-09-01T08:00:00Z";
        await mirror.syncSite(site.id);
        await mirror.loadPage(listed.id);
        expect(wiki.firstEdits).toEqual(["Note (software)"]);
        expect(platform.containers.get(listed.id)!.sourceUpdatedAt).toBe("2026-09-01T08:00:00Z");
    });

    /**
     * Security review 2026-12-14, H4: `wikiTitle` is in `config`, and a row whose title names another
     * page than its id would be filled with that page, fetched with the owner's credential.
     */
    it("fills a row only with the page its id names", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([
            { title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" },
            { title: "Payroll", pageId: 9, revisionId: 9, wikitext: "Salaries" }
        ]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });
        await mirror.syncSite(site.id);
        const glossary = pageNamed(platform, "Glossary");

        // A title pointed elsewhere, id kept: the wiki's answer is another page, and it is not stored.
        await platform.client.updateContainer(glossary.id, {
            config: { ...(glossary.config as Record<string, unknown>), wikiTitle: "Payroll" }
        });
        expect(await mirror.loadPage(glossary.id)).toMatchObject({ fetched: false });
        expect(platform.content.has(glossary.id)).toBe(false);

        // No id at all: nothing to check the title against, so nothing is fetched.
        await platform.client.updateContainer(glossary.id, { config: { wikiTitle: "Payroll" } });
        await expect(mirror.loadPage(glossary.id)).rejects.toThrow(/no wiki id/);
        expect(platform.content.has(glossary.id)).toBe(false);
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
        // Asked both times and read once, which is the bargain: the check is a revision id, and a
        // page nobody edited costs that and nothing else.
        expect(wiki.stubbed).toEqual([["Glossary"], ["Glossary"]]);
    });

    /**
     * **Opening a page asks the wiki about that page**, which is the whole of this change.
     *
     * Before it, freshness was whatever the last listing pass had written: a page edited upstream
     * read as current until the five-minute sweep came round, and opening it again did not help
     * because opening it consulted `config` rather than the wiki. Note what this test does *not* do —
     * there is no `syncSite` between the edit and the second open, so nothing but the open itself can
     * have noticed.
     */
    it("reads a page again when the wiki has moved past it, without waiting for a listing pass", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        const glossary = pageNamed(platform, "Glossary");
        await mirror.loadPage(glossary.id);
        expect(platform.content.get(glossary.id)).toBe("## Terms\n");

        // Somebody edits it on the wiki. The listing pass is not run.
        wiki.pages[0]!.revisionId = 6;
        wiki.pages[0]!.editedAt = "2026-09-21T09:00:00Z";
        wiki.pages[0]!.wikitext = "== Terms ==\n\nA '''page''' is a page.";

        const reopened = await mirror.loadPage(glossary.id);

        expect(reopened).toEqual({ fetched: true, upToDate: false });
        expect(platform.content.get(glossary.id)).toBe("## Terms\n\nA **page** is a page.\n");
        expect(readPage(platform.containers.get(glossary.id)!)).toMatchObject({ revisionId: 6, latestRevisionId: 6 });
        // The row carries the wiki's date for the new revision, not this instance's clock (ADR 0184).
        expect(platform.containers.get(glossary.id)!.sourceUpdatedAt).toBe("2026-09-21T09:00:00Z");
        expect(wiki.fetched).toEqual([["Glossary"], ["Glossary"]]);
        // One page asked about, and no listing: an open is about the page somebody opened.
        expect(wiki.stubbed).toEqual([["Glossary"], ["Glossary"]]);
        expect(wiki.listCalls).toBe(1);
    });

    /**
     * A wiki that cannot be reached is a reason to show what is stored, not to take a page away.
     *
     * The check is an extra request on a path that used to make none, so its failure mode is the part
     * worth pinning down: a reader with a mirrored page in front of them gets the page, and the only
     * trace is a line in the log.
     */
    it("keeps showing the stored page when the wiki cannot be checked", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        const glossary = pageNamed(platform, "Glossary");
        await mirror.loadPage(glossary.id);

        wiki.source.pageStubs = async () => {
            throw new Error("the wiki is down");
        };
        const reopened = await mirror.loadPage(glossary.id);

        expect(reopened).toEqual({ fetched: false, upToDate: true });
        expect(platform.content.get(glossary.id)).toBe("## Terms\n");
    });

    /**
     * A page that became a `#REDIRECT` is the listing pass's business, not an open's.
     *
     * A redirect never becomes a container — it is an entry in the site's `redirects` map — so the one
     * thing an open must not do is fetch a signpost into the row that used to be the page. It leaves
     * it alone and the next pass sorts it out.
     */
    it("leaves a page that has turned into a redirect to the listing pass", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        const glossary = pageNamed(platform, "Glossary");
        await mirror.loadPage(glossary.id);

        wiki.pages[0]!.revisionId = 6;
        wiki.pages[0]!.redirect = true;
        wiki.pages[0]!.wikitext = "#REDIRECT [[Terms]]";

        const reopened = await mirror.loadPage(glossary.id);

        expect(reopened).toEqual({ fetched: false, upToDate: true });
        expect(platform.content.get(glossary.id)).toBe("## Terms\n");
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

    it("does not mirror again because the credential could not be read", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki([{ title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });
        platform.secrets.password = "set";
        await mirror.syncSite(site.id);

        // The platform not answering is not a credential taken away: read as "none", it used to
        // start a pass for every event while it lasted.
        platform.client.getSecrets = async () => {
            throw new Error("The platform answered 503");
        };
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
        // Dated by the upload the wiki reports, not by the afternoon the bytes were fetched — a
        // drawer of pictures sorted by date is otherwise every picture at once (ADR 0184).
        expect(file.sourceCreatedAt).toBe("2026-08-12T09:00:00Z");
        expect(file.sourceUpdatedAt).toBe("2026-08-12T09:00:00Z");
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

/**
 * Categories, which are an index over the mirror rather than more of it (the folders hold `link`
 * containers, not pages). The properties worth holding: a page stays in exactly one place however
 * many categories file it, the folders cost one extra request when nothing changed, and a category
 * that reorganises upstream reorganises here rather than accumulating.
 */
/**
 * The reader's own question, asked of the container the mirror wrote (ADR 0023).
 *
 * These cross the wire on purpose. Everything above tests what the service does with a wiki; this
 * tests what the **page view** makes of the result, because the two had drifted and the gap was
 * invisible from either side alone. `WikiMirror` has always kept two marks — `revisionId` for the
 * text and `filesAt` for the pictures — and `PageView.fetchIfMissing`, the only thing in the product
 * that ever asks the wiki for a page, compared the first and had never heard of the second. So a
 * page whose text was current read as finished with none of its files here, on every open, for ever.
 *
 * "Fetch every page's text" is that state for a whole site, and ADR 0023 says an instance runs it
 * once per site so the agent can read the wiki at all. The service would have fetched the pictures
 * the moment anybody asked; nobody asked.
 */
describe("whether a page still has something to fetch", () => {
    const wikiPages: FakePage[] = [
        { title: "Export pipeline", pageId: 2, revisionId: 2, wikitext: "[[File:Diagram.png|thumb|How it fits]]" },
        { title: "Glossary", pageId: 5, revisionId: 5, wikitext: "== Terms ==" }
    ];

    it("says a text-only page is not done, which is what makes opening it fetch the pictures", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(wikiPages, [{ name: "Diagram.png", sha1: "aaa" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.fetchEverything(site.id, { withFiles: false, job: fakeJob() });

        const page = readPage(pageNamed(platform, "Export pipeline"));
        expect(hasText(page)).toBe(true);
        // The half that was never read. Both together are what `fetchIfMissing` consults.
        expect(hasFiles(page)).toBe(false);
        expect(isMirrored(page)).toBe(false);
    });

    it("says a page with no pictures is done, so it is not re-read for ever looking for some", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(wikiPages, [{ name: "Diagram.png", sha1: "aaa" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.fetchEverything(site.id, { withFiles: false, job: fakeJob() });

        // `Glossary` embeds nothing, so a text-only fetch already finished it — the mirror stamps
        // `filesAt` for a page with no files whichever menu item asked.
        expect(isMirrored(readPage(pageNamed(platform, "Glossary")))).toBe(true);
    });

    it("is what opening the page acts on: the picture arrives and the link becomes an embed", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(wikiPages, [{ name: "Diagram.png", sha1: "aaa" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });
        await mirror.fetchEverything(site.id, { withFiles: false, job: fakeJob() });
        const pageId = pageNamed(platform, "Export pipeline").id;
        expect(platform.content.get(pageId)).toContain("http://wiki.test/index.php/File%3ADiagram.png");

        // What the view does when the container says there is something missing.
        await mirror.loadPage(pageId);

        expect(wiki.downloaded).toEqual(["Diagram.png"]);
        const file = [...platform.containers.values()].find((container) => container.type === "file")!;
        expect(platform.content.get(pageId)).toContain(`!embed[${file.id}]{mode=embed}`);
        expect(isMirrored(readPage(pageNamed(platform, "Export pipeline")))).toBe(true);
    });

    it("says a page nobody has opened is not done, which is the case that always worked", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(wikiPages, [{ name: "Diagram.png", sha1: "aaa" }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);

        const listed = readPage(pageNamed(platform, "Export pipeline"));
        expect(hasText(listed)).toBe(false);
        expect(isMirrored(listed)).toBe(false);
    });
});

describe("the category folders", () => {
    const articles: FakePage[] = [
        { title: "Note (software)", pageId: 1, revisionId: 1, wikitext: "[[Category:Software]]" },
        { title: "Export pipeline", pageId: 2, revisionId: 2, wikitext: "[[Category:Internal]]" },
        { title: "Glossary", pageId: 3, revisionId: 3, wikitext: "[[Category:Internal]]" }
    ];

    /** The folders under a site's `Categories` drawer, by name. */
    function foldersOf(platform: ReturnType<typeof fakePlatform>): Map<string, Container> {
        const found = new Map<string, Container>();
        for (const container of platform.containers.values()) {
            if (container.type === "mediawiki-category") {
                found.set(container.title, container);
            }
        }
        return found;
    }

    /** What one folder links to, as the titles of the containers the links point at. */
    function linkedTitles(platform: ReturnType<typeof fakePlatform>, folderId: string): string[] {
        return [...platform.containers.values()]
            .filter((c) => c.type === "link" && c.parentId === folderId)
            .map((link) => platform.containers.get(link.linkTo!)?.title ?? "?")
            .sort();
    }

    it("makes a folder per category, holding a link to each page filed under it", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(
            articles,
            [],
            [
                { name: "Internal", members: ["Export pipeline", "Glossary"] },
                { name: "Software", members: ["Note (software)"] }
            ]
        );
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);

        const folders = foldersOf(platform);
        expect([...folders.keys()].sort()).toEqual(["Internal", "Software"]);
        expect(linkedTitles(platform, folders.get("Internal")!.id)).toEqual(["Export pipeline", "Glossary"]);
        expect(linkedTitles(platform, folders.get("Software")!.id)).toEqual(["Note (software)"]);
    });

    it("leaves the pages where they are: a category holds links, not the pages themselves", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        // The same page in two categories, which is the case a tree cannot hold and links can.
        const wiki = fakeWiki(
            articles,
            [],
            [
                { name: "Internal", members: ["Note (software)"] },
                { name: "Software", members: ["Note (software)"] }
            ]
        );
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);

        // Mirrored once, still under the site — not moved into either folder, and not duplicated.
        const rows = pagesOf(platform).filter((page) => page.title === "Note (software)");
        expect(rows).toHaveLength(1);
        expect(rows[0]!.parentId).toBe(site.id);

        const folders = foldersOf(platform);
        for (const name of ["Internal", "Software"]) {
            expect(linkedTitles(platform, folders.get(name)!.id)).toEqual(["Note (software)"]);
        }
    });

    it("links a subcategory to the folder mirroring it, so the wiki's graph survives the tree", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(
            articles,
            [],
            [
                { name: "Internal", members: ["Export pipeline", "Category:Software"] },
                { name: "Software", members: ["Note (software)"] }
            ]
        );
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);

        const folders = foldersOf(platform);
        expect(linkedTitles(platform, folders.get("Internal")!.id)).toEqual(["Export pipeline", "Software"]);
    });

    it("mirrors what the `Category:` page says, as the folder's description", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(
            articles,
            [],
            [
                {
                    name: "Internal",
                    members: ["Export pipeline", "Glossary"],
                    page: {
                        pageId: 40,
                        revisionId: 4,
                        wikitext: "Pages about how this team works.\n\nSee [[Glossary]].\n\n[[Category:Software]]"
                    }
                },
                // Nobody ever wrote a page for this one, which is the ordinary case on a wiki.
                { name: "Software", members: ["Note (software)"] }
            ]
        );
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);

        const folders = foldersOf(platform);
        // Markdown, like a page's text: the wikitext is translated once, by the mirror.
        expect(folders.get("Internal")!.config).toMatchObject({
            categoryName: "Internal",
            revisionId: 4,
            description: "Pages about how this team works.\n\nSee [Glossary](http://wiki.test/index.php/Glossary).",
            // What the category is itself filed under, lifted out of the prose as it is for a page.
            categories: ["Software"]
        });
        // A category with no page of its own is a folder and no more, and says so by having no
        // description rather than by having an empty one nobody wrote.
        expect(folders.get("Software")!.config).not.toHaveProperty("description");
    });

    it("does not read a category's description again when the wiki has not changed it", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const categories: FakeCategory[] = [
            {
                name: "Internal",
                members: ["Export pipeline"],
                page: { pageId: 40, revisionId: 4, wikitext: "How this team works." }
            }
        ];
        const wiki = fakeWiki(articles, [], categories);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        expect(wiki.fetched).toEqual([["Category:Internal"]]);

        // The second pass asks which revision each description is at — one request for the window —
        // and reads none of them, exactly as the page listing does.
        await mirror.syncSite(site.id);
        expect(wiki.fetched).toEqual([["Category:Internal"]]);
        expect(wiki.describeCalls).toEqual([["Internal"], ["Internal"]]);

        // Edited on the wiki: the revision moves, and only then is the text read again.
        categories[0]!.page = { pageId: 40, revisionId: 5, wikitext: "How this team works, revised." };
        await mirror.syncSite(site.id);
        expect(wiki.fetched).toEqual([["Category:Internal"], ["Category:Internal"]]);
        expect(foldersOf(platform).get("Internal")!.config).toMatchObject({
            revisionId: 5,
            description: "How this team works, revised."
        });
    });

    it("forgets a description when the wiki's `Category:` page is deleted", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const categories: FakeCategory[] = [
            {
                name: "Internal",
                members: ["Export pipeline"],
                page: { pageId: 40, revisionId: 4, wikitext: "How this team works." }
            }
        ];
        const wiki = fakeWiki(articles, [], categories);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        delete categories[0]!.page;
        await mirror.syncSite(site.id);

        const folder = foldersOf(platform).get("Internal")!;
        // The folder stays — the filing is still there, and deleting it would take an ACL and a URL
        // with it — but prose the wiki no longer has must not be attributed to it.
        expect(folder.config).not.toHaveProperty("description");
        expect(folder.config).toMatchObject({ categoryName: "Internal", revisionId: 0 });
        expect(linkedTitles(platform, folder.id)).toEqual(["Export pipeline"]);
    });

    it("does not ask what is in a category whose size has not moved", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const categories = [{ name: "Internal", members: ["Export pipeline", "Glossary"] }];
        const wiki = fakeWiki(articles, [], categories);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        expect(wiki.memberCalls).toEqual(["Internal"]);

        // A second pass over a wiki nobody edited: the listing still reports the size, and that is
        // enough to know the membership cannot have changed.
        await mirror.syncSite(site.id);
        expect(wiki.memberCalls).toEqual(["Internal"]);

        // A page filed under it upstream moves the count, and only then is it read again.
        categories[0]!.members.push("Note (software)");
        await mirror.syncSite(site.id);
        expect(wiki.memberCalls).toEqual(["Internal", "Internal"]);
    });

    it("drops the link for a page unfiled upstream rather than accumulating", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const categories = [{ name: "Internal", members: ["Export pipeline", "Glossary"] }];
        const wiki = fakeWiki(articles, [], categories);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);
        categories[0]!.members = ["Note (software)"];
        await mirror.syncSite(site.id);

        const folder = foldersOf(platform).get("Internal")!;
        expect(linkedTitles(platform, folder.id)).toEqual(["Note (software)"]);
        expect(folder.config).toMatchObject({ categoryName: "Internal", size: 1, linked: 1 });
    });

    it("says how much of a category is here, when the rest is outside the window", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        // Two of the three members are pages this mirror has never heard of.
        const wiki = fakeWiki(
            articles,
            [],
            [{ name: "Internal", members: ["Glossary", "Retired designs", "Old runbook"] }]
        );
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);

        const folder = foldersOf(platform).get("Internal")!;
        expect(linkedTitles(platform, folder.id)).toEqual(["Glossary"]);
        expect(folder.config).toMatchObject({ size: 3, linked: 1 });
    });

    it("records the folder ids on the site, so a page's chips have somewhere to go", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const wiki = fakeWiki(articles, [], [{ name: "Internal", members: ["Glossary"] }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);

        const ids = (platform.containers.get(site.id)!.config as { categoryIds: Record<string, string> }).categoryIds;
        expect(ids.Internal).toBe(foldersOf(platform).get("Internal")!.id);
    });

    it("grows no drawer at all on a wiki that files nothing", async () => {
        const platform = fakePlatform();
        const site = siteWith(platform);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => fakeWiki(articles).source });

        await mirror.syncSite(site.id);

        expect([...platform.containers.values()].some((c) => c.type === "mediawiki-categories")).toBe(false);
    });

    it("leaves categories off entirely when the site says 0", async () => {
        const platform = fakePlatform();
        const site = platform.make({
            type: "mediawiki-site",
            title: "Wiki",
            config: { url: "http://wiki.test", pages: 200, categories: 0 }
        });
        const wiki = fakeWiki(articles, [], [{ name: "Internal", members: ["Glossary"] }]);
        const mirror = new WikiMirror({ client: platform.client, logger, connect: () => wiki.source });

        await mirror.syncSite(site.id);

        expect(foldersOf(platform).size).toBe(0);
        expect(wiki.memberCalls).toEqual([]);
    });
});

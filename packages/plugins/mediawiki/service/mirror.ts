import { MediaWikiSource } from "./mediawiki.js";
import { toMarkdown } from "./markdown.js";
import {
    readSettings,
    type WikiCategoryMember,
    type WikiCategoryPageStub,
    type WikiCategoryStub,
    type WikiFileInfo,
    type WikiPageContent,
    type WikiPageStub,
    type WikiSiteSettings,
    type WikiSource
} from "./source.js";
import { embeddedFiles, parseWikitext, type WikiPageAst } from "./wikitext.js";
import { PAGE_FORMAT, articleUrl, normaliseTitle } from "../src/lib/config.js";
import { WarnOnce, sameConfig } from "@note/plugin-sdk-server";
import type { JobControl, Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";

/**
 * Mirroring a MediaWiki site into the tree (§7.8): site → page.
 *
 * Deliberately the same shape as the mail and chat mirrors, down to the locking, because it is the
 * same job: read somebody else's system, make containers out of it, never fetch everything, and be
 * safe to run again at any moment. What differs is only what the upstream calls things — and that
 * this one has no way back. Nothing in this file writes to the wiki.
 *
 * **The containers are the state.** No cursor file, no local database — what revision a page was
 * mirrored at is `config.revisionId` on the page container, and what the wiki currently has is
 * `config.latestRevisionId`. The two being equal is the whole definition of "this page is mirrored".
 * A restarted service reconciles from the tree.
 *
 * **A pass lists; it does not read** (ADR 0023). Adding a site fetches the page *list* — ids,
 * titles, revision ids, no text — and makes a row per page. Nothing has content until somebody opens
 * it, which fetches that one page, or until somebody asks for the whole wiki from the context menu,
 * which fetches it slowly and can be stopped. A company wiki has tens of thousands of pages and this
 * is a mirror, not a fork; what the old shape did on connect was download all of them, pictures and
 * all, because that is what "mirror everything that changed" means when nothing has been mirrored.
 *
 * **The update check is still a revision-id comparison** (§7.8's "periodic update check"), and it now
 * applies only to pages that *have* been fetched: one request returns the window's current revision
 * ids, and a page whose stored id still matches is not read again. On a wiki where nothing changed, a
 * pass is one request and no writes.
 *
 * **It is asked twice, on two timescales, and that is deliberate.** The pass above is a sweep over the
 * whole window every five minutes; `loadPage` asks the same question about the single page somebody
 * just opened, before deciding whether to fetch it. Without the second one, a page's freshness was
 * only ever as good as the last sweep — a page edited on the wiki a minute ago read as current, and
 * opening it again did not help, because opening it consulted `config` and not the wiki. One page's
 * revision id is a few hundred bytes, so the reader's copy is checked at the moment a reader is
 * actually looking at it, and the sweep goes on catching everything nobody has open.
 *
 * **What is stored is markdown** (`markdown.ts`), translated at fetch time. A page is then a document
 * like any other to everything downstream — sections, search, the agent, an embed in somebody's notes
 * — and none of that has to know what `{|` means.
 */

export interface WikiPageConfig {
    pageId: number;
    /**
     * The revision whose text is stored here, or 0 for a page that has only ever been listed.
     *
     * The difference between this and {@link latestRevisionId} is the entire lazy mirror: equal means
     * there is nothing to do, different means this page's text is missing or out of date, and which
     * of the two it is nobody downstream has to care about.
     */
    revisionId: number;
    /** What the wiki said the current revision was, as of the last listing pass. */
    latestRevisionId: number;
    /**
     * The revision whose *pictures* were mirrored, when they have been.
     *
     * Separate from {@link revisionId} because the two are asked for separately: "fetch all the
     * pages" takes the text of everything and no files at all, and the difference has to survive
     * until somebody asks for the files as well. Absent means the embeds in this page are links to
     * the wiki rather than containers.
     */
    filesAt?: number;
    /** The conversion this page's markdown was written with — `PAGE_FORMAT` in `src/lib/config.ts`. */
    format?: number;
    /** The upstream title, kept because the container's own title is what the user may rename. */
    wikiTitle: string;
    editedAt: string;
    /** `[[Category:X]]`, which is metadata about the page rather than part of what it says. */
    categories: string[];
}

/**
 * What a category folder remembers about itself.
 *
 * `size` is the whole update check, and it is why mirroring a wiki's categories does not multiply the
 * cost of a pass: the listing reports every category's membership count in the same request that
 * names them, so a category whose count has not moved is not asked what is in it. A wiki where nobody
 * filed anything new is one extra request per pass, not one per category.
 */
export interface WikiCategoryConfig {
    /** The name without its namespace, which is also the key the listing is reconciled against. */
    categoryName: string;
    /** What the wiki said this category holds, as of the last listing pass. */
    size: number;
    /**
     * How many of those are actually here, as links.
     *
     * Almost never equal to {@link size}, and honestly so: the mirror keeps a window of the wiki, a
     * category spans the whole of it, and the files it also counts are deliberately not linked. The
     * difference is "the rest of this category is on the wiki", which is the truth about every folder
     * in this drawer.
     */
    linked: number;
    /**
     * The `Category:` page's id, when the wiki has one at all.
     *
     * Absent for a category that exists only because pages file themselves under it, which is most
     * of them: a category is filing first and a page second, and the page is optional.
     */
    pageId?: number;
    /**
     * The revision the stored {@link description} was read at; 0 when the wiki has no page for this
     * category. The update check, exactly as `revisionId` is for a page.
     */
    revisionId?: number;
    /** When the description page was last edited on the wiki. */
    editedAt?: string;
    /**
     * What the `Category:` page says, as markdown.
     *
     * **Config rather than a `document@1` of its own**, which is the one decision in this file that
     * needs its reason written down. A category's *text* is its description **and** what is filed
     * under it — the second half is why anybody opens a category at all — and the platform's
     * projection door answers a type declaring `document@1` with the document and nothing else
     * (`text.ts`). Declaring one would therefore have made every category without a description
     * project as the empty string, which is most of them, and taken the member list away from the
     * agent for the ones that do have prose. The service answers `container.toText` with both halves
     * instead, and this is where the first half is kept.
     *
     * Small on purpose, and capped at {@link maxDescription}: config travels with the container to
     * every browser that can see the row, and a category page that is secretly an index of the whole
     * wiki is not a thing to put in a tree listing.
     */
    description?: string;
    /** `[[Category:X]]` on the description page: what this category is itself filed under. */
    categories?: string[];
}

/**
 * How much of a `Category:` page is kept here.
 *
 * A description is a paragraph or two — that is what the genre is — and the ones that are not are
 * hand-written indexes of a whole wiki, which the tree below the folder already holds properly. The
 * rest of it is one click away on the wiki, which is where it is written.
 */
const maxDescription = 8_000;

/** The entries of a stored record whose values are numbers — the rest were written by something else. */
function numbersOf(record: Record<string, unknown>): Record<string, number> {
    const numbers: Record<string, number> = {};
    for (const [key, value] of Object.entries(record)) {
        if (typeof value === "number") {
            numbers[key] = value;
        }
    }
    return numbers;
}

/** What one page of a bulk fetch is: the container to fill, and the title to ask the wiki for. */
interface Pending {
    container: Container;
    title: string;
}

/** A site's redirect bookkeeping, as the listing pass reads and amends it. */
interface RedirectBook {
    /** Redirect page id to the revision it was last read at, as the site stored it. */
    seen: Record<string, unknown>;
    /** Redirect title to the title it points at. */
    targets: Record<string, string>;
    /** Redirect page id to the revision it was last read at, numbers only, as the pass will store it. */
    revisions: Record<string, number>;
}

/** The redirect bookkeeping a site carries in its config, copied so the pass can amend it. */
function redirectBookOf(site: Container): RedirectBook {
    // What revision each known redirect was last read at. A redirect deliberately never
    // becomes a container, so the containers cannot answer "has this one moved?" — and a
    // question with no answer read as "yes, every time", which is what made a pass always
    // find something to fetch and always write.
    const seenRedirects = recordAt(configOf(site), "redirectRevisions");
    const redirects: Record<string, string> = {
        ...(recordAt(configOf(site), "redirects") as Record<string, string>)
    };
    const redirectRevisions = numbersOf(seenRedirects);
    return { seen: seenRedirects, targets: redirects, revisions: redirectRevisions };
}

/** What the listing pass made of the stubs. */
interface ListingRows {
    /** Every page container under this site once the loop below has run, by upstream page id. */
    mirrored: Map<number, Container>;
    /** Redirects whose text has to be read to learn where they now point. */
    signposts: WikiPageStub[];
    /** Mirrored pages the wiki has moved on from. */
    stale: Pending[];
    /** How many pages this listing added rows for. */
    listed: number;
}

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

function numberAt(container: Container, key: string): number | undefined {
    const value = configOf(container)[key];
    return typeof value === "number" ? value : undefined;
}

function recordAt(config: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = config[key];
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * Container id to the title to label its link with, for every member of a category the mirror holds:
 * a subcategory by its folder, a page by its row. Members it does not hold are left out; a container
 * named twice is kept once, at its first position.
 */
function wantedLinks(
    members: WikiCategoryMember[],
    pages: Map<number, Container>,
    folders: Map<string, Container>
): Map<string, string> {
    const wanted = new Map<string, string>();
    for (const member of members) {
        if (member.kind === "subcat") {
            const child = folders.get(member.title.replace(/^Category:\s*/i, ""));
            if (child) {
                wanted.set(child.id, child.title);
            }
            continue;
        }
        const page = pages.get(member.pageId);
        if (page) {
            wanted.set(page.id, page.title);
        }
    }
    return wanted;
}

/** `Category:Internal` → `Internal`, whatever the wiki calls namespace 14 in its own language. */
function stripNamespace(title: string): string {
    return title.replace(/^[^:]*:/, "");
}

/** A description, cut where it stops being one. The rest is on the wiki, one click away. */
function cap(markdown: string): string {
    const text = markdown.trim();
    return text.length <= maxDescription ? text : `${text.slice(0, maxDescription).trimEnd()}\n\n…`;
}

/** The upstream title a page container stands for, which is not the row's title once it is renamed. */
function titleOf(container: Container): string {
    const value = configOf(container).wikiTitle;
    return typeof value === "string" && value ? value : container.title;
}

/** Whether the text stored for a page is the revision the wiki currently has. */
function isCurrent(container: Container): boolean {
    const stored = numberAt(container, "revisionId") ?? 0;
    return stored > 0 && stored === (numberAt(container, "latestRevisionId") ?? 0);
}

/** Whether this page's pictures were mirrored at the revision whose text is stored. */
function hasFiles(container: Container): boolean {
    const stored = numberAt(container, "revisionId") ?? 0;
    return stored > 0 && numberAt(container, "filesAt") === stored;
}

/**
 * Whether two configs say the same thing, so a pass that changed nothing writes nothing.
 *
 * `sameConfig` and not `JSON.stringify`, because the left side has been through Postgres `jsonb` and
 * come back with its keys in a different order — see the note on `sameConfig` itself.
 */
function same(left: unknown, right: unknown): boolean {
    return sameConfig(left, right);
}

/**
 * Whether a date the wiki reports is a different instant from the one the container already holds.
 *
 * **Compared as instants and not as strings**, which is the whole reason this is a function: MediaWiki
 * writes `2019-03-04T11:00:00Z` and the platform reads its own column back as
 * `2019-03-04T11:00:00.000Z`, so a string comparison is unequal every time and every page in the
 * window is rewritten on every pass — the self-triggering write this mirror has been caught in before.
 */
function movedOn(stored: string | null, reported: string | undefined): boolean {
    if (!reported) {
        return false;
    }
    return stored === null || Date.parse(stored) !== Date.parse(reported);
}

/**
 * The settings a pass actually depends on, as one string.
 *
 * Every pass writes `lastCheckedAt` back to the site, and that write is an update event like any
 * other — so a service that re-mirrors on "the site changed" re-mirrors because it just mirrored,
 * forever. Comparing this instead means the event only does something when the *connection* changed.
 * A password lives in secrets and is not in here: changing one waits for the next scheduled pass,
 * which is a five-minute delay on a rare action, and is worth not reopening the loop for. `auth` is,
 * though — it is ordinary configuration, and switching a wiki from anonymous to signed-in is the one
 * change somebody makes *while watching the tree* to see whether it worked.
 */
/**
 * A short, one-way digest of a credential, for noticing that it changed.
 *
 * Not a security boundary and not trying to be one — it never leaves the process, and the thing it
 * guards against is a *comparison* holding a password in memory longer than the pass that read it.
 */
function hash(value: string): string {
    let digest = 0;
    for (let index = 0; index < value.length; index += 1) {
        digest = (Math.imul(digest, 31) + value.charCodeAt(index)) | 0;
    }
    return digest.toString(36);
}

function fingerprint(config: Record<string, unknown>): string {
    return JSON.stringify([
        config.url,
        config.auth,
        config.username,
        config.namespace,
        config.pages,
        config.categories
    ]);
}

export interface MirrorDeps {
    client: PluginServiceClient;
    logger: Logger;
    /** Injected so the mirror can be tested against a fake wiki. */
    connect?: (settings: ReturnType<typeof readSettings>) => WikiSource;
}

/** What a bulk fetch did, for the message the menu item ends with. */
export interface FetchReport {
    pages: number;
    files: number;
    /** Pages left unfetched because somebody stopped the job. */
    remaining: number;
    cancelled: boolean;
}

/**
 * Mirrors MediaWiki sites into containers: the page listing, the text of pages that have been read,
 * categories and files, one queue of writes per site.
 */
export class WikiMirror {
    /** One pass per site at a time; see the mail mirror, where the overlapping-pass bug was found. */
    private readonly running = new Map<string, Promise<void>>();
    /** What each site was last mirrored with, so our own bookkeeping write is not read as a change. */
    private readonly mirroredWith = new Map<string, string>();
    /**
     * Everything that writes about one site, in a queue of its own.
     *
     * Three things do now — the poll, a reader opening a page, and a bulk fetch working through the
     * site — and they must not be in the same page at the same time. All three read "what is already
     * stored", decide what is missing and create it, so overlapping them creates one page twice. The
     * chat mirror learned this as a room mirrored at double length; here it would be a duplicated
     * tree, which is worse, because a page has an ACL and a URL.
     */
    private readonly chain = new Map<string, Promise<unknown>>();

    /** Said once per container and reason, not on every pass: see {@link WarnOnce}. */
    private readonly unconfigured: WarnOnce;

    constructor(private readonly deps: MirrorDeps) {
        this.unconfigured = new WarnOnce(deps.logger);
    }

    /** Runs `work` after everything else queued for this site, whether that succeeded or not. */
    private serialize<T>(siteId: string, work: () => Promise<T>): Promise<T> {
        const previous = this.chain.get(siteId) ?? Promise.resolve();
        const next = previous.then(work, work);
        this.chain.set(
            siteId,
            next.catch(() => undefined)
        );
        return next;
    }

    /**
     * Mirror because the site container changed — but only if what changed matters.
     *
     * A site is mirrored when it appears and when it is pointed somewhere new. It is *not* mirrored
     * because a pass wrote `lastCheckedAt` on it, which is an update event indistinguishable from any
     * other and was, before this, enough to start the next pass.
     */
    async syncIfSettingsChanged(site: Container): Promise<void> {
        if (this.mirroredWith.get(site.id) === (await this.settingsMark(site))) {
            return;
        }
        await this.syncSite(site.id);
    }

    /**
     * The fingerprint plus the credential, which is a separate question to the platform.
     *
     * Asked here and not in {@link fingerprint} because a secret is not in the container: a password
     * changed on its own leaves `config` byte-for-byte identical, and without this the person who has
     * just fixed their password watches nothing happen for five minutes and concludes it did not
     * work. The values themselves never go further than this line — what is kept is their length and
     * whether they are set, which is enough to notice a change and not enough to be one.
     */
    private async settingsMark(site: Container): Promise<string> {
        const secrets = await this.deps.client.getSecrets(site.id).catch(() => ({}) as Record<string, string>);
        const shape = Object.entries(secrets)
            .map(([name, value]) => `${name}:${value.length}:${hash(value)}`)
            .sort();
        return `${fingerprint(configOf(site))}|${shape.join(",")}`;
    }

    async syncAll(): Promise<void> {
        for await (const site of this.deps.client.iterateByType("mediawiki-site")) {
            try {
                await this.syncSite(site.id);
            } catch (error) {
                this.deps.logger.warn(`could not mirror ${site.title}`, error);
            }
        }
    }

    async syncSite(siteId: string): Promise<void> {
        const running = this.running.get(siteId);
        if (running) {
            return running;
        }
        const pass = this.serialize(siteId, () => this.readSite(siteId)).finally(() => this.running.delete(siteId));
        this.running.set(siteId, pass);
        return pass;
    }

    /** Everything this service needs to talk to one site: its settings, and a source built from them. */
    private async open(siteId: string): Promise<{ site: Container; settings: WikiSiteSettings; source: WikiSource }> {
        const site = await this.deps.client.getContainer(siteId);
        const secrets = await this.deps.client.getSecrets(siteId);
        const settings = readSettings(configOf(site), secrets);
        return { site, settings, source: this.deps.connect?.(settings) ?? new MediaWikiSource(settings) };
    }

    /**
     * The listing pass: what pages exist, what the wiki says their revisions are, and nothing else.
     *
     * It writes rows and reads text for exactly two things — a page that is already mirrored and has
     * moved since, and a redirect whose target may have changed. Everything else in the window
     * becomes a row with no content, which is what makes adding a wiki one request rather than a
     * download of the whole thing.
     */
    private async readSite(siteId: string): Promise<void> {
        const { site, settings, source } = await this.open(siteId);
        if (!settings.url) {
            this.unconfigured.warn(siteId, `${site.title} is not configured yet; skipping`);
            return;
        }
        this.unconfigured.clear(siteId);
        this.mirroredWith.set(siteId, await this.settingsMark(site));

        try {
            const stubs = await source.listPages(settings.namespace, settings.pages);
            const { existing, media } = await this.readTree(siteId);

            const book = redirectBookOf(site);
            const { mirrored, signposts, stale, listed } = await this.rowsForListing(siteId, stubs, existing, book);

            if (signposts.length > 0) {
                await this.readSignposts(source, signposts, book.targets, book.revisions);
            }
            if (stale.length > 0) {
                this.deps.logger.info(`${site.title}: refreshing ${stale.length} mirrored pages`);
                await this.fetchInto(source, stale, settings, this.filesFor(siteId, source, media));
            }
            if (listed > 0) {
                this.deps.logger.info(`${site.title}: ${listed} new pages listed`);
            }

            // The page the site opens onto (`SiteView`). Resolved on every pass because a wiki can
            // change it, and made a row here when the listing's window did not reach it: a main page
            // that is rarely edited is exactly the page a recency window leaves out. A failure keeps
            // the one the last pass found — the site still opens, onto what it opened onto before.
            const mainPageId = await this.resolveMainPage(siteId, site, source, mirrored);

            // After the pages, because a category is a folder of links to them and a link cannot be
            // made before the row it points at. Failing here must not lose the listing that already
            // succeeded: categories are an index over the mirror, and an index is the part of it
            // that can be rebuilt next pass.
            let categoryIds = recordAt(configOf(site), "categoryIds") as Record<string, string>;
            try {
                categoryIds = await this.readCategories(siteId, settings, source, mirrored);
            } catch (error) {
                this.deps.logger.warn(`${site.title}: could not mirror categories`, error);
            }

            // Pages that vanished upstream are deliberately left alone. Deleting them would take an
            // ACL, a URL and anything embedding them with it, silently — and a mirror being one-way
            // (non-negotiable 3) is about content, not about destroying containers behind the user.
            const config = {
                ...configOf(site),
                redirects: book.targets,
                redirectRevisions: book.revisions,
                // Category name to the folder mirroring it, so a page can turn the `[[Category:X]]`
                // it carries into somewhere to click without looking anything up. The same shape and
                // the same reason as `redirects` above: a small map on the site, resolved by the
                // page view, which already has the site container in hand.
                categoryIds,
                mainPageId: mainPageId ?? null,
                lastCheckedAt: new Date().toISOString(),
                pageCount: stubs.length
            };
            await this.deps.client.updateContainer(siteId, { config });
            // The write above is itself an update event, and the next pass must not read our own
            // bookkeeping as a reason to run again.
            this.mirroredWith.set(siteId, await this.settingsMark({ ...site, config }));
        } finally {
            await source.close();
        }
    }

    /**
     * Makes or updates the row for every non-redirect stub of the listing, in listing order, and sorts
     * out what the rest of the pass has to do about them. A page stub drops its title from
     * `book.targets` and its id from `book.revisions` (mutated in place); a redirect stub is only
     * collected, when its revision differs from the one `book.seen` records.
     */
    private async rowsForListing(
        siteId: string,
        stubs: WikiPageStub[],
        existing: Map<number, Container>,
        book: RedirectBook
    ): Promise<ListingRows> {
        const mirrored = new Map<number, Container>(existing);
        const signposts: WikiPageStub[] = [];
        const stale: Pending[] = [];
        let listed = 0;

        for (const stub of stubs) {
            if (stub.redirect) {
                if (book.seen[String(stub.pageId)] !== stub.revisionId) {
                    signposts.push(stub);
                }
                continue;
            }
            // A redirect that has been turned into a real page stops being a signpost the moment
            // the listing says so. Leaving the entry would send `[[Wiki]]` to wherever it used to
            // point, past the page now sitting under that very name.
            delete book.targets[stub.title];
            delete book.revisions[String(stub.pageId)];

            const container = await this.ensureRow(siteId, stub, existing.get(stub.pageId));
            if (!existing.has(stub.pageId)) {
                listed += 1;
            }
            // Kept as the pass goes, because `existing` is what the tree held *before* it: the
            // category pass has to be able to link a page this very pass created.
            mirrored.set(stub.pageId, container);
            // Only what is already here: a page nobody has opened has no text to be out of date.
            if ((numberAt(container, "revisionId") ?? 0) > 0 && !isCurrent(container)) {
                stale.push({ container, title: stub.title });
            }
        }
        return { mirrored, signposts, stale, listed };
    }

    /**
     * The id of the row for the wiki's main page, made a row now if the listing did not reach it; the
     * one the last pass found when the wiki cannot be asked.
     */
    private async resolveMainPage(
        siteId: string,
        site: Container,
        source: WikiSource,
        mirrored: Map<number, Container>
    ): Promise<string | undefined> {
        const knownMainPage = configOf(site).mainPageId;
        let mainPageId = typeof knownMainPage === "string" ? knownMainPage : undefined;
        try {
            const main = await source.mainPage?.();
            if (main) {
                const row = await this.ensureRow(siteId, main, mirrored.get(main.pageId));
                mirrored.set(main.pageId, row);
                mainPageId = row.id;
            } else if (source.mainPage) {
                mainPageId = undefined;
            }
        } catch (error) {
            this.deps.logger.warn(`${site.title}: could not find the main page`, error);
        }
        return mainPageId;
    }

    /** The page containers under a site, by upstream page id, and the two drawers if they exist. */
    private async readTree(
        siteId: string
    ): Promise<{ existing: Map<number, Container>; media?: Container; categories?: Container }> {
        const existing = new Map<number, Container>();
        let media: Container | undefined;
        let categories: Container | undefined;
        for await (const child of this.deps.client.iterateChildren(siteId)) {
            const pageId = numberAt(child, "pageId");
            if (pageId !== undefined) {
                existing.set(pageId, child);
            }
            if (child.type === "mediawiki-media") {
                media = child;
            }
            if (child.type === "mediawiki-categories") {
                categories = child;
            }
        }
        return { existing, media, categories };
    }

    /**
     * The row for one page: created empty, or brought in line with what the wiki now says about it.
     *
     * "What the wiki says" is the title, when it was edited and which revision is current — all of
     * which come from the listing and none of which need the page itself. `revisionId` is not touched
     * here: it belongs to whoever last stored text, and a listing pass has stored none.
     */
    private async ensureRow(siteId: string, stub: WikiPageStub, existing: Container | undefined): Promise<Container> {
        if (!existing) {
            return this.deps.client.createContainer({
                type: "mediawiki-page",
                parentId: siteId,
                title: stub.title,
                icon: "file-text",
                // The revision the listing reports, as the page's own last change (ADR 0184). When it
                // was *created* costs a request of its own and is asked once, the first time the
                // page's text is stored — see `storePage`.
                ...(stub.editedAt ? { sourceUpdatedAt: stub.editedAt } : {}),
                config: {
                    pageId: stub.pageId,
                    revisionId: 0,
                    latestRevisionId: stub.revisionId,
                    wikiTitle: stub.title,
                    editedAt: stub.editedAt,
                    categories: []
                } satisfies WikiPageConfig as unknown as Record<string, unknown>
            });
        }

        const merged = {
            ...configOf(existing),
            latestRevisionId: stub.revisionId,
            wikiTitle: stub.title,
            editedAt: stub.editedAt
        };
        // The edit the listing reports, where it is newer than the one this row was stamped with.
        // Guarded like the configuration beside it: this pass runs over every page in the window on a
        // timer, and a patch that writes the date the row already holds is a revision per page per
        // pass (ADR 0184).
        const edited = movedOn(existing.sourceUpdatedAt, stub.editedAt);
        if (existing.title !== stub.title || !same(configOf(existing), merged) || edited) {
            return this.deps.client.updateContainer(existing.id, {
                title: stub.title,
                config: merged,
                ...(stub.editedAt ? { sourceUpdatedAt: stub.editedAt } : {})
            });
        }
        return existing;
    }

    /**
     * The wiki's categories, as folders of links to the pages filed under them.
     *
     * **A category is an index, not a place.** A page belongs to every category it names and a
     * container has one parent, so a folder that *held* its members would have to take them off the
     * site and away from the other categories they are also in. What goes in the folder is `link`
     * containers (§2.3) — a place in the tree and nothing else, resolving title, icon and content
     * from the target — so a page is mirrored once, under its site, and appears in each of its
     * categories. Subcategories are links to the sibling folder, which is also how the wiki's
     * category *graph*, diamonds and cycles and all, survives being put in a tree.
     *
     * **Nothing here is fetched twice.** The listing reports each category's membership count, so the
     * expensive call — one `categorymembers` per category — is made only for a folder that is new or
     * whose count has moved. A pass over a wiki nobody has edited is one extra request in total.
     *
     * Returns the name-to-container map the site stores, so a page can make its category chips
     * clickable without a lookup of its own.
     */
    private async readCategories(
        siteId: string,
        settings: WikiSiteSettings,
        source: WikiSource,
        pages: Map<number, Container>
    ): Promise<Record<string, string>> {
        const { categories: drawer } = await this.readTree(siteId);
        const stubs = settings.categories > 0 ? await source.listCategories(settings.categories) : [];
        if (stubs.length === 0 && !drawer) {
            // A wiki that files nothing under anything never grows the drawer, the same way one with
            // no pictures never grows `Wiki files`.
            return {};
        }

        const home = drawer ?? (await this.ensureCategoryDrawer(siteId));
        const existing = new Map<string, Container>();
        for await (const child of this.deps.client.iterateChildren(home.id)) {
            if (child.type === "mediawiki-category") {
                const name = configOf(child).categoryName;
                if (typeof name === "string") {
                    existing.set(name, child);
                }
            }
        }

        // Every folder first, then the links — because a subcategory link points at another folder in
        // this same drawer, and half of them would otherwise not exist yet.
        const folders = new Map<string, Container>();
        for (const stub of stubs) {
            folders.set(stub.name, await this.ensureCategory(home.id, stub, existing.get(stub.name)));
        }
        for (const stub of stubs) {
            const folder = folders.get(stub.name)!;
            // The count the wiki reports against the count it reported last time. Equal means nobody
            // filed or unfiled anything, which is the common case and costs no request.
            if (numberAt(folder, "size") === stub.size && (numberAt(folder, "linked") ?? -1) >= 0) {
                continue;
            }
            // Back into the map, because the description pass below writes the same container's
            // config: spreading the copy this pass started with would put `linked` back as it was.
            folders.set(stub.name, await this.linkMembers(folder, stub, source, settings, pages, folders));
        }

        // The prose, after the links, for the reason the whole category pass comes after the pages:
        // the cheap half is the one that must not be lost when the expensive half fails. A category
        // has a description only if somebody wrote the `Category:` page, which most did not.
        try {
            await this.readDescriptions(folders, source, settings);
        } catch (error) {
            this.deps.logger.warn("could not read the wiki's category descriptions", error);
        }

        // A category that lost every member, or fell out of the window, keeps its folder. Deleting it
        // would take an ACL and a URL with it for a reason as soft as "the wiki reorganised", and the
        // rule for pages one screen up is the same one.
        const ids: Record<string, string> = {};
        for (const [name, folder] of [...existing, ...folders]) {
            ids[name] = folder.id;
        }
        return ids;
    }

    /** The `Categories` drawer, made on the first pass that finds the wiki files anything. */
    private async ensureCategoryDrawer(siteId: string): Promise<Container> {
        return this.deps.client.createContainer({
            type: "mediawiki-categories",
            parentId: siteId,
            title: "Categories",
            icon: "tags"
        });
    }

    /** One category folder: created, or brought in line with what the listing now says about it. */
    private async ensureCategory(
        drawerId: string,
        stub: WikiCategoryStub,
        existing: Container | undefined
    ): Promise<Container> {
        if (!existing) {
            return this.deps.client.createContainer({
                type: "mediawiki-category",
                parentId: drawerId,
                title: stub.name,
                icon: "tag",
                // `linked: -1` rather than 0: "never read" and "read, and nothing in it is here" are
                // different answers, and only the first should make the next pass fetch the members.
                config: {
                    categoryName: stub.name,
                    size: stub.size,
                    linked: -1
                } satisfies WikiCategoryConfig as unknown as Record<string, unknown>
            });
        }
        // The title follows the wiki, like a page's does. `size` is not written here — it belongs to
        // whoever last read the membership, and a listing pass has read none.
        return existing.title === stub.name
            ? existing
            : this.deps.client.updateContainer(existing.id, { title: stub.name });
    }

    /**
     * What is in one category, as links, reconciled against what is there now.
     *
     * Created and deleted rather than rewritten, because a link has no content to update: it *is* the
     * pointer. A member the mirror does not hold — a page outside the window, or a file, which is
     * deliberately not asked for — gets no link and is counted in the difference between `size` and
     * `linked`, which is the folder's honest way of saying the rest is still on the wiki.
     */
    private async linkMembers(
        folder: Container,
        stub: WikiCategoryStub,
        source: WikiSource,
        settings: WikiSiteSettings,
        pages: Map<number, Container>,
        folders: Map<string, Container>
    ): Promise<Container> {
        const members = await source.categoryMembers(stub.name, Math.max(settings.pages, 500));

        /** Container id to the title to label the link with. Deduplicated: a page is filed once. */
        const wanted = wantedLinks(members, pages, folders);
        const { held, strays } = await this.heldLinks(folder.id);

        for (const [targetId, title] of wanted) {
            if (!held.has(targetId)) {
                await this.deps.client.createContainer({
                    type: "link",
                    parentId: folder.id,
                    // The shell resolves a link's title from what it points at; this is for everything
                    // that does not — the folder's own text projection, and the agent reading it.
                    title,
                    linkTo: targetId
                });
            }
        }
        for (const [targetId, link] of held) {
            if (!wanted.has(targetId)) {
                strays.push(link);
            }
        }
        for (const stray of strays) {
            await this.deps.client.deleteContainer(stray.id);
        }

        return this.deps.client.updateContainer(folder.id, {
            config: {
                ...configOf(folder),
                categoryName: stub.name,
                size: stub.size,
                linked: wanted.size
            }
        });
    }

    /**
     * The links a category folder holds now, by the container each points at — the first link per
     * target — and every other link to an already-held target, which is a duplicate to delete.
     */
    private async heldLinks(folderId: string): Promise<{ held: Map<string, Container>; strays: Container[] }> {
        const held = new Map<string, Container>();
        const strays: Container[] = [];
        for await (const child of this.deps.client.iterateChildren(folderId)) {
            if (child.type !== "link" || !child.linkTo) {
                continue;
            }
            // A second link to the same page is a duplicate whichever one is kept; keeping the first
            // and dropping the rest is what makes running this twice idempotent.
            if (held.has(child.linkTo)) {
                strays.push(child);
            } else {
                held.set(child.linkTo, child);
            }
        }
        return { held, strays };
    }

    /**
     * What the wiki's `Category:` pages say about the categories in the window.
     *
     * **A category has content, and until now the mirror threw it away.** A category is filing first
     * — it exists the moment a page names it — but a wiki that is looked after also has a page per
     * category saying what belongs in it and what the neighbouring ones are for, and that paragraph is
     * exactly what somebody opening the folder wants to read. It is mirrored the same way everything
     * else here is: the revision is checked for the whole window in one batch of ids, and the text is
     * read only for a page that is new or has been edited since.
     *
     * A category whose page was **deleted** upstream loses its description rather than keeping the
     * last one that was there. That is not the same rule as for a page container — a deleted page
     * keeps its row (see {@link syncSite}) — because this is a field on a folder that goes on being a
     * folder, and leaving text there would attribute prose to a wiki that no longer has it.
     */
    private async readDescriptions(
        folders: Map<string, Container>,
        source: WikiSource,
        settings: WikiSiteSettings
    ): Promise<void> {
        if (folders.size === 0) {
            return;
        }
        const described = new Map<string, WikiCategoryPageStub>();
        for (const page of await source.categoryPages([...folders.keys()])) {
            described.set(normaliseTitle(page.name), page);
        }

        /** The folders whose description is missing or behind, and the page each one has to read. */
        const stale: { name: string; folder: Container; page: WikiCategoryPageStub }[] = [];
        for (const [name, folder] of folders) {
            const page = described.get(normaliseTitle(name));
            if (!page) {
                if ((numberAt(folder, "revisionId") ?? 0) > 0) {
                    folders.set(name, await this.forgetDescription(folder));
                }
                continue;
            }
            if (numberAt(folder, "revisionId") !== page.revisionId) {
                stale.push({ name, folder, page });
            }
        }
        if (stale.length === 0) {
            return;
        }

        const fetched = new Map<string, WikiPageContent>();
        for (const page of await source.fetchPages(stale.map((entry) => `Category:${entry.page.name}`))) {
            fetched.set(normaliseTitle(stripNamespace(page.title)), page);
        }
        for (const { name, folder, page } of stale) {
            const content = fetched.get(normaliseTitle(page.name));
            if (!content) {
                // The wiki listed the page a moment ago and will not hand it over now — deleted
                // between the two requests, most likely. Left for the next pass rather than guessed at.
                continue;
            }
            folders.set(name, await this.recordDescription(folder, content, settings));
        }
    }

    /** Writes what a category's `Category:` page says — its prose, revision and own categories — onto its folder. */
    private async recordDescription(
        folder: Container,
        content: WikiPageContent,
        settings: WikiSiteSettings
    ): Promise<Container> {
        const ast = parseWikitext(content.wikitext);
        // A `Category:` page that is a redirect is a wiki with a filing accident: the category
        // still holds whatever names it, and "Redirect to X" is not a description of it. The
        // revision is still recorded, so this is read once rather than every pass.
        const description = ast.redirectTo
            ? ""
            : cap(
                  toMarkdown(ast, {
                      pageUrl: (title) => articleUrl(settings.url, title),
                      selfUrl: articleUrl(settings.url, content.title),
                      // No `fileEmbed`: a picture on a category page is a decoration on an index,
                      // and mirroring one would download bytes nobody asked for on every pass over
                      // a wiki whose categories are illustrated.
                      fileUrl: (name) => articleUrl(settings.url, `File:${name}`)
                  })
              );
        return this.deps.client.updateContainer(folder.id, {
            // When the wiki's own `Category:` page was last edited, which is the only date a
            // category folder has of its own (ADR 0184).
            ...(content.editedAt ? { sourceUpdatedAt: content.editedAt } : {}),
            config: {
                ...configOf(folder),
                pageId: content.pageId,
                revisionId: content.revisionId,
                editedAt: content.editedAt,
                description,
                // What the category is itself filed under, which the parser lifts out of the
                // prose exactly as it does for a page. The folder for it is a sibling in this
                // very drawer, so the view can offer it as somewhere to go.
                categories: ast.categories
            }
        });
    }

    /** A category whose `Category:` page the wiki no longer has: the folder stays, the prose goes. */
    private async forgetDescription(folder: Container): Promise<Container> {
        const config = { ...configOf(folder) };
        delete config.pageId;
        delete config.description;
        delete config.editedAt;
        delete config.categories;
        return this.deps.client.updateContainer(folder.id, { config: { ...config, revisionId: 0 } });
    }

    /**
     * Where the redirects in the window now point.
     *
     * A redirect is a signpost, not a page. Mirroring it would put a row in the tree whose whole
     * content is the name of another row; recording where it points lets the renderer resolve links
     * through it instead. Their text is fetched even by a listing pass because it is what makes every
     * *other* page's links land — and because a redirect is fifty bytes.
     */
    private async readSignposts(
        source: WikiSource,
        signposts: WikiPageStub[],
        redirects: Record<string, string>,
        redirectRevisions: Record<string, number>
    ): Promise<void> {
        for (const page of await source.fetchPages(signposts.map((stub) => stub.title))) {
            const ast = parseWikitext(page.wikitext);
            if (ast.redirectTo) {
                redirects[page.title] = ast.redirectTo;
                redirectRevisions[String(page.pageId)] = page.revisionId;
                continue;
            }
            // A redirect that was turned into a real page stops being a signpost, and leaving the old
            // entry would send links to wherever it used to point. The page itself becomes a row on
            // the next pass, where the listing no longer flags it.
            delete redirects[page.title];
            delete redirectRevisions[String(page.pageId)];
        }
    }

    /**
     * One page, because somebody opened it (§7.8, ADR 0023).
     *
     * This is the request in the lazy mirror: a row in the tree that has never had text asks for its
     * own, once, with the pictures it embeds. Its links are *not* followed — a page's links are other
     * rows, which fetch themselves the same way when somebody goes there, and following them would
     * turn opening one page into crawling the wiki.
     *
     * **It asks the wiki what this page is at now, first**, and that is the part that changed. It used
     * to answer from `config` alone: equal revision ids meant "nothing to do", and those ids were
     * whatever the last listing pass had written — so a page edited upstream read as current for up to
     * five minutes, and opening it, reopening it and pressing the button beside its title all agreed
     * that it was. The listing pass is a five-thousand-page sweep on a timer and cannot be run per
     * open; **this** question is one page and a few hundred bytes, which is the one that can.
     *
     * So the sequence is: ask (one small request), reconcile the row with the answer, and fetch only
     * if the text is now behind. A page nobody edited still writes nothing and still fetches nothing —
     * `ensureRow` compares before it writes — and the caller gets `upToDate` for it, exactly as before.
     * What the reader sees meanwhile is the text that is already stored: nothing here takes a page away
     * in order to find out whether it is the current one.
     */
    async loadPage(pageContainerId: string): Promise<{ fetched: boolean; upToDate: boolean }> {
        const container = await this.deps.client.getContainer(pageContainerId);
        const siteId = container.parentId;
        if (!siteId) {
            throw new Error("That page is not inside a wiki site");
        }
        return this.serialize(siteId, async () => {
            // Read again inside the queue: a pass that ran while this was waiting may have fetched it.
            const stored = await this.deps.client.getContainer(pageContainerId);
            const { settings, source } = await this.open(siteId);
            try {
                const current = await this.checkPage(siteId, source, stored);
                // The format too, and only here: a page converted by an older parser is converted again
                // when somebody opens it, rather than the listing pass re-reading every page on the wiki.
                if (isCurrent(current) && hasFiles(current) && numberAt(current, "format") === PAGE_FORMAT) {
                    return { fetched: false, upToDate: true };
                }
                const { media } = await this.readTree(siteId);
                const written = await this.fetchInto(
                    source,
                    [{ container: current, title: titleOf(current) }],
                    settings,
                    this.filesFor(siteId, source, media)
                );
                return { fetched: written > 0, upToDate: false };
            } finally {
                await source.close();
            }
        });
    }

    /**
     * What the wiki says about one page right now, written onto its row: the update check, for one page.
     *
     * The same reconciliation the listing pass does — {@link ensureRow} is literally the same call — over
     * a window of one, so a page that moved upstream has its `latestRevisionId` brought up to date here
     * and {@link isCurrent} above tells the truth about it a moment later. Nothing is fetched and, for
     * the page nobody edited, nothing is written either.
     *
     * **A failure here is not a failure to read the page.** The wiki being unreachable is a reason to
     * show what is stored, not to replace a page somebody is reading with an error — so the answer is
     * the row as it stands, and if that row has no text the fetch below fails loudly with the same
     * problem. Three things it deliberately declines to reconcile, all of them the listing pass's:
     *
     * - a title the wiki no longer has (deleted or renamed), because a mirror does not delete rows;
     * - a title that now belongs to a *different* page id, which is a row about something else;
     * - a page that has become a `#REDIRECT`, which is a signpost and stops being a container at all.
     */
    private async checkPage(siteId: string, source: WikiSource, container: Container): Promise<Container> {
        try {
            const [stub] = await source.pageStubs([titleOf(container)]);
            const knownId = numberAt(container, "pageId");
            if (!stub || stub.redirect || (knownId !== undefined && stub.pageId !== knownId)) {
                return container;
            }
            return await this.ensureRow(siteId, stub, container);
        } catch (error) {
            this.deps.logger.warn(`could not check ${titleOf(container)} on the wiki`, error);
            return container;
        }
    }

    /**
     * One page, fetched and filed because somebody clicked it in a search (ADR 0062).
     *
     * The mirror's listing is a window — the `pages` most recently edited — so a wiki of any size has
     * more outside it than in, and the wiki's own search reaches all of it. What it finds is not a
     * container: this is what makes it one, and it is the same operation the listing pass performs,
     * in the same order (the row first, then its text), so what lands is indistinguishable from a
     * page the window happened to include.
     *
     * Idempotent, in both of the ways that matter: a page already mirrored resolves to its container,
     * and a page mirrored-but-empty — a row from the listing that nobody has opened — is filled
     * rather than duplicated.
     *
     * Undefined when the wiki no longer has the page: deleted, or renamed since the search ran.
     */
    async storeOne(siteId: string, pageId: number, pageTitle: string): Promise<string | undefined> {
        return this.serialize(siteId, async () => {
            const { settings, source } = await this.open(siteId);
            try {
                const { existing, media } = await this.readTree(siteId);
                const known = existing.get(pageId);
                if (known && isCurrent(known)) {
                    return known.id;
                }

                // The text first, because it is also how the row's revision and title are learned: a
                // search hit carries neither, and inventing a `revisionId` would make the page read
                // as current when nothing of it had been stored. The stored title where there is one,
                // because a page renamed since the search is the same page and the row knows its name.
                let page = (await source.fetchPages([known ? titleOf(known) : pageTitle]))[0];
                if (!page) {
                    return undefined;
                }
                let ast = parseWikitext(page.wikitext);

                if (ast.redirectTo) {
                    /**
                     * A signpost, which never becomes a container (see {@link readSignposts}) — and
                     * which the wiki's own search happily returns, because a redirect is a page with
                     * a title that matched.
                     *
                     * Following it is what a signpost is for: somebody who searched for "Wiki" and
                     * clicked it means the page it points at. One hop, like MediaWiki's own
                     * `redirects=1`; a redirect that points at another redirect is a wiki with a
                     * problem, and mirroring a signpost as a page would be a worse answer than none.
                     */
                    const followed = (await source.fetchPages([ast.redirectTo]))[0];
                    if (!followed) {
                        return undefined;
                    }
                    const target = existing.get(followed.pageId);
                    if (target && isCurrent(target)) {
                        return target.id;
                    }
                    page = followed;
                    ast = parseWikitext(followed.wikitext);
                    if (ast.redirectTo) {
                        this.deps.logger.warn(`${pageTitle} points at a redirect chain; not mirroring it`);
                        return undefined;
                    }
                }

                const container = await this.ensureRow(
                    siteId,
                    {
                        pageId: page.pageId,
                        title: page.title,
                        revisionId: page.revisionId,
                        editedAt: page.editedAt,
                        redirect: false
                    },
                    existing.get(page.pageId)
                );
                await this.storePage(source, container, page, ast, settings, this.filesFor(siteId, source, media));
                return container.id;
            } finally {
                await source.close();
            }
        });
    }

    /**
     * Every page of a site, slowly (ADR 0023).
     *
     * The one path in this plugin that is allowed to want everything, and the only one a person can
     * start. `withFiles` is the difference between the two menu items: the text of every page is a
     * few hundred requests, and the pictures are however many megabytes the wiki holds, so they are
     * separate questions with separate answers.
     *
     * Resumable by construction, because the work list is "what the containers say is missing": a job
     * that is stopped, fails or dies with the service leaves the pages it did fetch fetched, and
     * running it again carries on from there.
     */
    async fetchEverything(siteId: string, options: { withFiles: boolean; job: JobControl }): Promise<FetchReport> {
        // The listing first, so the work list is the whole window rather than whatever a previous
        // pass happened to have seen.
        await this.syncSite(siteId);

        const { settings, source } = await this.open(siteId);
        const report: FetchReport = { pages: 0, files: 0, remaining: 0, cancelled: false };
        try {
            const { existing, media } = await this.readTree(siteId);
            const files = options.withFiles ? this.filesFor(siteId, source, media, options.job) : undefined;
            const wanted = [...existing.values()]
                .filter((container) => container.type === "mediawiki-page")
                .filter((container) => !isCurrent(container) || (options.withFiles && !hasFiles(container)))
                .map((container) => ({ container, title: titleOf(container) }));

            // Fifty at a time: the API's own batch limit, and the unit the pace applies to.
            for (let start = 0; start < wanted.length; start += 50) {
                if (options.job.cancelled) {
                    report.cancelled = true;
                    report.remaining = wanted.length - start;
                    break;
                }
                const batch = wanted.slice(start, start + 50);
                await options.job.pace();
                // Through the queue, so the five-minute poll and a reader opening a page can happen
                // in the gaps of a job that runs for an hour rather than waiting it out.
                const stored = await this.serialize(siteId, () => this.fetchInto(source, batch, settings, files));
                report.pages += stored;
                options.job.progress(stored);
            }
            report.files = files?.downloaded ?? 0;
            return report;
        } finally {
            await source.close();
        }
    }

    /** A view of the site's files for one job or pass, so a picture on ten pages is fetched once. */
    private filesFor(siteId: string, source: WikiSource, media: Container | undefined, job?: JobControl): WikiFiles {
        return new WikiFiles(this.deps, siteId, source, media, job);
    }

    /**
     * Fetches the text of some pages and stores it. Returns how many were written.
     *
     * The single place text arrives, whoever asked: the poll refreshing what is stale, a reader
     * opening one page, a bulk job working through the wiki. `files` decides whether the pictures
     * come too — without it the embeds fall back to links to the wiki, which is what a reader saw
     * before any of this existed and is honest rather than broken.
     */
    private async fetchInto(
        source: WikiSource,
        pending: Pending[],
        settings: WikiSiteSettings,
        files: WikiFiles | undefined
    ): Promise<number> {
        if (pending.length === 0) {
            return 0;
        }
        const byTitle = new Map(pending.map((entry) => [entry.title, entry.container]));
        const fetched = await source.fetchPages(pending.map((entry) => entry.title));
        let written = 0;
        for (const page of fetched) {
            const container = byTitle.get(page.title);
            if (!container) {
                // The wiki answered about a page nobody asked for — a title normalised on the way
                // through, most likely. Ignored rather than guessed at.
                continue;
            }
            try {
                await this.storePage(source, container, page, parseWikitext(page.wikitext), settings, files);
                written += 1;
            } catch (error) {
                this.deps.logger.warn(`could not store ${page.title}`, error);
            }
        }
        return written;
    }

    private async storePage(
        source: WikiSource,
        container: Container,
        page: { pageId: number; title: string; revisionId: number; editedAt: string },
        ast: WikiPageAst,
        settings: WikiSiteSettings,
        files: WikiFiles | undefined
    ): Promise<void> {
        // The files first: an embed names a container, so the container has to exist before the text
        // that points at it does.
        const names = embeddedFiles(ast);
        const embedded = files ? await files.idsFor(names) : new Map<string, string>();

        const config: WikiPageConfig = {
            pageId: page.pageId,
            revisionId: page.revisionId,
            latestRevisionId: Math.max(page.revisionId, numberAt(container, "latestRevisionId") ?? 0),
            wikiTitle: page.title,
            editedAt: page.editedAt,
            // Metadata, not prose: a category is what the wiki files a page under, and putting it in
            // the text would put it in the search index as a sentence and in the outline as content.
            categories: ast.categories,
            format: PAGE_FORMAT,
            // A page with no pictures is fully mirrored whichever menu item asked for it — otherwise
            // "fetch everything with files" would re-read every text-only page on the wiki to find
            // out, one by one, that there was nothing to download.
            ...(files || names.length === 0 ? { filesAt: page.revisionId } : {})
        };

        /**
         * When the page was created, asked for **once per page, ever** (ADR 0184).
         *
         * Storing a page's text is already a request for that page, and a wiki page is the one thing
         * in this product with a genuinely useful creation date — "what has been written since March"
         * is a question about pages, not about when a mirror got round to them. It costs one more
         * call the first time and none afterwards, because the date a page was created does not move.
         *
         * A wiki that will not answer leaves it null and the page is dated by its latest revision,
         * which is what every page mirrored before this had.
         */
        const created =
            container.sourceCreatedAt ??
            (await source.firstEditedAt(page.title).catch((error: unknown) => {
                this.deps.logger.debug(`could not read when ${page.title} was created`, error);
                return undefined;
            }));

        await this.deps.client.updateContainer(container.id, {
            title: page.title,
            config: { ...configOf(container), ...config },
            ...(created ? { sourceCreatedAt: created } : {}),
            ...(page.editedAt ? { sourceUpdatedAt: page.editedAt } : {})
        });

        // Markdown, not the wikitext it came from. A `mediawiki-page` declares `document@1`, and that
        // is a promise about the *content*: it is what lets the platform derive this page's sections,
        // index it, hand it to the agent and let a document embed it, none of which involve this
        // plugin running. Wikitext in that slot kept the promise's shape and broke its meaning — the
        // page's numbered list came back as its outline, because `# Collect` is a heading here.
        //
        // The wikitext is not kept beside it. It is one HTTP request away on the wiki, which is where
        // it is written and where the "Open on the wiki" link goes, and a second copy of the same page
        // in a second format is a second thing to keep in step (§3: the mirror is one-way).
        await this.deps.client.writeContent(
            container.id,
            toMarkdown(ast, {
                pageUrl: (title) => articleUrl(settings.url, title),
                selfUrl: articleUrl(settings.url, page.title),
                fileEmbed: (name) => embedded.get(name),
                fileUrl: (name) => articleUrl(settings.url, `File:${name}`)
            }),
            "replace"
        );
    }
}

/**
 * The site's files, for the length of one pass or one job.
 *
 * **A file on a wiki is not part of a page.** It lives in the `File:` namespace with a page of its
 * own, and any number of articles embed the same upload — so the mirror keeps one container per file
 * under the site's `Media`, and a page's text *embeds* it. Putting it under whichever article was
 * fetched first would put the same bytes in the tree twice and describe the wiki wrongly.
 *
 * Everything here is lazy. A wiki with no pictures never grows a `Media` row, the file list is read
 * once and only if something asks for a file, and a name resolved for one page is not looked up again
 * for the next. The hash is the skip after that: a page edited upstream re-fetches its text, and its
 * pictures only if MediaWiki says the bytes moved.
 *
 * Marked **safe**, unlike a mail attachment (§3.4). Nobody chose to receive a mail; somebody
 * deliberately pointed Note at this wiki, and everything on it is content they asked for.
 */
class WikiFiles {
    /** Name → container id, for names already dealt with this pass. */
    private readonly resolved = new Map<string, string>();
    /** What is in `Media` already, read on first use. */
    private existing?: Map<string, Container>;
    /** How many uploads this pass actually pulled down, for a bulk job's closing message. */
    downloaded = 0;

    constructor(
        private readonly deps: MirrorDeps,
        private readonly siteId: string,
        private readonly source: WikiSource,
        private media: Container | undefined,
        /** Present during a bulk fetch: bytes are the expensive half, so they are paced too. */
        private readonly job?: JobControl
    ) {}

    async idsFor(names: string[]): Promise<Map<string, string>> {
        const wanted = names.filter((name) => !this.resolved.has(name));
        if (wanted.length > 0) {
            let files: WikiFileInfo[] = [];
            try {
                await this.job?.pace();
                files = await this.source.listFiles(wanted);
            } catch (error) {
                // A page whose pictures could not be looked up is still a page: the embeds fall back
                // to links to the wiki, which is what a reader got before any of this existed.
                this.deps.logger.warn("could not look up wiki files", error);
            }
            for (const file of files) {
                try {
                    this.resolved.set(file.name, await this.store(file));
                } catch (error) {
                    this.deps.logger.warn(`could not mirror ${file.name}`, error);
                }
            }
        }
        return new Map(
            names.flatMap((name) => {
                const id = this.resolved.get(name);
                return id ? [[name, id] as [string, string]] : [];
            })
        );
    }

    private async store(file: WikiFileInfo): Promise<string> {
        const existing = await this.children();
        const found = existing.get(file.name);
        if (found && configOf(found).sha1 === file.sha1) {
            return found.id;
        }
        const container =
            found ??
            (await this.deps.client.createContainer({
                type: "file",
                parentId: await this.mediaId(),
                title: file.name,
                icon: "image"
            }));
        await this.job?.pace();
        const bytes = await this.source.downloadFile(file);
        this.downloaded += 1;
        const blob = await this.deps.client.uploadBlob(container.id, bytes, {
            contentType: file.contentType,
            safety: "safe"
        });
        await this.deps.client.updateContainer(container.id, {
            title: file.name,
            /**
             * When the wiki says this file was uploaded (ADR 0184), and not when we fetched it.
             *
             * `imageinfo` answers with the timestamp of the **current** version, so a picture
             * re-uploaded in 2024 is dated 2024 even if it first appeared in 2019 — the same
             * approximation a page carries until its first revision is asked for, and the same
             * reason: the older date is another request per file, and these are already the
             * expensive part of a pass. Written on every store because a re-upload is exactly
             * what moves it.
             */
            ...(file.uploadedAt ? { sourceUpdatedAt: file.uploadedAt } : {}),
            ...(file.uploadedAt && !container.sourceCreatedAt ? { sourceCreatedAt: file.uploadedAt } : {}),
            config: {
                ...configOf(container),
                blobId: blob.id,
                filename: file.name,
                contentType: file.contentType,
                size: bytes.byteLength,
                // The dimensions are the file plugin's, and they are here because a viewer that knows
                // them can hold the picture's shape open while the bytes arrive instead of jumping.
                ...(file.width && file.height ? { width: file.width, height: file.height } : {}),
                // What this container mirrors, and at which version. Both are ours, not the file
                // plugin's, which is why they are named for the wiki.
                wikiFile: file.name,
                sha1: file.sha1
            }
        });
        existing.set(file.name, container);
        return container.id;
    }

    private async mediaId(): Promise<string> {
        this.media ??= await this.deps.client.createContainer({
            type: "mediawiki-media",
            parentId: this.siteId,
            title: "Media",
            icon: "image"
        });
        return this.media.id;
    }

    private async children(): Promise<Map<string, Container>> {
        if (this.existing) {
            return this.existing;
        }
        this.existing = new Map();
        if (this.media) {
            for await (const child of this.deps.client.iterateChildren(this.media.id)) {
                const name = configOf(child).wikiFile;
                this.existing.set(typeof name === "string" ? name : child.title, child);
            }
        }
        return this.existing;
    }
}

import { toMarkdown } from "../markdown.js";
import type { MirrorDeps } from "../mirror.js";
import type {
    WikiCategoryMember,
    WikiCategoryPageStub,
    WikiCategoryStub,
    WikiPageContent,
    WikiSiteSettings,
    WikiSource
} from "../source.js";
import { parseWikitext } from "../wikitext.js";
import { numberAt, readTree } from "./tree.js";
import { articleUrl, normaliseTitle } from "../../src/lib/config.js";
import { configOf, type Container } from "@note/protocol";

/**
 * The category pass: a wiki's categories as folders of links under the site's `Categories` drawer,
 * with what each `Category:` page says kept on its folder.
 *
 * A module of its own because it is a second mirror over the first one — an index over the page rows,
 * run after them, with its own update check (a category's size, a description's revision) and its own
 * failure rule: it may fail without losing the listing that already succeeded.
 */

/**
 * What a category folder remembers about itself.
 *
 * `size` is the whole update check, and it is why mirroring a wiki's categories does not multiply the
 * cost of a pass: the listing reports every category's membership count in the same request that
 * names them, so a category whose count has not moved is not asked what is in it. A wiki where nobody
 * filed anything new is one extra request per pass, not one per category.
 */
interface WikiCategoryConfig {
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

/** Mirrors a site's categories as folders of links to the page rows the listing pass made. */
export class WikiCategories {
    constructor(private readonly deps: MirrorDeps) {}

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
    async readCategories(
        siteId: string,
        settings: WikiSiteSettings,
        source: WikiSource,
        pages: Map<number, Container>
    ): Promise<Record<string, string>> {
        const { categories: drawer } = await readTree(this.deps.client, siteId);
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
     * keeps its row (see `WikiMirror.syncSite`) — because this is a field on a folder that goes on being a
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
}

import { MediaWikiSource } from "./mediawiki.js";
import { toMarkdown } from "./markdown.js";
import {
    readSettings,
    type WikiFileInfo,
    type WikiPageStub,
    type WikiSiteSettings,
    type WikiSource
} from "./source.js";
import { embeddedFiles, parseWikitext, type WikiPageAst } from "./wikitext.js";
import { articleUrl } from "../src/config.js";
import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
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
 * mirrored at is `config.revisionId` on the page container. A restarted service reconciles from the
 * tree.
 *
 * **What is stored is markdown** (`markdown.ts`), translated here at mirror time. A page is then a
 * document like any other to everything downstream — sections, search, the agent, an embed in
 * somebody's notes — and none of that has to know what `{|` means.
 *
 * **The update check is a revision-id comparison** (§7.8's "periodic update check"). One request
 * returns every page's current revision id; pages whose id still matches what is stored are not
 * fetched at all. On a wiki where nothing changed, a pass is one HTTP request and no writes.
 */

export interface WikiPageConfig {
    pageId: number;
    revisionId: number;
    /** The upstream title, kept because the container's own title is what the user may rename. */
    wikiTitle: string;
    editedAt: string;
    /** `[[Category:X]]`, which is metadata about the page rather than part of what it says. */
    categories: string[];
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
 * The settings a pass actually depends on, as one string.
 *
 * Every pass writes `lastCheckedAt` back to the site, and that write is an update event like any
 * other — so a service that re-mirrors on "the site changed" re-mirrors because it just mirrored,
 * forever. Comparing this instead means the event only does something when the *connection* changed.
 * A password lives in secrets and is not in here: changing one waits for the next scheduled pass,
 * which is a five-minute delay on a rare action, and is worth not reopening the loop for.
 */
function fingerprint(config: Record<string, unknown>): string {
    return JSON.stringify([config.url, config.username, config.namespace, config.pages]);
}

export interface MirrorDeps {
    client: PluginServiceClient;
    logger: Logger;
    /** Injected so the mirror can be tested against a fake wiki. */
    connect?: (settings: ReturnType<typeof readSettings>) => WikiSource;
}

export class WikiMirror {
    /** One pass per site at a time; see the mail mirror, where the overlapping-pass bug was found. */
    private readonly running = new Map<string, Promise<void>>();
    /** What each site was last mirrored with, so our own bookkeeping write is not read as a change. */
    private readonly mirroredWith = new Map<string, string>();

    constructor(private readonly deps: MirrorDeps) {}

    /**
     * Mirror because the site container changed — but only if what changed matters.
     *
     * A site is mirrored when it appears and when it is pointed somewhere new. It is *not* mirrored
     * because a pass wrote `lastCheckedAt` on it, which is an update event indistinguishable from any
     * other and was, before this, enough to start the next pass.
     */
    async syncIfSettingsChanged(site: Container): Promise<void> {
        if (this.mirroredWith.get(site.id) === fingerprint(configOf(site))) {
            return;
        }
        await this.syncSite(site.id);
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
        const pass = this.readSite(siteId).finally(() => this.running.delete(siteId));
        this.running.set(siteId, pass);
        return pass;
    }

    private async readSite(siteId: string): Promise<void> {
        const site = await this.deps.client.getContainer(siteId);
        const secrets = await this.deps.client.getSecrets(siteId);
        const config = configOf(site);
        const settings = readSettings(config, secrets);
        if (!settings.url) {
            this.deps.logger.warn(`${site.title} is not configured yet; skipping`);
            return;
        }
        this.mirroredWith.set(siteId, fingerprint(config));

        const source = this.deps.connect?.(settings) ?? new MediaWikiSource(settings);
        try {
            const stubs = await source.listPages(settings.namespace, settings.pages);

            const existing = new Map<number, Container>();
            let media: Container | undefined;
            for await (const child of this.deps.client.iterateChildren(siteId)) {
                const pageId = numberAt(child, "pageId");
                if (pageId !== undefined) {
                    existing.set(pageId, child);
                }
                if (child.type === "mediawiki-media") {
                    media = child;
                }
            }

            // What revision each known redirect was last read at. A redirect deliberately never
            // becomes a container, so the containers cannot answer "has this one moved?" — and a
            // question with no answer read as "yes, every time", which is what made a pass always
            // find something to fetch and always write.
            const seenRedirects = recordAt(configOf(site), "redirectRevisions");

            // The update check: only what moved, or what was never here.
            const stale = stubs.filter((stub) => {
                if (seenRedirects[String(stub.pageId)] === stub.revisionId) {
                    return false;
                }
                const container = existing.get(stub.pageId);
                return !container || numberAt(container, "revisionId") !== stub.revisionId;
            });
            if (stale.length === 0) {
                this.deps.logger.debug(`${site.title}: ${stubs.length} pages, none changed`);
                return;
            }
            this.deps.logger.info(`${site.title}: fetching ${stale.length} of ${stubs.length} pages`);

            const fetched = await source.fetchPages(stale.map((stub) => stub.title));
            const redirects: Record<string, string> = {
                ...(recordAt(configOf(site), "redirects") as Record<string, string>)
            };
            const redirectRevisions: Record<string, number> = {};
            for (const [pageId, revisionId] of Object.entries(seenRedirects)) {
                if (typeof revisionId === "number") {
                    redirectRevisions[pageId] = revisionId;
                }
            }
            let written = 0;
            // One view of the site's files for the whole pass, so two pages embedding the same
            // picture look it up once and share the container it lives in.
            const files = new WikiFiles(this.deps, siteId, source, media);

            for (const page of fetched) {
                const ast = parseWikitext(page.wikitext);
                if (ast.redirectTo) {
                    // A redirect is a signpost, not a page. Mirroring it would put a row in the tree
                    // whose whole content is the name of another row; recording where it points lets
                    // the renderer resolve links through it instead.
                    redirects[page.title] = ast.redirectTo;
                    redirectRevisions[String(page.pageId)] = page.revisionId;
                    continue;
                }
                // A redirect that was turned into a real page stops being a signpost, and leaving the
                // old entry would send links to wherever it used to point.
                delete redirects[page.title];
                delete redirectRevisions[String(page.pageId)];
                try {
                    await this.storePage(existing.get(page.pageId), siteId, page, ast, settings, files);
                    written += 1;
                } catch (error) {
                    this.deps.logger.warn(`could not store ${page.title}`, error);
                }
            }

            // Pages that vanished upstream are deliberately left alone. Deleting them would take an
            // ACL, a URL and anything embedding them with it, silently — and a mirror being one-way
            // (non-negotiable 3) is about content, not about destroying containers behind the user.
            const config = {
                ...configOf(site),
                redirects,
                redirectRevisions,
                lastCheckedAt: new Date().toISOString(),
                pageCount: stubs.length
            };
            await this.deps.client.updateContainer(siteId, { config });
            // The write above is itself an update event, and the next pass must not read our own
            // bookkeeping as a reason to run again.
            this.mirroredWith.set(siteId, fingerprint(config));
            this.deps.logger.info(`${site.title}: ${written} pages written`);
        } finally {
            await source.close();
        }
    }

    private async storePage(
        existing: Container | undefined,
        siteId: string,
        page: { pageId: number; title: string; revisionId: number; editedAt: string; wikitext: string },
        ast: WikiPageAst,
        settings: WikiSiteSettings,
        files: WikiFiles
    ): Promise<void> {
        const config: WikiPageConfig = {
            pageId: page.pageId,
            revisionId: page.revisionId,
            wikiTitle: page.title,
            editedAt: page.editedAt,
            // Metadata, not prose: a category is what the wiki files a page under, and putting it in
            // the text would put it in the search index as a sentence and in the outline as content.
            categories: ast.categories
        };

        const container =
            existing ??
            (await this.deps.client.createContainer({
                type: "mediawiki-page",
                parentId: siteId,
                title: page.title,
                icon: "file-text",
                config: config as unknown as Record<string, unknown>
            }));

        if (existing) {
            await this.deps.client.updateContainer(container.id, {
                // A page renamed on the wiki is renamed here: the mirror follows, silently (§3).
                title: page.title,
                config: { ...configOf(container), ...config }
            });
        }

        // Markdown, not the wikitext it came from. A `mediawiki-page` declares `document@1`, and that
        // is a promise about the *content*: it is what lets the platform derive this page's sections,
        // index it, hand it to the agent and let a document embed it, none of which involve this
        // plugin running. Wikitext in that slot kept the promise's shape and broke its meaning — the
        // page's numbered list came back as its outline, because `# Collect` is a heading here.
        //
        // The wikitext is not kept beside it. It is one HTTP request away on the wiki, which is where
        // it is written and where the "Open on the wiki" link goes, and a second copy of the same page
        // in a second format is a second thing to keep in step (§3: the mirror is one-way).
        // The files first: an embed names a container, so the container has to exist before the text
        // that points at it does.
        const embedded = await files.idsFor(embeddedFiles(ast));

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
 * The site's files, for the length of one pass.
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

    constructor(
        private readonly deps: MirrorDeps,
        private readonly siteId: string,
        private readonly source: WikiSource,
        private media: Container | undefined
    ) {}

    async idsFor(names: string[]): Promise<Map<string, string>> {
        const wanted = names.filter((name) => !this.resolved.has(name));
        if (wanted.length > 0) {
            let files: WikiFileInfo[] = [];
            try {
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
        const bytes = await this.source.downloadFile(file);
        const blob = await this.deps.client.uploadBlob(container.id, bytes, {
            contentType: file.contentType,
            safety: "safe"
        });
        await this.deps.client.updateContainer(container.id, {
            title: file.name,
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

/** Exported for the tests, which assert on which pages a pass decided to fetch. */
export function staleTitles(stubs: WikiPageStub[], stored: Map<number, number>): string[] {
    return stubs.filter((stub) => stored.get(stub.pageId) !== stub.revisionId).map((stub) => stub.title);
}

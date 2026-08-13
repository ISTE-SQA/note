import { MediaWikiSource } from "./mediawiki.js";
import { readSettings, type WikiPageStub, type WikiSource } from "./source.js";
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

/** `#REDIRECT [[X]]` — matched here rather than parsed, because the service has no need of the AST. */
const REDIRECT = /^\s*#\s*redirect\s*\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/i;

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
            for await (const child of this.deps.client.iterateChildren(siteId)) {
                const pageId = numberAt(child, "pageId");
                if (pageId !== undefined) {
                    existing.set(pageId, child);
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

            for (const page of fetched) {
                const redirect = REDIRECT.exec(page.wikitext);
                if (redirect) {
                    // A redirect is a signpost, not a page. Mirroring it would put a row in the tree
                    // whose whole content is the name of another row; recording where it points lets
                    // the renderer resolve links through it instead.
                    redirects[page.title] = redirect[1].trim();
                    redirectRevisions[String(page.pageId)] = page.revisionId;
                    continue;
                }
                // A redirect that was turned into a real page stops being a signpost, and leaving the
                // old entry would send links to wherever it used to point.
                delete redirects[page.title];
                delete redirectRevisions[String(page.pageId)];
                try {
                    await this.storePage(existing.get(page.pageId), siteId, page);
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
        page: { pageId: number; title: string; revisionId: number; editedAt: string; wikitext: string }
    ): Promise<void> {
        const config: WikiPageConfig = {
            pageId: page.pageId,
            revisionId: page.revisionId,
            wikiTitle: page.title,
            editedAt: page.editedAt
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

        // The wikitext itself is the content, not a rendering of it. It is what the wiki actually
        // says, it is what §7.8's renderer needs, and a rendering stored here would be a second
        // format to keep in step with the first. `toText()` is what turns it into prose for the
        // agent and the index.
        await this.deps.client.writeContent(container.id, page.wikitext, "replace");
    }
}

/** Exported for the tests, which assert on which pages a pass decided to fetch. */
export function staleTitles(stubs: WikiPageStub[], stored: Map<number, number>): string[] {
    return stubs.filter((stub) => stored.get(stub.pageId) !== stub.revisionId).map((stub) => stub.title);
}

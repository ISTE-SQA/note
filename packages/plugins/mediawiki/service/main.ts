import { WikiMirror, type FetchReport } from "./mirror.js";
import {
    BulkJobs,
    definePluginService,
    JobAlreadyRunning,
    mirrorAction,
    readMirrorInput,
    readSearchInput,
    searchAction,
    serveRpc,
    toTextAction,
    type Logger
} from "@note/plugin-sdk-server";
import { MediaWikiSource } from "./mediawiki.js";
import { readSettings } from "./source.js";
import type { PluginRpcEnvelope } from "@note/protocol";

/**
 * The MediaWiki plugin's backend service (D9, §7.8).
 *
 * The third one, and the shortest, because the road was paid for twice already: accounts, secrets,
 * content writes and the RPC proxy all came with ADR 0010. What is left is the wiki's own API, the
 * loop around it, and a handful of handlers.
 *
 * **Every handler reads; none of them writes upstream.** The chat service has a `send`; this has
 * nothing of the kind. What a caller can ask for is more of the wiki — check now, fetch this page,
 * fetch all of them, search it, mirror one result — and that is the complete list. `container.mirror`
 * writes a container, which is a write *here*; nothing in this file can change a word on the wiki.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[wiki] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[wiki] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[wiki] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[wiki] ${message}`, meta ?? "")
};

const baseUrl = process.env.NOTE_URL ?? "http://127.0.0.1:8080";
/** Per-service rather than shared; see the same line in the mail service for why. */
const token = process.env.MEDIAWIKI_SERVICE_TOKEN ?? process.env.NOTE_SERVICE_TOKEN ?? "";
const port = Number(process.env.MEDIAWIKI_SERVICE_PORT ?? 4313);
/**
 * How often every site is re-checked. Longer than chat's thirty seconds on purpose: a wiki page is
 * edited a few times a year, and the check is cheap only because it is not constant.
 */
const pollMs = Number(process.env.MEDIAWIKI_POLL_MS ?? 300_000);
/**
 * The gap a bulk fetch leaves between requests to the wiki.
 *
 * A second per batch of fifty pages is roughly the pace a person reading the wiki would generate,
 * and it is the whole reason "fetch everything" is a safe thing to offer: the job takes as long as
 * it takes, and the wiki never sees a burst. Raise it for a wiki that rate-limits harder than that.
 */
const bulkPaceMs = Number(process.env.MEDIAWIKI_BULK_PACE_MS ?? 1000);

/**
 * How many members a category's text projection lists.
 *
 * A projection is read by the agent and by the index, and both are better served by two hundred
 * titles and a line saying there are more than by four thousand titles. The tree holds all of them.
 */
const maxCategoryMembers = 200;

if (!token) {
    logger.error(
        "MEDIAWIKI_SERVICE_TOKEN is not set. Issue one with `npm run plugin:token dev.note.mediawiki` " +
            "and put it in .env as MEDIAWIKI_SERVICE_TOKEN."
    );
    process.exit(1);
}

let mirror: WikiMirror | undefined;

const service = definePluginService({
    baseUrl,
    token,
    pluginId: "dev.note.mediawiki",
    logger,
    onReady: async (identity, client) => {
        logger.info(`connected to the platform as ${identity.pluginId}`);
        mirror ??= new WikiMirror({ client, logger });
        await mirror.syncAll();
    },
    onContainerChanged: async (event, client) => {
        if (event.change !== "created" && event.change !== "updated") {
            return;
        }
        const container = await client.getContainer(event.containerId).catch(() => undefined);
        if (container?.type === "mediawiki-site") {
            mirror ??= new WikiMirror({ client, logger });
            // Not `syncSite`: every pass writes `lastCheckedAt` back to the site, which arrives here
            // as an update and started the next pass, which wrote again. The mirror decides whether
            // the change was one of ours.
            await mirror.syncIfSettingsChanged(container);
        }
    }
});

const identity = await service.start();
logger.info(`mirroring ${identity.containerTypes.join(", ")}`);

const jobs = new BulkJobs({ paceMs: bulkPaceMs });

function mirrorOf(): WikiMirror {
    return (mirror ??= new WikiMirror({ client: service.client, logger }));
}

/**
 * The site a container belongs to: itself, or whatever is above it.
 *
 * A walk rather than "the parent", because a category is two levels down — site → `Categories` → the
 * category — and it now has a view of its own with a "check for changes" button in it. Taking the
 * parent answered that press with the drawer, which is not a site and threw. Bounded, because a
 * parent chain is only ever trusted as far as it is short.
 */
async function siteOf(containerId: string): Promise<string> {
    let container = await service.client.getContainer(containerId);
    for (let hops = 0; hops < 4 && container.type !== "mediawiki-site" && container.parentId; hops += 1) {
        container = await service.client.getContainer(container.parentId);
    }
    if (container.type !== "mediawiki-site") {
        throw new Error("That container is not inside a wiki site");
    }
    return container.id;
}

/**
 * Starts a bulk fetch and answers straight away.
 *
 * The answer is "it started", because it has: fetching a wiki takes minutes to hours, and a request
 * held open for that is a request that has already timed out. What the person sees instead is the
 * tree filling in — every page written is a container update, which the browser is already watching.
 *
 * It used to end with a notification, and no longer does: since ADR 0053 nothing in this platform puts
 * a line in somebody's centre unless they asked for it in a workflow (`mediawiki.fetch` was exactly
 * the kind of thing that decision is about). The outcome of a job is a log line here and the tree
 * there; a person who wants to be told can wire a workflow that watches the site.
 */
function startFetch(siteId: string, withFiles: boolean): { message: string } {
    // Asked before starting rather than caught after: a second job for a site already being fetched
    // is not twice the speed, and the useful answer to the person who pressed it is that it is
    // already happening.
    if (jobs.isRunning(siteId)) {
        return { message: "That wiki is already being fetched" };
    }

    void jobs
        .start(siteId, (job) => mirrorOf().fetchEverything(siteId, { withFiles, job }))
        .then((report: FetchReport) => {
            const files = withFiles ? `, ${report.files} files` : "";
            logger.info(
                report.cancelled
                    ? `wiki fetch stopped: ${report.pages} pages${files} fetched, ${report.remaining} left`
                    : `wiki fetched: ${report.pages} pages${files}`
            );
        })
        .catch((error: unknown) => {
            if (error instanceof JobAlreadyRunning) {
                return;
            }
            logger.warn("a wiki fetch failed", error);
        });

    return {
        message: withFiles
            ? "Fetching the whole wiki, files and all — this runs in the background"
            : "Fetching every page's text — this runs in the background"
    };
}

const rpc = serveRpc({
    token,
    port,
    logger,
    handlers: {
        /**
         * "Check now", from the site or from a page in it.
         *
         * The listing pass, on demand: what pages exist and which of the mirrored ones have moved.
         * There is no counterpart that writes — §7.8's mirror is one-way, and the absence of a
         * handler is how that is kept, rather than a check inside one.
         */
        refresh: async (envelope: PluginRpcEnvelope) => {
            await mirrorOf().syncSite(await siteOf(envelope.containerId));
            return { refreshed: true, message: "Checked the wiki for changes" };
        },

        /**
         * One page, checked against the wiki and read again if it moved (ADR 0023).
         *
         * Called by the page view on every open. On a wiki nobody has bulk-fetched most rows have no
         * text at all and this is what fills them; for a row that does have text it is one small
         * request asking whether that text is still what the wiki has. Its links are not followed:
         * they are other rows, and they fetch themselves when somebody goes there.
         *
         * The site-wide listing pass below (`refresh`, and the five-minute timer) is unchanged and
         * still the thing that notices edits to pages nobody is looking at.
         */
        page: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            if (container.type !== "mediawiki-page") {
                throw new Error("page must be called on a wiki page");
            }
            return mirrorOf().loadPage(container.id);
        },

        /**
         * What the **wiki** finds, past the window this instance has mirrored (ADR 0062).
         *
         * One request rather than chat's eight: `list=search` spans the namespace, so a wiki's
         * upstream search is the cheapest of the three mirrors' — and the most complete, because the
         * mirror's own listing is only the `pages` most recently edited and a real wiki has decades
         * of pages below that line.
         *
         * The snippet is the wiki's own highlighted extract, translated to the one tag a snippet may
         * carry. Its search understands its own stems and synonyms; nothing here could quote it better.
         */
        [searchAction]: async (envelope: PluginRpcEnvelope) => {
            const input = readSearchInput(envelope);
            const siteId = await siteOf(envelope.containerId);
            const site = await service.client.getContainer(siteId);
            const secrets = await service.client.getSecrets(siteId);
            const source = new MediaWikiSource(readSettings((site.config as Record<string, unknown>) ?? {}, secrets));
            try {
                const found = await source.search(input.q, input.limit);
                return {
                    hits: found.map((hit) => ({
                        id: String(hit.pageId),
                        title: hit.title,
                        snippet: hit.snippet,
                        at: hit.editedAt,
                        locator: { pageId: hit.pageId, title: hit.title }
                    })),
                    // A full page from a wiki's search always means "and more": `list=search` orders
                    // by relevance over the whole namespace and stops where it was told to.
                    truncated: found.length >= input.limit
                };
            } finally {
                await source.close();
            }
        },

        /**
         * Mirror-on-demand: one page, fetched and filed because somebody clicked it (ADR 0062).
         *
         * The same two writes the listing pass makes, in the same order — the row, then its text —
         * so a page that arrived this way is indistinguishable from one the window happened to
         * include. Idempotent: a page already here resolves to its container, and one that is here
         * as an empty row is filled rather than duplicated.
         */
        [mirrorAction]: async (envelope: PluginRpcEnvelope) => {
            const input = readMirrorInput(envelope);
            const locator = (input.locator ?? {}) as { pageId?: unknown; title?: unknown };
            const pageId = typeof locator.pageId === "number" ? locator.pageId : undefined;
            const title = typeof locator.title === "string" ? locator.title : undefined;
            if (pageId === undefined || !title) {
                throw new Error("A page can only be mirrored by its id and title");
            }
            const containerId = await mirrorOf().storeOne(await siteOf(envelope.containerId), pageId, title);
            // Absent means the wiki no longer has it — deleted, or renamed since the search ran. The
            // platform turns that into "no longer available", which is what the reader needs told.
            return containerId ? { containerId } : {};
        },

        /**
         * A category's text (ADR 0036): what the wiki says it is for, and what is filed under it.
         *
         * Both halves, which is the whole reason this handler exists. A category's description is
         * mirrored into the folder's `config` rather than into a `document@1` (see
         * `WikiCategoryConfig`), precisely so that the answer here can be composed: the platform
         * would otherwise have answered a category with the document alone, and most categories on a
         * wiki have no description page at all — "what is in Internal" would have become the empty
         * string for the majority of them.
         *
         * The members are the children's titles, not their text. A link resolves its title from the
         * page it points at, and that page is a container of its own with its own text: repeating it
         * here would put every word of the wiki in the index once per category that files it.
         */
        [toTextAction]: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            // A site is asked too, now that it opens onto its main page rather than being a folder the
            // platform lists by itself: and what it answers is still what the platform's listing said,
            // the site's name and the pages under it. The main page's words are that page's own row.
            if (container.type === "mediawiki-site") {
                const titles: string[] = [];
                for await (const child of service.client.iterateChildren(container.id, { limit: 200 })) {
                    if (titles.length >= maxCategoryMembers) {
                        break;
                    }
                    titles.push(child.title);
                }
                return { text: [container.title, ...titles].join("\n") };
            }
            const config = (container.config as Record<string, unknown> | null) ?? {};
            const description = typeof config.description === "string" ? config.description.trim() : "";
            const size = typeof config.size === "number" ? config.size : 0;

            const titles: string[] = [];
            for await (const child of service.client.iterateChildren(container.id, { limit: 200 })) {
                if (titles.length >= maxCategoryMembers) {
                    break;
                }
                titles.push(`- ${child.title || "(untitled)"}`);
            }

            // Said plainly, because it is the truth about every folder in this drawer: the mirror
            // keeps a window of the wiki and a category spans the whole of it.
            const heading =
                size > titles.length
                    ? `Filed under this category (${titles.length} of ${size} here; the rest is on the wiki):`
                    : `Filed under this category (${titles.length}):`;
            const parts = [container.title, description, titles.length > 0 ? [heading, ...titles].join("\n") : ""];
            return { text: parts.filter(Boolean).join("\n\n") };
        },

        /** Every page's text, and no files. Bounded by the site's `pages` window, paced, stoppable. */
        fetchAllPages: async (envelope: PluginRpcEnvelope) => startFetch(await siteOf(envelope.containerId), false),

        /** The same, plus every picture the fetched pages embed. */
        fetchEverything: async (envelope: PluginRpcEnvelope) => startFetch(await siteOf(envelope.containerId), true),

        /**
         * "Stop" — which takes effect at the next pause rather than at once.
         *
         * Nothing in a fetch is a transaction, so the only harmless place to give up is between
         * batches. What has been written stays written, and starting the job again carries on.
         */
        stopFetching: async (envelope: PluginRpcEnvelope) => {
            const siteId = await siteOf(envelope.containerId);
            const stopped = jobs.cancel(siteId);
            return { stopped, message: stopped ? "Stopping after the batch in flight" : "Nothing is being fetched" };
        }
    }
});

await rpc.listening;
logger.info(`listening for platform calls on ${port}`);

const timer = setInterval(() => {
    mirror ??= new WikiMirror({ client: service.client, logger });
    void mirror.syncAll().catch((error: unknown) => {
        logger.warn("a scheduled mirror pass failed", error);
    });
}, pollMs);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
        clearInterval(timer);
        // A bulk fetch outlives the request that started it, so it has to be told to stop here or
        // the process hangs on a job with an hour left in it. What it wrote stays written, and the
        // same menu item picks the job back up after the restart.
        jobs.cancelAll();
        void rpc.close();
        service.stop();
    });
}

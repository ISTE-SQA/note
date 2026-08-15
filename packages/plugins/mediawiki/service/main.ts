import { WikiMirror, type FetchReport } from "./mirror.js";
import { BulkJobs, definePluginService, JobAlreadyRunning, serveRpc, type Logger } from "@note/plugin-sdk-server";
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
 * fetch all of them — and that is the complete list.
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

/** The site a container belongs to: itself, or its parent for a page or the `Media` folder. */
async function siteOf(containerId: string): Promise<string> {
    const container = await service.client.getContainer(containerId);
    const siteId = container.type === "mediawiki-site" ? container.id : (container.parentId ?? "");
    if (!siteId) {
        throw new Error("That container is not inside a wiki site");
    }
    return siteId;
}

/**
 * Starts a bulk fetch and answers straight away.
 *
 * The answer is "it started", because it has: fetching a wiki takes minutes to hours, and a request
 * held open for that is a request that has already timed out. What the person sees instead is the
 * tree filling in — every page written is a container update, which the browser is already watching
 * — and one notification when it is done, which is also where a job that failed says so.
 */
function startFetch(envelope: PluginRpcEnvelope, siteId: string, withFiles: boolean): { message: string } {
    // Asked before starting rather than caught after: a second job for a site already being fetched
    // is not twice the speed, and the useful answer to the person who pressed it is that it is
    // already happening.
    if (jobs.isRunning(siteId)) {
        return { message: "That wiki is already being fetched" };
    }

    const finish = (title: string, body: string): void => {
        void service.client
            .notify({
                userId: envelope.userId,
                containerId: siteId,
                kind: "mediawiki.fetch",
                title,
                body,
                // One row per site, updated: a job that is run again should not leave a history of
                // every time somebody fetched this wiki.
                dedupeKey: `mediawiki.fetch:${siteId}`
            })
            .catch((error: unknown) => logger.warn("could not post the fetch notification", error));
    };

    void jobs
        .start(siteId, (job) => mirrorOf().fetchEverything(siteId, { withFiles, job }))
        .then((report: FetchReport) => {
            const files = withFiles ? `, ${report.files} files` : "";
            finish(
                report.cancelled ? "Wiki fetch stopped" : "Wiki fetched",
                report.cancelled
                    ? `${report.pages} pages${files} fetched; ${report.remaining} left.`
                    : `${report.pages} pages${files}.`
            );
        })
        .catch((error: unknown) => {
            if (error instanceof JobAlreadyRunning) {
                return;
            }
            logger.warn("a wiki fetch failed", error);
            finish("Wiki fetch failed", error instanceof Error ? error.message : String(error));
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
         * The text of one page, because somebody opened it (ADR 0023).
         *
         * Called by the page view when the row it is drawing has no content yet — which, on a wiki
         * nobody has bulk-fetched, is every row the first time it is opened. Its links are not
         * followed: they are other rows, and they fetch themselves when somebody goes there.
         */
        page: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            if (container.type !== "mediawiki-page") {
                throw new Error("page must be called on a wiki page");
            }
            return mirrorOf().loadPage(container.id);
        },

        /** Every page's text, and no files. Bounded by the site's `pages` window, paced, stoppable. */
        fetchAllPages: async (envelope: PluginRpcEnvelope) =>
            startFetch(envelope, await siteOf(envelope.containerId), false),

        /** The same, plus every picture the fetched pages embed. */
        fetchEverything: async (envelope: PluginRpcEnvelope) =>
            startFetch(envelope, await siteOf(envelope.containerId), true),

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

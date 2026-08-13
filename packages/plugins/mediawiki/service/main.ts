import { WikiMirror } from "./mirror.js";
import { definePluginService, serveRpc, type Logger } from "@note/plugin-sdk-server";
import type { PluginRpcEnvelope } from "@note/protocol";

/**
 * The MediaWiki plugin's backend service (D9, §7.8).
 *
 * The third one, and the shortest, because the road was paid for twice already: accounts, secrets,
 * content writes and the RPC proxy all came with ADR 0010. What is left is the wiki's own API, the
 * loop around it, and one handler.
 *
 * **One handler, because the plugin is read-only.** The chat service has a `send`; this has nothing
 * of the kind. `refresh` asks the mirror to look now instead of at the next tick, and that is the
 * complete list of things a caller can make this service do.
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

const rpc = serveRpc({
    token,
    port,
    logger,
    handlers: {
        /**
         * "Check now", from the site or from a page in it.
         *
         * The only call this service answers. There is no counterpart that writes — §7.8's mirror is
         * one-way, and the absence of a handler is how that is kept, rather than a check inside one.
         */
        refresh: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            const siteId = container.type === "mediawiki-site" ? container.id : (container.parentId ?? "");
            if (siteId) {
                mirror ??= new WikiMirror({ client: service.client, logger });
                await mirror.syncSite(siteId);
            }
            return { refreshed: true };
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
        void rpc.close();
        service.stop();
    });
}

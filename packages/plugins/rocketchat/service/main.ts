import { definePluginService, serveRpc, type Logger } from "@note/plugin-sdk-server";
import type { PluginRpcEnvelope } from "@note/protocol";
import { ChatMirror } from "./mirror.js";
import { RocketChatSource } from "./rocketchat.js";
import { readSettings } from "./source.js";

/**
 * The RocketChat plugin's backend service (D9, §7.7).
 *
 * The second one, and it is short because the first one paid for the road: accounts, secrets, content
 * writes and the RPC proxy all came with ADR 0010, so what is left here is RocketChat's own API and
 * the loop around it.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[chat] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[chat] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[chat] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[chat] ${message}`, meta ?? "")
};

const baseUrl = process.env.NOTE_URL ?? "http://127.0.0.1:8080";
/** Per-service rather than shared; see the same line in the mail service for why. */
const token = process.env.ROCKETCHAT_SERVICE_TOKEN ?? process.env.NOTE_SERVICE_TOKEN ?? "";
const port = Number(process.env.ROCKETCHAT_SERVICE_PORT ?? 4312);
/** How often every server is re-read. Realtime DDP would replace this; see `rocketchat.ts`. */
const pollMs = Number(process.env.ROCKETCHAT_POLL_MS ?? 30_000);

if (!token) {
    logger.error(
        "ROCKETCHAT_SERVICE_TOKEN is not set. Issue one with `npm run plugin:token dev.note.rocketchat` " +
            "and put it in .env as ROCKETCHAT_SERVICE_TOKEN."
    );
    process.exit(1);
}

let mirror: ChatMirror | undefined;

const service = definePluginService({
    baseUrl,
    token,
    pluginId: "dev.note.rocketchat",
    logger,
    onReady: async (identity, client) => {
        logger.info(`connected to the platform as ${identity.pluginId}`);
        mirror ??= new ChatMirror({ client, logger });
        await mirror.syncAll();
    },
    onContainerChanged: async (event, client) => {
        if (event.change !== "created" && event.change !== "updated") {
            return;
        }
        const container = await client.getContainer(event.containerId).catch(() => undefined);
        if (container?.type === "rocketchat-server") {
            mirror ??= new ChatMirror({ client, logger });
            await mirror.syncServer(container.id);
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
         * Posts a message to a channel.
         *
         * Called on the **channel**, so the platform's permission check is about the container the
         * person is looking at. As with mail, the agent has no route here: there is no send tool, and
         * §8's rule is kept by absence rather than by a check.
         */
        send: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { markdown?: string };
            const channel = await service.client.getContainer(envelope.containerId);
            if (channel.type !== "rocketchat-channel") {
                throw new Error("send must be called on a channel");
            }
            const config = (channel.config as Record<string, unknown> | null) ?? {};
            const channelId = typeof config.channelId === "string" ? config.channelId : "";
            if (!channelId) {
                throw new Error("That channel has no upstream id");
            }
            // The server is the channel's parent, and the credentials are its, not the payload's.
            const server = await service.client.getContainer(channel.parentId ?? "");
            const secrets = await service.client.getSecrets(server.id);
            const settings = readSettings((server.config as Record<string, unknown>) ?? {}, secrets);
            const source = new RocketChatSource(settings);
            try {
                await source.send(channelId, payload.markdown ?? "");
            } finally {
                await source.close();
            }
            // Straight back for the message that was just posted, so it appears where it was typed
            // rather than up to a poll interval later.
            mirror ??= new ChatMirror({ client: service.client, logger });
            await mirror.syncServer(server.id);
            return { sent: true };
        },

        /** "Check now", from the channel view. */
        refresh: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            const serverId = container.type === "rocketchat-server" ? container.id : (container.parentId ?? "");
            if (serverId) {
                mirror ??= new ChatMirror({ client: service.client, logger });
                await mirror.syncServer(serverId);
            }
            return { refreshed: true };
        }
    }
});

await rpc.listening;
logger.info(`listening for platform calls on ${port}`);

const timer = setInterval(() => {
    mirror ??= new ChatMirror({ client: service.client, logger });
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

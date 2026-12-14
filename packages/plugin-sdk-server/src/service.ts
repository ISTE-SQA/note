import type { ContainerChanged, PluginIdentity } from "@note/protocol";
import { PluginServiceClient, type PluginServiceClientOptions } from "./client.js";
import { PluginEventStream, type PluginEventStreamOptions } from "./events.js";
import { silentLogger, type Logger } from "./logger.js";

/**
 * The common case wired up: a REST client, an event stream sharing its credentials, and a shutdown
 * path that closes both. A plugin service's `main` should be a few lines, and everything below is
 * boilerplate every service would otherwise copy.
 */

export interface PluginServiceOptions
    extends
        Pick<PluginServiceClientOptions, "baseUrl" | "token" | "pluginId" | "fetch" | "retry" | "timeoutMs">,
        Pick<PluginEventStreamOptions, "clientId" | "createWebSocket" | "reconnect" | "heartbeatMs"> {
    logger?: Logger;
    /**
     * Called once per successful handshake — including after a reconnect, which is the point: a
     * stateless service reconciles here, because a dropped socket means it missed events.
     */
    onReady?: (identity: PluginIdentity, client: PluginServiceClient) => void | Promise<void>;
    /**
     * A container of the plugin's types changed. Live events run as they arrive. After a reconnect
     * the platform replays what the old socket missed (`events.ts`), and those run **one at a time**,
     * so a catch-up of a thousand rows is not a thousand concurrent API calls. At least once: a
     * handler must tolerate hearing a change twice.
     */
    onContainerChanged?: (event: ContainerChanged, client: PluginServiceClient) => void | Promise<void>;
    /**
     * Close cleanly on SIGINT/SIGTERM. On by default because a container runtime sends one on every
     * deploy; set false when the host already owns process lifecycle.
     */
    handleSignals?: boolean;
}

export interface PluginService {
    readonly client: PluginServiceClient;
    readonly events: PluginEventStream;
    /** Connects and resolves once the platform has answered `serviceWelcome`. */
    start(): Promise<PluginIdentity>;
    stop(): void;
}

/**
 * Closes the event stream on the first SIGINT or SIGTERM. Returns the service's `stop`, which takes
 * both listeners off again before closing the stream.
 */
function closeOnSignals(events: PluginEventStream, logger: Logger): () => void {
    const shutdown = (): void => {
        logger.info("plugin service shutting down");
        events.close();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return (): void => {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        events.close();
    };
}

/**
 * A plugin service's two halves to the platform — its API client and its event stream — wired to the
 * handlers the options name.
 */
export function definePluginService(options: PluginServiceOptions): PluginService {
    const logger = options.logger ?? silentLogger;
    const client = new PluginServiceClient({ ...options, logger });
    const events = new PluginEventStream({ ...options, logger });

    if (options.onContainerChanged) {
        const handler = options.onContainerChanged;
        let replays: Promise<void> = Promise.resolve();
        events.onContainerChanged((event, meta) => {
            // The handler is the plugin's code and may reject; a rejected promise here would be an
            // unhandled rejection, which on Node kills the process by default.
            const run = (): Promise<void> =>
                Promise.resolve(handler(event, client)).catch((error: unknown) => {
                    logger.error("onContainerChanged failed", error);
                });
            if (meta.replayed) {
                replays = replays.then(run);
            } else {
                void run();
            }
        });
    }

    if (options.onReady) {
        const handler = options.onReady;
        events.onStateChange((state) => {
            if (state !== "open" || !events.identity) {
                return;
            }
            void Promise.resolve(handler(events.identity, client)).catch((error: unknown) => {
                logger.error("onReady failed", error);
            });
        });
    }

    const stop =
        options.handleSignals !== false
            ? closeOnSignals(events, logger)
            : (): void => {
                  events.close();
              };

    return {
        client,
        events,
        async start(): Promise<PluginIdentity> {
            events.start();
            return events.ready();
        },
        stop(): void {
            stop();
        }
    };
}

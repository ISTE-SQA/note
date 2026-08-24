import { PluginServiceClient } from "./client.js";
import { silentLogger, type Logger } from "./logger.js";
import { serveRpc, type RpcHandlers, type RpcServer } from "./rpc.js";

/**
 * A service whose whole job is answering "what does this container say?" (ADR 0036).
 *
 * Three plugins need one and none of them needed a backend for any other reason: `calendar`, `table`
 * and `excalidraw` store their content in a shape only they can read, so the platform's projection
 * door has nobody to ask and the agent sees a title. What each of them actually contributes is one
 * function — a container in, a paragraph out — and everything around it is the same boilerplate:
 * read a token from the environment, refuse to start without it, listen, log, shut down cleanly.
 *
 * So that boilerplate is here, once. A service that grows a second reason to exist stops using this
 * and calls {@link serveRpc} directly, which is what the four mirrors already do.
 */

export const toTextAction = "container.toText";

export interface ProjectionInput {
    containerId: string;
    containerType: string;
    /** Whose reading this is. A projection is composed at the reader's authority, never the service's. */
    userId: string;
    /**
     * The walk this answer is part of, when it is part of one.
     *
     * Present whenever the platform asked, and it must be passed straight back to
     * `client.getContainerText` to read another container's projection — it is what says which walk
     * the read belongs to, and therefore what is left of its depth and its character budget. A
     * service that drops it can still read, but only as itself and only its own containers.
     */
    ticket?: string;
    client: PluginServiceClient;
}

export interface TextProjectionOptions {
    pluginId: string;
    /** Environment prefix: `TABLE` reads `TABLE_SERVICE_TOKEN`, `TABLE_SERVICE_PORT`, `TABLE_SERVICE_URL`. */
    env: string;
    defaultPort: number;
    logger?: Logger;
    /** One container's text. Throwing is allowed and reported; returning "" means "nothing to say". */
    project(input: ProjectionInput): Promise<string> | string;
    /**
     * Anything else this service answers, by capability or action name.
     *
     * A projection service is usually only that — one question, one answer — but "only that" turned
     * out to be why a `table@1` could be read by the assistant and not written by it: the capability
     * that fills a table was registered in a page, and this service, which is the only piece of the
     * table plugin that runs on a server, had no room for a second handler. It does now, and
     * `container.toText` is merged over whatever is here so a projection service cannot accidentally
     * stop being one.
     */
    handlers?: RpcHandlers;
}

export interface TextProjectionService {
    readonly client: PluginServiceClient;
    readonly rpc: RpcServer;
    close(): Promise<void>;
}

/**
 * Starts the listener, or exits with a message saying which token is missing.
 *
 * Exiting rather than running tokenless is deliberate: a service that answers without being able to
 * authenticate anything is worse than one that is not there, because the platform's fallback for
 * "no service" is a title and its fallback for "a service that fails every call" is also a title —
 * arrived at slowly, once per read, forever.
 */
export function serveTextProjection(options: TextProjectionOptions): TextProjectionService {
    const logger = options.logger ?? silentLogger;
    const baseUrl = process.env.NOTE_URL ?? "http://127.0.0.1:8080";
    const token = process.env[`${options.env}_SERVICE_TOKEN`] ?? process.env.NOTE_SERVICE_TOKEN ?? "";
    const port = Number(process.env[`${options.env}_SERVICE_PORT`] ?? options.defaultPort);

    if (!token) {
        logger.error(
            `${options.env}_SERVICE_TOKEN is not set. Issue one with \`npm run plugin:token ${options.pluginId}\` ` +
                `and put it in .env as ${options.env}_SERVICE_TOKEN.`
        );
        process.exit(1);
    }

    const client = new PluginServiceClient({ baseUrl, token, pluginId: options.pluginId, logger });
    const rpc = serveRpc({
        port,
        token,
        logger,
        handlers: {
            ...options.handlers,
            async [toTextAction](envelope) {
                const payload = (envelope.payload ?? {}) as { ticket?: unknown };
                const text = await options.project({
                    containerId: envelope.containerId,
                    containerType: envelope.containerType,
                    userId: envelope.userId,
                    ...(typeof payload.ticket === "string" && { ticket: payload.ticket }),
                    client
                });
                return { text };
            }
        }
    });

    const close = async (): Promise<void> => {
        await rpc.close();
    };
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.once(signal, () => {
            logger.info(`${options.pluginId} shutting down`);
            void close().then(() => process.exit(0));
        });
    }

    return { client, rpc, close };
}

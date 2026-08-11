import { loadConfig } from "./config.js";
import { buildApp } from "./http/app.js";
import { wsCloseCodes } from "@note/protocol";

/**
 * Process entry point. Everything interesting lives in {@link buildApp}; this file only owns the
 * lifecycle, so tests can build an app without ever binding a port.
 */
async function main(): Promise<void> {
    const config = loadConfig();
    const app = await buildApp(config);

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        app.server.log.info({ signal }, "shutting down");

        // Tell live clients to reconnect elsewhere before the listener goes away, otherwise they see
        // an abrupt close and back off as if the server had crashed.
        for (const connection of app.connections.all()) {
            connection.close(wsCloseCodes.goingAway, "Server shutting down");
        }

        const timeout = setTimeout(() => {
            app.server.log.error("graceful shutdown timed out; forcing exit");
            process.exit(1);
        }, 10_000);
        timeout.unref();

        try {
            await app.close();
            process.exit(0);
        } catch (error) {
            app.server.log.error({ err: error }, "error during shutdown");
            process.exit(1);
        }
    };

    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("unhandledRejection", (reason) => {
        app.server.log.error({ err: reason }, "unhandled rejection");
    });

    await app.server.listen({ port: config.PORT, host: config.HOST });
}

main().catch((error: unknown) => {
    // The logger may not exist yet (a bad config fails before the app is built), so this one place
    // writes straight to stderr.
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
});

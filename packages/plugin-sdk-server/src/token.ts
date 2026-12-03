import { readFileSync } from "node:fs";
import { sleep } from "./backoff.js";
import { silentLogger, type Logger } from "./logger.js";
import { serveRpc } from "./rpc.js";

/**
 * A service's token, and what it does until it has one (ADR 0233).
 *
 * A service used to exit without a token. That stopped working once a plugin's backend serves its own
 * bundle: the platform installs a plugin by reading its `plugin.json`, a token can only be issued for
 * an installed plugin, and a service that exits without a token never serves the `plugin.json` that
 * would let it get one. On a fresh deployment that is a deadlock.
 *
 * So a service without a token serves its bundle and `/health`, refuses every RPC call (the token it
 * checks against is empty, which nothing matches), and waits. Refusing is immediate, so the platform's
 * fallback — a container's title instead of its text — is reached at once rather than by timeout.
 */

export interface TokenWaitOptions {
    /** Environment prefix: `MAIL` reads `MAIL_SERVICE_TOKEN`. */
    env: string;
    pluginId: string;
    /** The port the service will answer on; the bundle is served there meanwhile. */
    port: number;
    /** The plugin's `dist/` (`bundleBeside(import.meta.url)`). */
    bundle: string;
    logger?: Logger;
    /** How often the token is looked for again. */
    pollMs?: number;
}

/**
 * The token, if there is one: `<ENV>_SERVICE_TOKEN`, then `NOTE_SERVICE_TOKEN`, then the file named
 * by `NOTE_SERVICE_TOKEN_FILE`.
 *
 * The per-service variable comes first because one development `.env` carries a token per service.
 * The file is how a deployment hands it over: a mounted Secret key appears in a running pod once the
 * key is written, where an environment variable would need a restart.
 */
function readServiceToken(env: string): string {
    const fromEnv = process.env[`${env}_SERVICE_TOKEN`] ?? process.env.NOTE_SERVICE_TOKEN ?? "";
    if (fromEnv) {
        return fromEnv;
    }
    const file = process.env.NOTE_SERVICE_TOKEN_FILE;
    if (!file) {
        return "";
    }
    try {
        return readFileSync(file, "utf8").trim();
    } catch {
        // Not written yet: the Secret's key appears only once the token Job has minted it.
        return "";
    }
}

/**
 * The service token, now if there is one, or once it arrives. Until then the bundle is served on
 * `port`, and that listener is closed before this resolves, so the caller can listen there itself.
 */
export async function waitForToken(options: TokenWaitOptions): Promise<string> {
    const logger = options.logger ?? silentLogger;
    let token = readServiceToken(options.env);
    if (token) {
        return token;
    }
    logger.warn(
        `${options.env}_SERVICE_TOKEN is not set, so this service serves its bundle and nothing else. ` +
            `Issue one with \`npm run plugin:token ${options.pluginId}\` and put it in .env as ` +
            `${options.env}_SERVICE_TOKEN (deployed, it arrives in NOTE_SERVICE_TOKEN_FILE).`
    );
    const waiting = serveRpc({ token: "", port: options.port, handlers: {}, bundle: options.bundle, logger });
    await waiting.listening;
    while (!token) {
        await sleep(options.pollMs ?? 5_000);
        token = readServiceToken(options.env);
    }
    await waiting.close();
    logger.info(`a service token arrived for ${options.pluginId}; starting`);
    return token;
}

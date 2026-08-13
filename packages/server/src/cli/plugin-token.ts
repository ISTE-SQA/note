import pino from "pino";
import { loadConfig } from "../config.js";
import { SecretBox } from "../crypto/secretbox.js";
import { createDatabase } from "../db/index.js";
import { PluginRegistry } from "../plugins/registry.js";

/**
 * Issues a plugin service's token (D9) and prints it once.
 *
 * A service authenticates to the platform with this, and — since ADR 0010 — the platform
 * authenticates *to the service* with the same value, so both ends need it. The platform keeps a hash
 * for verifying inbound calls and a sealed copy for making outbound ones; the process that runs the
 * service gets it from its environment, which is why this prints an `export`-shaped line.
 *
 * Re-issuing invalidates the previous token. That is the right default for a credential that is only
 * ever shown once: "I lost it" and "it leaked" want the same answer.
 *
 *     npm run plugin:token dev.note.mail
 */
async function main(): Promise<void> {
    const pluginId = process.argv[2];
    if (!pluginId) {
        console.error("usage: npm run plugin:token <pluginId>");
        process.exitCode = 1;
        return;
    }

    const config = loadConfig();
    const { db, close } = createDatabase(config);
    const registry = new PluginRegistry(db, pino({ level: "warn" }), fetch, new SecretBox(config));

    try {
        const issued = await registry.issueServiceToken(pluginId);
        console.log(`# service token for ${issued.pluginId}, issued ${issued.issuedAt}`);
        console.log(`# put this in .env — it is shown once, and re-issuing invalidates it`);
        console.log(`NOTE_SERVICE_TOKEN=${issued.token}`);
    } catch (error) {
        console.error(`could not issue a token: ${(error as Error).message}`);
        process.exitCode = 1;
    } finally {
        await close();
    }
}

await main();

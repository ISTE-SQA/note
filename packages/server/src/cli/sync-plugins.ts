import pino from "pino";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";
import { PluginRegistry } from "../plugins/registry.js";

/**
 * Points every installed plugin at the build that is on disk now, and installs any first-party
 * plugin that is missing.
 *
 * ## Why this is needed at all
 *
 * A plugin's manifest is fetched once, at install time, and stored (`PluginRegistry.install`). That
 * is right for production — the manifest is hostile input from another origin, and re-reading it on
 * every page load would be both a request per load and a trust decision per load. It is a trap in
 * development, because a plugin build content-hashes its entry: rebuild the document plugin and the
 * platform still asks for `index-<oldhash>.js`, which `emptyOutDir` has just deleted. The plugin
 * 404s, and every container of its type is broken until somebody refreshes it.
 *
 * Nothing about that is obvious from the symptom. The sidebar still works — the directory plugin is
 * the one whose bundle rarely changes — so the instance looks alive while every document in it fails
 * to mount. `npm run plugins:sync` is the answer to "I rebuilt and now nothing opens".
 *
 * ## What it does
 *
 * `refresh` for everything already installed, which is the registry's own upgrade path: re-fetch,
 * re-validate, store. Then `install` for any first-party origin that has no row yet — which is how a
 * newly written plugin gets into a development instance without a trip through the admin UI.
 *
 * It is deliberately not automatic. A server that re-read manifests on boot would be a server that
 * trusts a plugin origin on boot, and the difference between development and production would be a
 * thing to remember rather than a thing to run.
 */

/** The first-party plugins, and where `scripts/serve-plugins.mjs` puts them. */
const firstParty = ["directory", "document", "file", "probe", "table"];

async function main(): Promise<void> {
    const config = loadConfig();
    const { db, close } = createDatabase(config);
    const log = pino({ level: "warn" });
    const registry = new PluginRegistry(db, log);

    const origin = process.env.PLUGIN_ORIGIN_URL ?? `http://127.0.0.1:${process.env.PLUGIN_ORIGIN_PORT ?? 4310}`;
    let failed = false;

    const installed = await registry.list();
    for (const plugin of installed) {
        try {
            const before = plugin.manifest.frontend?.entry;
            const after = (await registry.refresh(plugin.id)).manifest.frontend?.entry;
            console.log(`refreshed ${plugin.id}${before === after ? " (unchanged)" : `\n    ${before} -> ${after}`}`);
        } catch (error) {
            failed = true;
            console.error(`could not refresh ${plugin.id}: ${(error as Error).message}`);
        }
    }

    const known = new Set(installed.map((plugin) => plugin.id));
    for (const name of firstParty) {
        const url = `${origin}/${name}`;
        if (installed.some((plugin) => plugin.url === url)) {
            continue;
        }
        try {
            const plugin = await registry.install(url);
            // A plugin whose id was installed from a *different* origin is a conflict the registry
            // raises for us; this only reports the ones that were genuinely new.
            console.log(`${known.has(plugin.id) ? "reinstalled" : "installed"} ${plugin.id} from ${url}`);
        } catch (error) {
            failed = true;
            console.error(`could not install ${url}: ${(error as Error).message}`);
        }
    }

    await close();
    if (failed) {
        process.exitCode = 1;
    }
}

await main();

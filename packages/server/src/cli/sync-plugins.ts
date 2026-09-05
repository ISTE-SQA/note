import pino from "pino";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";
import { PluginRegistry } from "../plugins/registry.js";
import { RedisBus } from "../ws/bus.js";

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
 *
 * ## Telling the server
 *
 * This writes to the database from a process of its own, so a *running* server learns nothing from
 * it — and one thing it caches is the container-type map, which is deliberately not on a timer
 * (`ContainerTypeRegistry`: a stale entry there would let a disabled plugin keep accepting new
 * containers). Installing a new plugin and then being told "Unknown container type" until the server
 * is restarted is the shape that bug takes.
 *
 * So the last thing this does is publish the same `plugin.changed` message the server publishes when
 * an admin installs something through the API, on the same bus. Every instance drops its cache and
 * every open browser reloads the affected plugin, exactly as if the install had come through a route.
 */

/** The first-party plugins, and where `scripts/serve-plugins.mjs` puts them. */
const firstParty = [
    "calendar",
    "chat",
    "directory",
    "document",
    "excalidraw",
    "file",
    "hylimo",
    "literature",
    "mail",
    "mediawiki",
    "rocketchat",
    "table",
    "workflow"
];

/**
 * The two fixtures, which are **not** first-party plugins and must never reach a real instance.
 *
 * `probe` reaches for an external origin and ships `* { color: red !important }` on purpose, so that
 * the end-to-end suite can prove the two isolation claims in Note.md §2.4 against something that
 * fights back; `disposable` is one container type drawing one line, so that "this plugin is
 * disabled" is a sentence a test can read on screen. Both say so in their own manifests, and
 * `probe`'s has said "must never be installed on a real instance" since it was written.
 *
 * It said it to nobody. This list was one list, `probe` was in it, and the deployment's
 * `note-plugins-sync-*` Job runs this file — so every instance the OpenTofu configuration has ever
 * brought up installed the hostile fixture as its fourteenth plugin, offered its container type in
 * the creation menu, and let it make its blocked cross-origin request on every mount. The CSP and
 * the shadow root held, which is why nothing ever looked wrong.
 *
 * Installed when `NODE_ENV` is `development`, or on `--fixtures` for a test instance that runs as
 * something else. The end-to-end suite does not rely on either: `e2e/global-setup.ts` carries its
 * own list and installs what it needs itself.
 */
const fixtures = ["disposable", "probe"];

/**
 * Whether this run installs the fixtures.
 *
 * `NODE_ENV` rather than a flag as the default, because the failure this guards against is somebody
 * *not* passing something: the deployment's Job runs this file with no arguments at all, and an
 * opt-out would have had to be remembered in `jobs.tf` for ever. `--fixtures` is for a test instance
 * that runs as `test` or `production` and wants them anyway.
 */
function installFixtures(config: ReturnType<typeof loadConfig>): boolean {
    return config.NODE_ENV === "development" || process.argv.includes("--fixtures");
}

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

    // A fixture already installed is still refreshed by the loop above — taking one away from an
    // instance that has it is `DELETE /api/plugins/:id`, deliberately, because this file's job is to
    // keep builds in step and removing a container type from under its containers is not that.
    const wanted = [...firstParty, ...(installFixtures(config) ? fixtures : [])];

    const known = new Set(installed.map((plugin) => plugin.id));
    for (const name of wanted) {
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

    await announce(config, log);
    await close();
    if (failed) {
        process.exitCode = 1;
    }
}

/**
 * Publishes one `plugin.changed`, which every running instance turns into "drop the container-type
 * cache and tell the browsers".
 *
 * Best-effort by design: with no Redis, `RedisBus.connect` hands back the local bus, publishing goes
 * nowhere, and a single-instance development setup is exactly where a restart is cheapest. Saying so
 * is better than pretending it worked.
 */
async function announce(config: ReturnType<typeof loadConfig>, log: pino.Logger): Promise<void> {
    const bus = await RedisBus.connect(config, log, "plugins-sync");
    try {
        bus.publish("plugin.changed", {
            channel: "system",
            type: "pluginChanged",
            pluginId: "*",
            change: "upgraded",
            registryVersion: Math.floor(Date.now() / 1000)
        });
        // The publish is fire-and-forget on a socket that is about to be closed; a beat is enough for
        // it to leave, and it is the difference between the message arriving and not.
        await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
        await bus.close();
    }
}

await main();

import pino from "pino";
import { BlobStorage } from "../blobs/storage.js";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";
import { PluginBundleCopy } from "../plugins/bundle-copy.js";
import { PluginRegistry } from "../plugins/registry.js";
import { fingerprintOfPem } from "../plugins/signature.js";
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
 * The sweep a running server makes on its own clock (ADR 0102) for everything already installed:
 * re-fetch, re-validate, and store **only** what moved — so a deploy that rebuilt nothing announces
 * nothing. Then `install` for any first-party origin that has no row yet, which is how a newly written
 * plugin gets into an instance without a trip through the admin UI. That second half is the job this
 * file still has; the first is only here so a deploy is in step before the server's next tick.
 *
 * There is no per-plugin refresh any more (ADR 0102): a plugin's version is a digest of its build, so
 * there is nothing to pin and nothing for a person to ask for.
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

/**
 * The first-party plugins, and where development serves each (ADR 0233): a plugin with a service is
 * served by that service, on the port its `<env>_SERVICE_PORT` names; the others by
 * `scripts/serve-plugins.mjs`, at `/<name>` on the plugin origin. A deployment names every URL itself
 * in `PLUGIN_URLS`, and installs only what it names there.
 */
const firstParty: Record<string, { env: string; port: number } | null> = {
    calendar: { env: "CALENDAR", port: 4317 },
    chat: null,
    directory: null,
    document: null,
    excalidraw: { env: "DRAWING", port: 4316 },
    file: null,
    hylimo: { env: "HYLIMO", port: 4318 },
    literature: { env: "LITERATURE", port: 4314 },
    mail: { env: "MAIL", port: 4311 },
    mediawiki: { env: "MEDIAWIKI", port: 4313 },
    rocketchat: { env: "ROCKETCHAT", port: 4312 },
    table: { env: "TABLE", port: 4315 },
    workflow: null
};

/**
 * The two fixtures, which are **not** first-party plugins and must never reach a real instance.
 *
 * `probe` reaches for an external origin and ships `* { color: red !important }` on purpose, so that
 * the end-to-end suite can prove the two plugin isolation claims against something that
 * fights back; `disposable` is one container type drawing one line, so that "this plugin is
 * disabled" is a sentence a test can read on screen. Both say so in their own manifests, and
 * `probe`'s has said "must never be installed on a real instance" since it was written.
 *
 * It said it to nobody. This list was one list, `probe` was in it, and the deployment's
 * `note-plugins-sync-*` Job runs this file — so every instance the deployment had ever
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

/**
 * Which plugin to install from which URL: `PLUGIN_URLS` (a JSON object, name to URL) when the
 * deployment sets it, otherwise every first-party plugin where development serves it. The fixtures
 * come from the plugin origin either way, and only when {@link installFixtures} says so.
 */
function wantedUrls(config: ReturnType<typeof loadConfig>): Map<string, string> {
    const origin = process.env.PLUGIN_ORIGIN_URL ?? `http://127.0.0.1:${process.env.PLUGIN_ORIGIN_PORT ?? 4310}`;
    const configured = process.env.PLUGIN_URLS;
    const urls = new Map<string, string>(
        configured
            ? Object.entries(JSON.parse(configured) as Record<string, string>)
            : Object.entries(firstParty).map(([name, service]) => [
                  name,
                  service
                      ? `http://127.0.0.1:${process.env[`${service.env}_SERVICE_PORT`] ?? service.port}`
                      : `${origin}/${name}`
              ])
    );
    if (installFixtures(config)) {
        for (const name of fixtures) {
            urls.set(name, `${origin}/${name}`);
        }
    }
    return urls;
}

/**
 * The fingerprint of the key every plugin this run installs must be signed with: `PLUGIN_PUBLISHER_KEY`,
 * a PEM public key, which the deployment sets to Note's (ADR 0233). Unset, which is development, each
 * plugin keeps the key it presented when it was first installed.
 */
function expectedPublisher(): string | undefined {
    const pem = process.env.PLUGIN_PUBLISHER_KEY?.trim();
    return pem ? fingerprintOfPem(pem) : undefined;
}

/**
 * Installs every wanted plugin, unless the installation already holds exactly the build its URL serves:
 * a plugin not installed yet, one installed from another URL — the shared plugin origin every
 * first-party plugin used to come from — and one not yet pinned to `expect`. Answers how many it changed
 * and whether any failed.
 */
async function installWanted(
    registry: PluginRegistry,
    urls: Map<string, string>,
    expect: string | undefined
): Promise<{ changed: number; failed: boolean }> {
    const installed = await registry.list();
    let changed = 0;
    let failed = false;
    for (const url of urls.values()) {
        try {
            const plugin = await registry.install(url, true, {
                move: true,
                unlessSame: true,
                ...(expect && { expect })
            });
            const before = installed.find((row) => row.id === plugin.id);
            if (before?.updatedAt === plugin.updatedAt) {
                continue;
            }
            console.log(
                !before
                    ? `installed ${plugin.id} from ${url}`
                    : before.url !== url
                      ? `moved ${plugin.id} from ${before.url} to ${url}`
                      : `re-pinned ${plugin.id} to ${plugin.publisher?.fingerprint ?? "no key"}`
            );
            changed += 1;
        } catch (error) {
            failed = true;
            console.error(`could not install ${url}: ${(error as Error).message}`);
        }
    }
    return { changed, failed };
}

async function main(): Promise<void> {
    const config = loadConfig();
    const { db, close } = createDatabase(config);
    const log = pino({ level: "warn" });
    const registry = new PluginRegistry(db, log);
    // The copy is filled here too (ADR 0233): this is what adopts a deploy's builds first, so it is what
    // has to put their files in the store before any browser is told about them.
    const storage = new BlobStorage(config, log);
    registry.bundleCopy = new PluginBundleCopy(storage, registry, log);
    // A fresh checkout or CI has no bucket until something makes one, and this may run before the
    // server ever has: the same development-only step the server takes at boot. A deployment's
    // bucket is the ensure-bucket Job's, which this one waits for.
    if (config.NODE_ENV === "development" || config.NODE_ENV === "test") {
        await storage.ensureBucket();
    }

    const installed = await registry.list();
    // Everything already installed, exactly as the running server's own clock does it: re-read, and
    // adopted only where the origin moved. An origin that cannot be read keeps its registration — the
    // rule the clock follows, because an origin mid-restart must not cost a working plugin anything.
    const adopted = await registry.syncFromOrigins("plugins:sync");
    console.log(
        adopted === 0
            ? `all ${installed.length} installed plugins are in step with their origins`
            : `adopted ${adopted} rebuilt plugin${adopted === 1 ? "" : "s"}`
    );

    // A plugin already installed and no longer wanted — a fixture, a backend the chart turned off —
    // is still kept in step by the sweep above, and served from the copy. Taking one away is
    // `DELETE /api/plugins/:id`, deliberately: removing a container type from under its containers is
    // not this file's job.
    const { changed, failed } = await installWanted(registry, wantedUrls(config), expectedPublisher());

    // Only when something moved. A deploy re-runs this Job on every revision, and an announcement of
    // nothing is every connected browser tearing its plugins down and importing them again.
    if (adopted + changed > 0) {
        await announce(config, log, await registry.registryVersion());
    }
    storage.close();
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
async function announce(
    config: ReturnType<typeof loadConfig>,
    log: pino.Logger,
    registryVersion: number
): Promise<void> {
    const bus = await RedisBus.connect(config, log, "plugins-sync");
    try {
        bus.publish("plugin.changed", {
            channel: "system",
            type: "pluginChanged",
            pluginId: "*",
            change: "upgraded",
            // The registry's own number rather than a clock reading: a desktop app keeps it, and one
            // that differed from what the server's welcome later says would be one more pass for nothing.
            registryVersion
        });
        // The publish is fire-and-forget on a socket that is about to be closed; a beat is enough for
        // it to leave, and it is the difference between the message arriving and not.
        await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
        await bus.close();
    }
}

await main();

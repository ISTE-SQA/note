import { adminApi, privateRootId, testsRoot, type Admin } from "./fixtures.js";

/** Where `npm run dev:plugins` serves the first-party bundles, as in `playwright.config.ts`. */
const pluginOrigin = process.env.PLUGIN_ORIGIN ?? "http://127.0.0.1:4310";

/** Where `ChatService` puts a chat the user did not choose a place for. */
const chatsRoot = "Chats";

/** Every first-party plugin, in no particular order: none of them depends on another. */
const firstParty = ["directory", "document", "file", "probe"];

/**
 * Two things, before the run starts: throw away the previous run's fixtures, and bring the installed
 * plugins up to date with the bundles that were just built.
 *
 * Deleting at the start rather than at the end is deliberate: when a test fails, the containers it
 * made are still in the tree afterwards to be opened and looked at, and the next run still begins
 * from a clean sidebar. `DELETE /api/containers/:id` is a soft delete of the whole subtree, which is
 * exactly the granularity wanted here — one call takes everything the suite has ever made with it.
 *
 * The install is here for a subtler reason. A manifest is stored when a plugin is installed and is
 * not re-read afterwards, so a database that has been through a few milestones holds manifests that
 * predate whatever the current build declares — and the shell believes the stored copy, because in
 * production it is the truth. `POST /api/plugins` upserts, so this is the same call an upgrade makes,
 * and it means no spec has to depend on a plugin having been installed by a spec that runs earlier.
 */
export default async function globalSetup(): Promise<void> {
    const admin = await adminApi();
    try {
        await clearFixtures(admin);
        await installPlugins(admin);
    } finally {
        await admin.api.dispose();
    }
}

async function clearFixtures(admin: Admin): Promise<void> {
    const home = await privateRootId(admin);
    const listed = await admin.api.get(`/api/containers/${home}/children`, {
        headers: { authorization: `Bearer ${admin.token}` }
    });
    const items = ((await listed.json()) as { items: { id: string; title: string }[] }).items;
    // `Tests` is where every spec puts what it makes; `Chats` is where the agent panel puts a
    // conversation that was started with no directory in mind, so the agent spec fills it without
    // ever naming it. Both are the same kind of leftover.
    for (const title of [testsRoot, chatsRoot]) {
        const previous = items.find((item) => item.title === title);
        if (previous) {
            await admin.api.delete(`/api/containers/${previous.id}`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
        }
    }
}

async function installPlugins(admin: Admin): Promise<void> {
    for (const name of firstParty) {
        const response = await admin.api.post("/api/plugins", {
            headers: { authorization: `Bearer ${admin.token}` },
            data: { url: `${pluginOrigin}/${name}` }
        });
        if (!response.ok()) {
            // Not fatal: a suite that needs this plugin will fail with its own message, which is more
            // use than a setup that refuses to run the whole suite because one bundle is missing.
            console.warn(`could not install the ${name} plugin: ${response.status()} ${await response.text()}`);
        }
    }
}

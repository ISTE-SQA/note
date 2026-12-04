import type { FullConfig } from "@playwright/test";
import { request as playwrightRequest } from "@playwright/test";
import {
    accountEmail,
    accountName,
    adminPassword,
    partnerAccountEmail,
    partnerAccountName,
    partnerPassword,
    pluginOrigin,
    privateRootId,
    resetLayout,
    seedEmail,
    seedPassword,
    serverUrl,
    signInApi,
    type Admin
} from "./fixtures.js";
import { pluginServices, serviceUrl } from "../scripts/lib/plugin-services.mjs";

/**
 * Every first-party plugin the suite depends on, in no particular order: none of them depends on
 * another. `chat` and `workflow` are here because the agent and the canvas are plugins now (ADR 0052)
 * — without them those containers open as unknown types and the agent's button is not drawn at all.
 * `table` because a chat imports a markdown table into one (ADR 0009), and `hylimo` because
 * `diagrams.spec.ts` opens one (ADR 0085). `disposable` is the one nothing depends on, which is what
 * it is for: `plugins.spec.ts` disables it, and a plugin is disabled for the whole instance rather
 * than for the worker that did it.
 */
const firstParty = ["chat", "directory", "disposable", "document", "file", "hylimo", "probe", "table", "workflow"];

/**
 * Three things, before the run starts: make sure every worker has an account of its own, throw away
 * the previous run's fixtures in each of them, and bring **every** installed plugin up to date with
 * the bundles that were just built — not only the four this suite depends on.
 *
 * Deleting at the start rather than at the end is deliberate: when a test fails, the containers it
 * made are still in the tree afterwards to be opened and looked at, and the next run still begins
 * from a clean sidebar. `DELETE /api/containers/:id` is a soft delete of the whole subtree, which is
 * exactly the granularity wanted here — one call per top-level row takes everything under it.
 *
 * The install is here for a subtler reason. A manifest is stored when a plugin is installed and is
 * not re-read afterwards, so a database that has been through a few milestones holds manifests that
 * predate whatever the current build declares — and the shell believes the stored copy, because in
 * production it is the truth. `POST /api/plugins` upserts, so this is the same call an upgrade makes,
 * and it means no spec has to depend on a plugin having been installed by a spec that runs earlier.
 * It is also the one piece of state the workers genuinely share, which is why it happens once, here,
 * rather than in a `beforeAll` that several of them would race.
 */
export default async function globalSetup(config: FullConfig): Promise<void> {
    const seed = await signInApi(seedEmail, seedPassword, "the seeded admin must be able to log in");
    try {
        await installPlugins(seed);
        // Sequential on purpose: this is a handful of round trips against a server that is very
        // probably still warming up, and a race here would be a race in the thing that exists to
        // stop races.
        for (let index = 0; index < config.workers; index += 1) {
            const worker = await ensureAccount(seed, index);
            try {
                await clearFixtures(worker);
                await resetLayout(worker);
            } finally {
                await worker.api.dispose();
            }
            /*
             * And the account that worker shares with (ADR 0112). A **member**, not an admin: what is
             * being tested is an ordinary collaborator, and an administrator would pass a check by
             * being one rather than by having been granted something.
             *
             * Its fixtures are cleared too, because a share lives in the *sharer's* tree — so last
             * run's shared folders are in here rather than in the worker's account, where clearing
             * would never have reached them.
             */
            const partner = await ensureAccount(seed, index, "partner");
            try {
                await clearFixtures(partner);
            } finally {
                await partner.api.dispose();
            }
        }
    } finally {
        await seed.api.dispose();
    }
}

/**
 * This worker's account, invited and redeemed if it is not there yet.
 *
 * Accounts are invitation-only and there is no other door, which is the right shape: the suite
 * provisions itself through the same flow a person would, so a break in it fails here rather than
 * halfway through `auth.spec.ts`. They are kept between runs — an account is not a fixture, and
 * redeeming eight invites per run would be eight argon2 hashes nobody asked for.
 */
async function ensureAccount(seed: Admin, index: number, kind: "worker" | "partner" = "worker"): Promise<Admin> {
    const partner = kind === "partner";
    const email = partner ? partnerAccountEmail(index) : accountEmail(index);
    const password = partner ? partnerPassword : adminPassword;
    const api = await playwrightRequest.newContext({ baseURL: serverUrl });
    const login = await api.post("/api/auth/login", { data: { email, password } });
    if (login.ok()) {
        const { accessToken } = (await login.json()) as { accessToken: string };
        return { api, token: accessToken };
    }
    await api.dispose();

    const invite = await seed.api.post("/api/auth/invites", {
        headers: { authorization: `Bearer ${seed.token}` },
        data: { email, role: partner ? "member" : "admin", ttlHours: 1 }
    });
    if (!invite.ok()) {
        throw new Error(`could not invite ${email}: ${invite.status()} ${await invite.text()}`);
    }
    const { token } = (await invite.json()) as { token: string };

    const redeemed = await seed.api.post("/api/auth/invites/redeem", {
        data: { token, displayName: partner ? partnerAccountName(index) : accountName(index), password }
    });
    if (!redeemed.ok()) {
        throw new Error(`could not create ${email}: ${redeemed.status()} ${await redeemed.text()}`);
    }
    return signInApi(email, password, `the ${kind} account just made for worker ${index} must log in`);
}

async function clearFixtures(admin: Admin): Promise<void> {
    const home = await privateRootId(admin);
    /*
     * **Everything at the top level, and every page of it.**
     *
     * `Tests` is where every spec puts what it makes, `Chats` is where the agent puts a conversation
     * started with no directory in mind, and `Memory` is what it writes when told to remember
     * something (ADR 0050) — so those three were deleted by name once, and the top level was declared
     * clean. It was not: a spec that renames a row leaves it under the new name, a drag test that
     * files something at the top level leaves it there, a failed drop leaves it wherever the mouse
     * came up. Deleting the whole level answered that — and then only ever deleted its *first page*,
     * because `/children` answers 200 rows unless asked otherwise and this asked for neither a limit
     * nor a second page. A run that made more than it could delete never caught up, and on 2026-09-10
     * three of the worker accounts held 500, 463 and 113 rows going back days.
     *
     * What that costs is not tidiness. The sidebar is a **virtual list**: it mounts the rows that fit
     * plus a dozen, so past about thirty rows `Tests` itself is not in the DOM — and `Tests` is the
     * row nearly every spec clicks to reach its own fixtures. The failure is a 30-second timeout on
     * `getByRole("treeitem", { name: "Tests" })` in whichever spec drew the short straw, which reads
     * as a broken tree rather than as an account nobody emptied. Which spec it lands on moves with the
     * clutter, which is exactly what made it look like flakiness.
     *
     * The account is the suite's own (`e2e-w<n>@note.local`), created by {@link ensureAccount} and
     * used for nothing else, so its top level *is* the previous runs' fixtures.
     *
     * Bounded rather than `while (true)`: a delete that silently fails would otherwise hang
     * `globalSetup`, which is the worst place in the suite to hang.
     */
    for (let page = 0; page < 20; page += 1) {
        const listed = await admin.api.get(`/api/containers/${home}/children?limit=500`, {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        const batch = ((await listed.json()) as { items: { id: string }[] }).items;
        if (batch.length === 0) {
            break;
        }
        for (const item of batch) {
            await admin.api.delete(`/api/containers/${item.id}`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
        }
    }
    /*
     * And the pointer that says where a chat goes, because deleting the folder does not clear it.
     *
     * A stale pointer at a folder that still exists — one a tree spec made, or renamed — sends every
     * chat of the next run somewhere the agent spec does not look, and the failure it produces is
     * "the sidebar has no Chats row", which reads as a bug in the sidebar. Cleared here rather than
     * worked around there: the folder is remade on first use, which is the behaviour being tested.
     */
    await admin.api.patch("/api/auth/me/settings", {
        headers: { authorization: `Bearer ${admin.token}` },
        /*
         * The favourites go with it, for the same reason and one more: they are ids of containers
         * that have just been deleted, and the sidebar's Favourites section is now a *tree* that
         * draws them. A leftover pin is a section full of rows pointing at nothing, in the panel
         * every other spec reads its assertions out of.
         */
        data: { defaultChatFolderId: null, memoryContainerId: null, favouriteContainerIds: [] }
    });
}

async function installPlugins(admin: Admin): Promise<void> {
    for (const name of firstParty) {
        const response = await admin.api.post("/api/plugins", {
            headers: { authorization: `Bearer ${admin.token}` },
            // A plugin with a service is installed from that service, which serves its bundle (ADR 0233).
            data: { url: name in pluginServices ? serviceUrl(name) : `${pluginOrigin}/${name}` }
        });
        if (!response.ok()) {
            // Not fatal: a suite that needs this plugin will fail with its own message, which is more
            // use than a setup that refuses to run the whole suite because one bundle is missing.
            console.warn(`could not install the ${name} plugin: ${response.status()} ${await response.text()}`);
        }
    }

    /*
     * And **everything else that happens to be installed**, which the ones above are not.
     *
     * A manifest is stored at install time and names content-hashed bundles, so every plugin in the
     * database goes stale the moment `build:plugins` runs — including the ones this suite does not
     * use. That is not harmless: the service-worker spec asserts that a second load is served from
     * cache, and it loads *every* plugin the shell knows about, so one stale manifest anywhere fails
     * a test about something else entirely.
     *
     * The server keeps these in step on its own (ADR 0102) and there is nothing to ask it with any more
     * (ADR 0102), so this waits for it: a suite that started inside the server's interval would
     * otherwise be racing a timer for its first spec. A build's `version` is a digest of what it
     * emitted, so "the registry holds the origin's version" is the whole of "in step".
     */
    await untilInStep(admin);
}

/** How long the server may take to adopt a rebuild. Its clock is ten seconds (`PLUGIN_AUTO_REFRESH_MS`). */
const inStepTimeoutMs = 30_000;

async function untilInStep(admin: Admin): Promise<void> {
    const headers = { authorization: `Bearer ${admin.token}` };
    const deadline = Date.now() + inStepTimeoutMs;
    let behind: string[] = [];
    while (Date.now() < deadline) {
        const installed = await admin.api.get("/api/plugins", { headers });
        if (!installed.ok()) {
            return;
        }
        behind = [];
        for (const plugin of (await installed.json()) as {
            id: string;
            url: string;
            version: string;
            enabled: boolean;
        }[]) {
            if (!plugin.enabled) {
                continue;
            }
            const built = await admin.api.get(`${plugin.url}/plugin.json`).catch(() => undefined);
            if (!built?.ok()) {
                // A plugin whose origin is not being served by this run. Its own specs will say so.
                continue;
            }
            const { version } = (await built.json()) as { version?: string };
            if (version !== undefined && version !== plugin.version) {
                behind.push(plugin.id);
            }
        }
        if (behind.length === 0) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    console.warn(`the server had not adopted the rebuilt ${behind.join(", ")} after ${inStepTimeoutMs / 1000}s`);
}

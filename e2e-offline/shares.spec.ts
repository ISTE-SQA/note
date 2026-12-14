import { expect, test, type Page } from "@playwright/test";
import { call, homeOf, make, remove, rowOf, signInApi } from "./api.js";
import { adminEmail, adminPassword, startHarness, type Harness } from "./harness.js";
import { signInWindow } from "./window.js";

/**
 * A share gained or withdrawn while the app's socket is down reaches the copy and the window
 * (3e9d81e50, cc2411919).
 *
 * The server says a grant moved over the socket — `aclChanged`, `unreadable` — and a welcome checks
 * again. Behind a proxy that carries the web and refuses WebSockets neither happens, so the access
 * sweep now runs on an answer over HTTP once the socket has been down for a while, and what its
 * share reconcile finds goes to the windows (`sharesMoved`, `SyncGateway.relaySharesMoved`).
 *
 * **Two accounts, neither made here.** The window is the development account; the sharer is
 * `npm run seed:sharing`'s partner. Everything the partner does here is to a folder this file made in
 * the partner's own Home, and that folder is deleted and purged at the end of each test. There is no
 * route that deletes an account, so throwaway accounts would outlive the run; the partner is skipped
 * for when it does not exist.
 *
 * The sweep's grace (60 s in the app) and interval (5 min) are shortened for this file's harness
 * only, through the options `AccessSweep` already takes; what is under test is what a sweep does, not
 * how long the app waits before one.
 */

const partnerEmail = process.env.SEED_SHARING_EMAIL ?? "robin@note.local";
const partnerPassword = process.env.SEED_SHARING_PASSWORD ?? "sharing-demo-password";

let harness: Harness;
let mine: string;
let myId: string;
let partner: string | undefined;

test.beforeAll(async () => {
    test.setTimeout(240_000);
    harness = await startHarness({ sweepGraceMs: 2_000, sweepIntervalMs: 5_000 });
    await harness.copyPlugins();
    const signedIn = await signInApi(adminEmail, adminPassword);
    if (!signedIn) {
        throw new Error("the development account has to be able to sign in");
    }
    mine = signedIn;
    const me = await call<{ id: string }>(mine, "GET", "/api/auth/me");
    myId = me.body!.id;
    partner = await signInApi(partnerEmail, partnerPassword);
});

test.afterAll(async () => {
    await harness?.stop();
});

async function signIn(page: Page): Promise<void> {
    await signInWindow(page, harness, { email: adminEmail, password: adminPassword });
    await expect.poll(() => harness.gateway.online, { timeout: 30_000 }).toBe(true);
}

/** A folder of the partner's with a page in it, shared with the development account. */
async function sharedFolder(name: string): Promise<{ id: string; title: string; page: string }> {
    const folder = await make(partner!, await homeOf(partner!), "directory", `Offline e2e ${name} ${Date.now()}`);
    const inside = await make(partner!, folder.id, "document", `${folder.title} page`);
    await share(folder.id, [myId]);
    return { ...folder, page: inside.id };
}

/** The complete list of people this folder is shared with; `[]` withdraws it. */
async function share(folderId: string, with_: string[]): Promise<void> {
    const answer = await call(partner!, "PUT", `/api/containers/${folderId}/acl`, {
        grants: with_.map((subjectId) => ({ subjectType: "user", subjectId, level: "view" }))
    });
    expect(answer.status, "sharing").toBe(204);
}

/** The window's Shared section row for a folder. */
const sharedRow = (page: Page, title: string) =>
    page.getByTestId("shared-section").getByRole("treeitem", { name: title, exact: true });

/** Refuses the socket and waits until the app knows: HTTP still answers, nothing live does. */
async function socketDown(): Promise<void> {
    harness.refuseSockets(true);
    // The heartbeat is what notices: the proxy leaves the app's half of the socket open.
    await expect.poll(() => harness.gateway.online, { timeout: 45_000 }).toBe(false);
}

test("forgets a share withdrawn while the socket is down, and the window drops it", async ({ page }) => {
    test.skip(!partner, `no ${partnerEmail} here: run npm run seed:sharing`);
    test.setTimeout(150_000);
    const folder = await sharedFolder("withdrawn");
    const root = await make(mine, await homeOf(mine), "directory", `Offline e2e sweep root ${Date.now()}`);
    await make(mine, root.id, "document", `${root.title} page`);
    try {
        await signIn(page);
        // The copy the person had: their own fixture, and the folder shared with them, recorded as a
        // share — which is what lets the next reconcile notice it went.
        const copied = await harness.copyEverything([{ ...(await rowOf(mine, root.id)), hasChildren: true }], {
            shared: [folder.id]
        });
        expect(copied.containers).toBeGreaterThanOrEqual(4);
        expect(await harness.holds(folder.id)).toBe(true);
        expect(await harness.holds(folder.page)).toBe(true);
        await expect(sharedRow(page, folder.title)).toBeVisible({ timeout: 20_000 });

        await socketDown();
        await share(folder.id, []);

        // Nothing is pushed: the sweep, started by an answer over HTTP, is the only way it can go.
        await expect.poll(() => harness.holds(folder.id), { timeout: 60_000 }).toBe(false);
        expect(await harness.holds(folder.page)).toBe(false);
        await expect(sharedRow(page, folder.title)).toHaveCount(0, { timeout: 30_000 });
    } finally {
        harness.refuseSockets(false);
        await remove(partner!, folder.id, true);
        await remove(mine, root.id);
        harness.forget(root.id);
    }
});

test("shows a share gained while the socket is down in the Shared section", async ({ page }) => {
    test.skip(!partner, `no ${partnerEmail} here: run npm run seed:sharing`);
    test.setTimeout(150_000);
    let folder: { id: string; title: string } | undefined;
    try {
        await signIn(page);
        await expect(page.getByTestId("shared-section")).toBeVisible({ timeout: 20_000 });
        await socketDown();

        folder = await sharedFolder("gained");
        // No `aclChanged` reaches this app, and the window reads the copy's Shared answer until the
        // sweep has the copy's answer refreshed and says `readChanged`.
        await expect(sharedRow(page, folder.title)).toBeVisible({ timeout: 60_000 });
        expect(harness.gateway.online, "and still with no socket").toBe(false);
    } finally {
        harness.refuseSockets(false);
        if (folder) {
            await remove(partner!, folder.id, true);
        }
    }
});

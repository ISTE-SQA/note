import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { call, homeOf, make, remove, rowOf, signInApi } from "./api.js";
import { adminEmail, adminPassword, serverUrl, startHarness, type Harness } from "./harness.js";
import { expand, row, signInWindow } from "./window.js";

/**
 * What the copy answers that the server used to be asked again (2026-12-14): a download of bytes the
 * window has already drawn, and a renamed container's new title in offline search — once from the
 * push, once from a pass over HTTP. Each test makes its own fixture in the development account's
 * Home and deletes it again.
 */

let harness: Harness;
let token: string;

test.beforeAll(async () => {
    // The first copy of the plugins' code is this hook's to pay (see `offline.spec.ts`).
    test.setTimeout(240_000);
    harness = await startHarness();
    await harness.copyPlugins();
    const signedIn = await signInApi(adminEmail, adminPassword);
    if (!signedIn) {
        throw new Error("the development account has to be able to sign in");
    }
    token = signedIn;
});

test.afterAll(async () => {
    await harness?.stop();
});

async function signIn(page: Page): Promise<void> {
    await signInWindow(page, harness, { email: adminEmail, password: adminPassword });
    await expect.poll(() => harness.gateway.online, { timeout: 30_000 }).toBe(true);
}

/** A directory in Home for one test, which is what every row of that test goes under. */
async function fixtureRoot(name: string): Promise<{ id: string; title: string }> {
    return make(token, await homeOf(token), "directory", `Offline e2e ${name} ${Date.now()}`);
}

/** Its row and its copy's, gone: see `Harness.forget` for why the copy is told directly. */
async function removeFixture(id: string): Promise<void> {
    await remove(token, id);
    harness.forget(id);
}

/** What offline search answers for these words, asked the way the shell asks it, through the origin. */
async function searchOffline(page: Page, words: string): Promise<{ status: number; hits: { containerId: string }[] }> {
    return page.evaluate(async (q) => {
        const response = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
        const body = (await response.json().catch(() => ({}))) as { hits?: { containerId: string }[] };
        return { status: response.status, hits: body.hits ?? [] };
    }, words);
}

/** A word nothing else in the instance has, so a hit on it is a hit on this fixture. */
function uniqueWord(prefix: string): string {
    return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

/**
 * **A save of a picture the window drew never reaches the server** (6b8d84cee).
 *
 * The viewer draws a file through the plain content URL, and the copy keeps it there. A save asks
 * for the same bytes with `&download=1`, which the copy is not keyed by — so online the lookup ahead
 * of the network missed and every download fetched the whole file again. Counted at the proxy, which
 * is the only place a request that reached the server leaves a mark.
 */
test("saves a picture it has drawn without asking the server for it again", async ({ page }) => {
    const fixture = await fixtureRoot("download");
    try {
        const picture = readFileSync(fileURLToPath(new URL("../e2e/fixtures/picture.png", import.meta.url)));
        const filename = `held ${Date.now()}.png`;
        const file = await make(token, fixture.id, "file", filename);
        const ticket = await call<{
            blob: { id: string; contentType: string; size: number };
            upload: { url: string; headers: Record<string, string> };
        }>(token, "POST", "/api/blobs", {
            containerId: file.id,
            sha256: createHash("sha256").update(picture).digest("hex"),
            size: picture.length,
            contentType: "image/png",
            role: "content",
            safety: "safe"
        });
        expect(ticket.status, "the upload ticket").toBeLessThan(300);
        // Straight to the server, as the browser's upload is (`lib/blobs.ts`): another device's.
        const sent = await fetch(`${serverUrl}${ticket.body!.upload.url}?containerId=${file.id}`, {
            method: "PUT",
            headers: { ...ticket.body!.upload.headers, authorization: `Bearer ${token}` },
            body: picture,
            signal: AbortSignal.timeout(10_000)
        });
        expect(sent.status, "the bytes").toBeLessThan(300);
        const blobId = ticket.body!.blob.id;
        const configured = await call(token, "PATCH", `/api/containers/${file.id}`, {
            title: filename,
            config: { blobId, filename, contentType: "image/png", size: picture.length }
        });
        expect(configured.status).toBeLessThan(300);

        await signIn(page);
        await expand(page, fixture.title);
        await row(page, filename).click();
        // Drawn: the `<img>` has decoded something, which means its bytes went through the origin.
        const image = page.getByTestId("file-image");
        await expect(image).toBeVisible({ timeout: 30_000 });
        await expect
            .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth), { timeout: 15_000 })
            .toBeGreaterThan(0);
        const plain = `/api/blobs/${blobId}/content?containerId=${file.id}`;
        await expect
            .poll(async () => (await harness.store.getAsync(plain)) !== undefined, { timeout: 15_000 })
            .toBe(true);

        // The proxy saw the window's own read of it, so a second one would have been counted too.
        expect(harness.forwarded().some((request) => request.url === plain)).toBe(true);
        const before = harness.forwarded().length;
        const [download] = await Promise.all([
            page.waitForEvent("download", { timeout: 15_000 }),
            page.getByTestId("file-download").click()
        ]);
        const saved = readFileSync(await download.path());
        expect(Buffer.compare(saved, picture), "the saved file is the picture").toBe(0);
        expect(download.suggestedFilename()).toMatch(/\.png$/);

        const asked = harness
            .forwarded()
            .slice(before)
            .filter((request) => request.url.includes(blobId));
        expect(asked, "nothing about this blob reached the server").toEqual([]);
    } finally {
        await removeFixture(fixture.id);
    }
});

/**
 * **A rename pushed while the app is connected is findable offline by its new name** (92d8e5fd7).
 *
 * The push wrote the container and left the search row to the next harvest, so offline search
 * listed the new title and matched only the old one.
 */
test("finds a pushed rename by its new title with no server", async ({ page }) => {
    const fixture = await fixtureRoot("pushed rename");
    const before = uniqueWord("zqold");
    const after = uniqueWord("zqnew");
    try {
        const child = await make(token, fixture.id, "document", `Plan ${before}`);
        await signIn(page);
        const copied = await harness.copyEverything([{ ...(await rowOf(token, fixture.id)), hasChildren: true }]);
        expect(copied.containers).toBe(2);
        await expand(page, fixture.title);
        await expect(row(page, `Plan ${before}`)).toBeVisible({ timeout: 15_000 });

        // Renamed by somebody else's client, while this one is connected and listening.
        const renamed = await call(token, "PATCH", `/api/containers/${child.id}`, { title: `Plan ${after}` });
        expect(renamed.status).toBeLessThan(300);
        // The window drew it, so the push arrived; the copy applied the same frame before relaying it.
        await expect(row(page, `Plan ${after}`)).toBeVisible({ timeout: 20_000 });

        await harness.goOffline();
        await expect
            .poll(async () => (await searchOffline(page, after)).hits.map((hit) => hit.containerId), {
                timeout: 15_000
            })
            .toContain(child.id);
        const old = await searchOffline(page, before);
        expect(old.hits.map((hit) => hit.containerId)).not.toContain(child.id);
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id);
    }
});

/**
 * **A rename a pass over HTTP brings in is findable offline by its new title** (f2316f8aa).
 *
 * With the socket refused nothing is pushed, so the only thing that brings the rename here is the
 * next pass reading the change feed — and its search row has to say what the guarded row says.
 */
test("finds a rename a pass brought in by its new title with no server", async ({ page }) => {
    const fixture = await fixtureRoot("harvested rename");
    const before = uniqueWord("zqold");
    const after = uniqueWord("zqnew");
    try {
        const child = await make(token, fixture.id, "document", `Plan ${before}`);
        await signIn(page);
        const roots = [{ ...(await rowOf(token, fixture.id)), hasChildren: true }];
        const copied = await harness.copyEverything(roots);
        expect(copied.containers).toBe(2);

        // The proxy drops the server's half and leaves the app's open, so it is the heartbeat (ten
        // seconds, twenty for the pong) that notices.
        harness.refuseSockets(true);
        await expect.poll(() => harness.gateway.online, { timeout: 45_000 }).toBe(false);
        const renamed = await call(token, "PATCH", `/api/containers/${child.id}`, { title: `Plan ${after}` });
        expect(renamed.status).toBeLessThan(300);
        // The feed's settle window (two seconds on the dev stack), as `offline.spec.ts` waits it out.
        await page.waitForTimeout(4_000);
        await harness.catchUp(roots);
        expect(await harness.holds(child.id)).toBe(true);

        // Straight from refused to gone, so no reconnect pushes the rename in behind the pass.
        await harness.goOffline();
        await expect
            .poll(async () => (await searchOffline(page, after)).hits.map((hit) => hit.containerId), {
                timeout: 15_000
            })
            .toContain(child.id);
        const old = await searchOffline(page, before);
        expect(old.hits.map((hit) => hit.containerId)).not.toContain(child.id);
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id);
    }
});

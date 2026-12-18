import { expect, test, type Browser, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { signOrWarn } from "../scripts/lib/plugin-signing.mjs";
import {
    adminEmail,
    adminPassword,
    bridgeScript,
    clientDist,
    serverUrl,
    startHarness,
    type Harness
} from "./harness.js";

/**
 * A plugin rebuilt while everything is running reaches every open window and the desktop app's offline
 * copy, with nobody pressing anything (ADR 0102).
 *
 * There is no refresh button and no refresh route, so this chain is the entire upgrade path, and it
 * has five links that belong to five different pieces of code: the platform's clock adopting the new
 * manifest, the socket announcing it, a **browser tab** re-importing the plugin, the **desktop
 * window** doing the same through `LocalOrigin`, and the desktop's **plugin copy** fetching the new
 * bundle and dropping the old one — which is what decides whether the new code opens with no server.
 * Unit suites cover each link against a double; only this runs them in a row against the running
 * stack, which is where "it updated in one window and not the other" would show.
 *
 * **What a rebuild is, here.** The `disposable` fixture's `dist` is rewritten exactly as
 * `scripts/vite-note-plugin.mjs` writes it: a new content-hashed entry, the old one gone (Vite empties
 * the directory), and a `plugin.json` naming the new file under a new version. Nothing in the source
 * tree is touched, and the original build is put back afterwards — which is itself a second rebuild
 * the stack adopts on its own.
 */

const clientUrl = process.env.CLIENT_URL ?? `http://127.0.0.1:${process.env.CLIENT_PORT ?? "4242"}`;
const pluginId = "dev.note.disposable";
const dist = join(clientDist, "..", "..", "plugins", "disposable", "dist");
/** The server's clock is ten seconds (`PLUGIN_AUTO_REFRESH_MS`); a window then has to import the bundle. */
const adoptionTimeoutMs = 45_000;

let harness: Harness;

test.beforeAll(async () => {
    harness = await startHarness();
});

test.afterAll(async () => {
    await harness?.stop();
});

interface Manifest {
    id: string;
    version: string;
    frontend: { entry: string; css: string[]; assets: string[]; files: string[] };
    [key: string]: unknown;
}

async function adminToken(): Promise<string> {
    const response = await fetch(`${serverUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: adminEmail, password: adminPassword })
    });
    expect(response.ok, "the seeded admin has to be able to sign in").toBeTruthy();
    return ((await response.json()) as { accessToken: string }).accessToken;
}

/** What the platform has installed for the fixture, or nothing. */
async function installed(token: string): Promise<{ version: string; enabled: boolean } | undefined> {
    const response = await fetch(`${serverUrl}/api/plugins`, { headers: { authorization: `Bearer ${token}` } });
    const plugins = (await response.json()) as { id: string; version: string; enabled: boolean }[];
    return plugins.find((plugin) => plugin.id === pluginId);
}

/** Bounded, like every wait here: a stack that never adopts is a failure that says so. */
async function until(check: () => Promise<boolean> | boolean, label: string, timeoutMs = adoptionTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
        if (Date.now() > deadline) {
            throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${label}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
}

/** The desktop window: the shell through the harness's `LocalOrigin`, with the bridge in place. */
async function openDesktopWindow(page: Page): Promise<void> {
    await page.exposeFunction("__gatewayOnline", () => harness.gateway.online);
    await page.addInitScript(bridgeScript);
    await page.goto(harness.running.url);
    await signInIfAsked(page);
}

/** An ordinary browser tab on the platform's own address, in a context of its own. */
async function openBrowserTab(browser: Browser): Promise<Page> {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(clientUrl);
    await signInIfAsked(page);
    return page;
}

async function signInIfAsked(page: Page): Promise<void> {
    const email = page.getByLabel("Email");
    const tree = page.getByTestId("container-tree");
    await expect(email.or(tree).first()).toBeVisible({ timeout: 30_000 });
    if (await email.isVisible().catch(() => false)) {
        await email.fill(adminEmail);
        await page.getByLabel("Password").fill(adminPassword);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    await expect(tree).toBeVisible({ timeout: 30_000 });
}

const assetPath = (file: string) => `/api/plugins/${pluginId}/assets${file}`;

test("a plugin rebuilt while everything runs reaches both windows and the offline copy", async ({ page, browser }) => {
    test.setTimeout(240_000);
    const token = await adminToken();

    const original = await readFile(join(dist, "plugin.json"), "utf8");
    // Since plugins are signed (ADR 0233, 2026-12-03), a manifest written without a new
    // signature is refused as "plugin.sig.json was made for another plugin.json", and the platform
    // never adopts the rebuild. Signed as the build signs it, and the original signed again afterwards.
    const wasSigned = await readFile(join(dist, "plugin.sig.json")).then(
        () => true,
        () => false
    );
    const before = JSON.parse(original) as Manifest;
    const beforeEntry = await readFile(join(dist, before.frontend.entry));

    // A known starting point: the fixture installed, enabled, and at the build that is on disk.
    const current = await installed(token);
    test.skip(!current, `${pluginId} is not installed here; npm run plugins:sync installs it in development`);
    test.skip(!current!.enabled, `${pluginId} is disabled here, and a disabled plugin is loaded by nobody`);
    await until(
        async () => (await installed(token))?.version === before.version,
        "the stack to be at the build on disk"
    );

    await openDesktopWindow(page);
    const tab = await openBrowserTab(browser);

    // The copy holds the build as it is now, so there is a superseded generation for the new one to replace.
    await until(
        () => harness.store.has(assetPath(before.frontend.entry)),
        "the desktop copy to hold the current entry",
        90_000
    );

    // The rebuild.
    const marker = `live-${Date.now().toString(36)}`;
    const entry = `/assets/index-Lv${Date.now().toString(36)}.js`;
    const after: Manifest = {
        ...before,
        version: createHash("sha256").update(marker).digest("hex").slice(0, 16),
        frontend: {
            ...before.frontend,
            entry,
            files: before.frontend.files.map((file) => (file === before.frontend.entry ? entry : file))
        }
    };
    const rebuilt = Buffer.concat([
        beforeEntry,
        Buffer.from(`\nglobalThis.__noteLiveUpdate = ${JSON.stringify(marker)};\n`)
    ]);

    try {
        await writeFile(join(dist, entry), rebuilt);
        await rm(join(dist, before.frontend.entry));
        await writeFile(join(dist, "plugin.json"), `${JSON.stringify(after, null, 2)}\n`);
        await signOrWarn(dist, pluginId);

        // 1. The platform adopts it, on its own clock.
        await until(
            async () => (await installed(token))?.version === after.version,
            "the platform to adopt the rebuild"
        );

        // 2 and 3. Both windows import the new build without being reloaded: the marker only exists in
        // the new entry, so seeing it means the plugin was swapped in the page that was already open.
        const loaded = (window: Page) =>
            window.waitForFunction(
                (expected) => (globalThis as { __noteLiveUpdate?: string }).__noteLiveUpdate === expected,
                marker,
                {
                    timeout: adoptionTimeoutMs
                }
            );
        await Promise.all([loaded(page), loaded(tab)]);

        // 4. The desktop copy follows: the new entry fetched, the superseded one dropped.
        await until(
            () => harness.store.has(assetPath(entry)) && !harness.store.has(assetPath(before.frontend.entry)),
            "the desktop copy to replace the old entry with the new one"
        );
        await until(() => harness.pluginCopy.progress().state === "complete", "the plugin copy to finish");

        // 5. With no server, the new code is what the desktop window gets.
        await harness.goOffline();
        const offline = await page.evaluate(async (path) => {
            const response = await fetch(path);
            return {
                status: response.status,
                offline: response.headers.get("x-note-offline"),
                body: await response.text()
            };
        }, assetPath(entry));
        expect(offline.status).toBe(200);
        expect(offline.offline).toBe("1");
        expect(offline.body).toContain(marker);
    } finally {
        await harness.goOnline().catch(() => undefined);
        // Put the real build back, exactly as a rebuild would — and let the stack adopt it, so the next
        // spec to load this plugin is not racing the clock for a file this one deleted.
        await writeFile(join(dist, before.frontend.entry), beforeEntry);
        await writeFile(join(dist, "plugin.json"), original);
        if (wasSigned) {
            // Signed again, not given its old signature back: that one is older than the rebuild's,
            // and the platform refuses a build signed before the one it holds (`checkSuccession`).
            // Restored as it was, the stack stayed on the rebuild — whose entry this block deletes —
            // and every later run timed out waiting for "the stack to be at the build on disk".
            await signOrWarn(dist, pluginId);
        } else {
            await rm(join(dist, "plugin.sig.json"), { force: true });
        }
        await rm(join(dist, entry), { force: true });
        // Not an assertion: the spec has already said what it is about, and a slow adoption here is
        // covered by the next suite's own wait for the stack to be in step (`e2e/global-setup.ts`).
        await until(
            async () => (await installed(token))?.version === before.version,
            "the stack to adopt the original build again"
        ).catch(() => undefined);
        await tab.context().close();
    }
});

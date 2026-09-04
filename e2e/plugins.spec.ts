import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    expandRow,
    pluginOrigin,
    resetLayout,
    revealRow,
    testsRoot,
    testsRootId
} from "./fixtures.js";

/**
 * Milestone 2's acceptance criteria, in a real browser against a real plugin origin:
 *
 * - a plugin hosted at a *different* URL renders a container,
 * - its CSS cannot touch the shell and the shell's cannot touch it,
 * - `fetch("https://example.com")` from inside a plugin is blocked by the CSP,
 * - and a second load of a plugin asset comes from the service-worker cache.
 *
 * The plugins are served by `scripts/serve-plugins.mjs` on :4310 (Playwright starts it), and are
 * installed here through the admin API rather than seeded — installing by URL is itself the feature.
 */

/**
 * Installs a first-party plugin by URL and leaves it in a known state.
 *
 * `POST /api/plugins` upserts, so this is the upgrade path too: a rebuilt bundle's new content hashes
 * and manifest land here, which is what keeps the suite re-runnable against a database that already
 * has these plugins in it. The one thing the upsert deliberately does *not* touch is the stored
 * settings — uninstalling is how you throw a plugin's configuration away — so the fixture resets them
 * explicitly. The settings test writes one, and a test that only passes on a virgin database is a
 * test that passes once.
 */
async function install(api: APIRequestContext, token: string, name: string): Promise<void> {
    const headers = { authorization: `Bearer ${token}` };
    const response = await api.post("/api/plugins", { headers, data: { url: `${pluginOrigin}/${name}` } });
    expect(response.ok(), `installing ${name} returned ${response.status()}: ${await response.text()}`).toBeTruthy();

    const { id } = (await response.json()) as { id: string };
    const reset = await api.patch(`/api/plugins/${id}`, { headers, data: { enabled: true, settings: {} } });
    expect(reset.ok(), `resetting ${name} returned ${reset.status()}: ${await reset.text()}`).toBeTruthy();
}

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    // The shell, not a URL: a restored view group rewrites the address to `/c/<id>` for whatever tab
    // it puts in front of you, so waiting for the rail is what "we are in the shell" means now.
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

function row(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

/**
 * What these tests open to get a plugin on screen is a **probe** container, not a directory: a
 * directory is `structural`, so clicking its row expands it and there is no view to render. The probe
 * plugin exists for exactly this — a container type from a second origin whose view can be looked at,
 * measured and provoked.
 *
 * Made per test rather than in `beforeAll`: a name this file did not create is a name that does not
 * exist on a fresh database.
 */

/** Opens the suite's fixture directory, one chevron above everything this file makes. */
async function openFixtures(page: Page, expected: string): Promise<void> {
    await expandRow(page, testsRoot);
    await expect(row(page, expected)).toBeVisible();
}

test.describe("the plugin system", () => {
    test.beforeAll(async () => {
        const admin = await adminApi();
        await install(admin.api, admin.token, "directory");
        await install(admin.api, admin.token, "probe");
        await install(admin.api, admin.token, "disposable");
        // The fixture directory every test here right-clicks to make a probe in. Made rather than
        // assumed: `globalSetup` deletes it at the start of a run, the spec files run in parallel in
        // accounts of their own, and a file that waits for another file to create its fixtures is a
        // file that passes or fails depending on which of them the scheduler started first.
        await testsRootId(admin);

        await admin.api.dispose();
    });

    test.beforeEach(async () => {
        const admin = await adminApi();
        await resetLayout(admin);
        await admin.api.dispose();
    });

    test("renders a container with a plugin loaded from another origin", async ({ page }) => {
        await signIn(page);
        await createProbe(page, `Probe ${Date.now()}`);

        // The plugin's view, inside its shadow root. Playwright pierces open shadow roots, which is
        // exactly why the roots are open — and the mount point names the plugin whose bundle was
        // fetched from :4310 through the platform's proxy.
        await expect(page.locator("[data-plugin='dev.note.probe']")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("probe-heading")).toBeVisible();
    });

    test("keeps plugin styles inside the shadow root", async ({ page }) => {
        await signIn(page);

        // The probe plugin's stylesheet is deliberately hostile: `* { color: red !important }` and
        // friends. Inside its own root that must win; outside it must be invisible.
        const probeTitle = `Probe ${Date.now()}`;
        await createProbe(page, probeTitle);

        await expect(page.getByTestId("probe-heading")).toHaveCSS("color", "rgb(255, 0, 0)");
        // Something of the shell's own that the probe's `* { color: red !important }` would reach if
        // it escaped: the sidebar row for this very container, one DOM away from the shadow root.
        await expect(row(page, probeTitle)).not.toHaveCSS("color", "rgb(255, 0, 0)");
    });

    test("blocks a plugin from reaching an external origin", async ({ page }) => {
        await signIn(page);
        const probeTitle = `Probe ${Date.now()}`;
        await createProbe(page, probeTitle);

        await page.getByRole("button", { name: "Try external fetch" }).click();
        await expect(page.getByTestId("external-fetch-result")).toHaveText("blocked", { timeout: 15_000 });

        await page.getByRole("button", { name: "Try external WebSocket" }).click();
        await expect(page.getByTestId("external-ws-result")).toHaveText("blocked", { timeout: 15_000 });
    });

    test("serves plugin assets from the service worker on a second load", async ({ page }) => {
        await signIn(page);
        const probeTitle = `Probe ${Date.now()}`;
        await createProbe(page, probeTitle);

        /**
         * The measurement below reads `performance.getEntriesByType("resource")`, and the browser's
         * buffer for those holds 250 entries by default. Vite serves every module as its own request
         * in development, so the shell alone now fills it — silently, and *before* the plugin's
         * bundle is ever asked for, which leaves the assertion looking at a window that closed. The
         * buffer is raised for the load being measured rather than the assertion loosened: what this
         * test is about is which requests happened and what they cost.
         */
        await page.addInitScript(() => performance.setResourceTimingBufferSize(5000));
        await page.reload();
        // Opened again by hand rather than left to the restored layout: what makes this a *second*
        // fetch of the plugin's bundle is that the page was thrown away in between, and waiting for
        // the view to come back is how we know the bundle was needed again.
        await openFixtures(page, probeTitle);
        await row(page, probeTitle).click();
        await expect(page.getByTestId("probe-heading")).toBeVisible({ timeout: 15_000 });

        /**
         * What the second load actually asked the network for.
         *
         * `transferSize`, not `workerStart`: Chrome leaves `workerStart` at 0 for module-script
         * requests, and the plugin entry is precisely that — a module fetched by `import()`. Its
         * stylesheet, fetched with `fetch()`, does report it. Asserting on the field that is only
         * populated for half the requests would fail for a reason that has nothing to do with the
         * worker.
         */
        const requested = await page.evaluate(() =>
            performance
                .getEntriesByType("resource")
                .filter((entry) => entry.name.includes("/api/plugins/") && entry.name.includes("/assets/"))
                .map((entry) => ({ name: entry.name, transferSize: (entry as PerformanceResourceTiming).transferSize }))
        );
        expect(requested.length, "the second load must have requested the plugin's assets").toBeGreaterThan(0);

        /**
         * And what the worker is holding — read **after** the requests it has to account for, which
         * is the order these two have to be taken in. `sw.js` writes an asset into the cache before
         * it hands the response over, so anything that has finished loading is already there; the
         * reverse order compares a snapshot of the cache against requests that came in after it was
         * taken, and fails whenever a plugin the test never mentions happens to load a moment late.
         * That is one run in three, and it named a different plugin each time.
         */
        const cached = await page.evaluate(async () => {
            const names = await caches.keys();
            const pluginCaches = names.filter((name) => name.includes("plugin"));
            const entries: string[] = [];
            for (const name of pluginCaches) {
                const cache = await caches.open(name);
                for (const request of await cache.keys()) {
                    entries.push(request.url);
                }
            }
            return entries;
        });

        expect(cached.some((url) => url.includes("/api/plugins/") && url.includes("/assets/"))).toBeTruthy();
        // The cache is not merely populated: the second load was *served* from it. Every plugin asset
        // the reloaded page requested is in there under exactly the URL it asked for, and none of
        // them cost a byte off the wire.
        expect(requested.filter((entry) => !cached.includes(entry.name) || entry.transferSize !== 0)).toEqual([]);
    });

    test("lists, configures and disables plugins from the settings dialog", async ({ page }) => {
        await signIn(page);
        const probeTitle = `Probe ${Date.now()}`;
        await createProbe(page, probeTitle);

        await openSettings(page, "Plugins");
        const dialog = page.getByRole("dialog");

        // Both first-party plugins, from `GET /api/plugins` rather than from the runtime listing:
        // this is the administrative view, and a disabled plugin has to appear in it.
        // Every first-party plugin, not only the two this file installs: the document plugin's own
        // suite installs a third, and the suites share one database on purpose.
        const rows = dialog.locator("[data-slot=plugin-row]");
        await expect(rows.filter({ hasText: "Directory" })).toHaveCount(1);
        const probePlugin = rows.filter({ hasText: "Isolation probe" });
        await expect(probePlugin).toHaveCount(1);
        await expect(probePlugin).toContainText("dev.note.probe");

        // The form generated from the probe manifest's `settings.schema`, including the field the
        // generator refuses rather than drops.
        await expect(probePlugin.getByLabel("Heading label")).toHaveValue("Isolation probe");
        await expect(probePlugin.getByRole("switch", { name: "Verbose logging" })).toBeVisible();
        await expect(probePlugin).toContainText("unsupported field type");

        // Saving goes through `PATCH /api/plugins/:id`, and the value comes back on the next open.
        await probePlugin.getByLabel("Heading label").fill("Probe under test");
        await probePlugin.getByRole("button", { name: "Save settings" }).click();
        await expect(page.getByText("Isolation probe settings saved")).toBeVisible();
        await closeSettings(page);

        await openSettings(page, "Plugins");
        const probeAgain = dialog.locator("[data-slot=plugin-row]").filter({ hasText: "Isolation probe" });
        await expect(probeAgain.getByLabel("Heading label")).toHaveValue("Probe under test");

        await closeSettings(page);

        /*
         * **The switch is thrown on the disposable fixture, never on the probe.**
         *
         * Disabling a plugin takes its container types out of the registry for the whole *instance*,
         * and the suite's isolation is per account: for the second this test spends with a plugin
         * off, every other worker has it off too. Eight tests in `containers.spec.ts` and
         * `shell.spec.ts` draw probe containers, and they were failing here — a pane unmounting
         * mid-test, taking a half-typed search with it — with nothing in the failure to connect it to
         * this file. `dev.note.disposable` exists so that this gesture is safe: one type, one line of
         * text, and nothing anywhere depends on it.
         */
        const spare = `Disposable ${Date.now()}`;
        await createDisposable(page, spare);

        await openSettings(page, "Plugins");
        const disposable = dialog.locator("[data-slot=plugin-row]").filter({ hasText: "Disposable fixture" });
        await disposable.getByRole("switch", { name: "Enable Disposable fixture" }).click();
        await closeSettings(page);

        // The container is still there; nothing renders it any more, and the shell says exactly that.
        await expect(page.getByText("No installed plugin provides the container type")).toBeVisible({
            timeout: 15_000
        });

        await openSettings(page, "Plugins");
        await dialog
            .locator("[data-slot=plugin-row]")
            .filter({ hasText: "Disposable fixture" })
            .getByRole("switch", { name: "Enable Disposable fixture" })
            .click();
        await closeSettings(page);

        await expect(page.getByTestId("disposable-body")).toBeVisible({ timeout: 15_000 });
    });
});

async function openSettings(page: Page, section: string): Promise<void> {
    await page.getByTestId("rail-settings").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: section, exact: true }).click();
}

async function closeSettings(page: Page): Promise<void> {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
}

/** Creates a probe container inside the fixture directory, through its context menu, and opens it. */
/** Creates a disposable-fixture container inside the fixture directory, and opens it. */
async function createDisposable(page: Page, title: string): Promise<void> {
    // Revealed first: these run once per fixture, and a row scrolled out of the tree's virtual
    // window is not in the DOM. See `shell.spec.ts`.
    await revealRow(page, testsRoot);
    await row(page, testsRoot).click({ button: "right" });
    await page.getByRole("menuitem", { name: "New\u2026" }).click();
    await page.getByRole("menuitem", { name: "Disposable", exact: true }).click();
    const editor = page.getByLabel("Container name");
    await expect(editor).toBeFocused();
    await editor.fill(title);
    await editor.press("Enter");
    // And again for the new row: the reveal above scrolled the tree to the top, and this one is at
    // the far end of a level that grows by a fixture per test.
    await revealRow(page, title);
    await row(page, title).click();
    await expect(page.getByTestId("disposable-body")).toBeVisible({ timeout: 15_000 });
}

async function createProbe(page: Page, title: string): Promise<void> {
    // Revealed first: these run once per fixture, and a row scrolled out of the tree's virtual
    // window is not in the DOM. See `shell.spec.ts`.
    await revealRow(page, testsRoot);
    await row(page, testsRoot).click({ button: "right" });
    await page.getByRole("menuitem", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Probe", exact: true }).click();
    const editor = page.getByLabel("Container name");
    await expect(editor).toBeFocused();
    await editor.fill(title);
    await editor.press("Enter");
    // And again for the new row: the reveal above scrolled the tree to the top, and this one is at
    // the far end of a level that grows by a fixture per test.
    await revealRow(page, title);
    await row(page, title).click();
    await expect(page.getByTestId("probe-heading")).toBeVisible({ timeout: 15_000 });
}

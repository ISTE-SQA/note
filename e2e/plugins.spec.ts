import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from "@playwright/test";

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

const adminEmail = process.env.SEED_ADMIN_EMAIL ?? "admin@note.local";
const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? "devadmin-password";
const serverUrl = process.env.SERVER_URL ?? "http://127.0.0.1:8080";
const pluginOrigin = process.env.PLUGIN_ORIGIN ?? "http://127.0.0.1:4310";

async function adminApi(): Promise<{ api: APIRequestContext; token: string }> {
    const api = await playwrightRequest.newContext({ baseURL: serverUrl });
    const response = await api.post("/api/auth/login", { data: { email: adminEmail, password: adminPassword } });
    expect(response.ok(), "the seeded admin must be able to log in").toBeTruthy();
    const { accessToken } = (await response.json()) as { accessToken: string };
    return { api, token: accessToken };
}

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
    await page.getByRole("button", { name: "Sign in" }).click();
    // The shell, not a URL: a restored view group rewrites the address to `/c/<id>` for whatever tab
    // it puts in front of you, so waiting for the rail is what "we are in the shell" means now.
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

function row(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

test.describe("the plugin system", () => {
    test.beforeAll(async () => {
        const { api, token } = await adminApi();
        await install(api, token, "directory");
        await install(api, token, "probe");
        await api.dispose();
    });

    test("renders a container with a plugin loaded from another origin", async ({ page }) => {
        await signIn(page);
        await row(page, "Home").click();

        // The directory plugin's view, inside its shadow root. Playwright pierces open shadow roots,
        // which is exactly why the roots are open.
        await expect(page.getByTestId("directory-view")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("directory-view")).toContainText("Projects");
    });

    test("keeps plugin styles inside the shadow root", async ({ page }) => {
        await signIn(page);
        await row(page, "Home").click();
        await expect(page.getByTestId("directory-view")).toBeVisible({ timeout: 15_000 });

        // The probe plugin's stylesheet is deliberately hostile: `* { color: red !important }` and
        // friends. Inside its own root that must win; outside it must be invisible.
        const probeTitle = `Probe ${Date.now()}`;
        await createProbe(page, probeTitle);

        await expect(page.getByTestId("probe-heading")).toHaveCSS("color", "rgb(255, 0, 0)");
        const shellHeader = page.locator("header span", { hasText: "Note" }).first();
        await expect(shellHeader).not.toHaveCSS("color", "rgb(255, 0, 0)");
    });

    test("blocks a plugin from reaching an external origin", async ({ page }) => {
        await signIn(page);
        await row(page, "Home").click();
        const probeTitle = `Probe ${Date.now()}`;
        await createProbe(page, probeTitle);

        await page.getByRole("button", { name: "Try external fetch" }).click();
        await expect(page.getByTestId("external-fetch-result")).toHaveText("blocked", { timeout: 15_000 });

        await page.getByRole("button", { name: "Try external WebSocket" }).click();
        await expect(page.getByTestId("external-ws-result")).toHaveText("blocked", { timeout: 15_000 });
    });

    test("serves plugin assets from the service worker on a second load", async ({ page }) => {
        await signIn(page);
        await row(page, "Home").click();
        await expect(page.getByTestId("directory-view")).toBeVisible({ timeout: 15_000 });

        await page.reload();
        // The selection is in-memory today — container deep links are Milestone 5's — so the second
        // load starts on the empty shell and the container has to be opened again. That is what makes
        // this a *second* fetch of the plugin's bundle, which is the thing being tested.
        await row(page, "Home").click();
        await expect(page.getByTestId("directory-view")).toBeVisible({ timeout: 15_000 });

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

        /**
         * The assertion above only says the cache is populated. This one says the second load was
         * actually *served* from it: every plugin asset the reloaded page requested is in the
         * worker's cache under exactly the URL it asked for, and none of them cost a byte off the
         * wire.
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
        expect(requested.filter((entry) => !cached.includes(entry.name) || entry.transferSize !== 0)).toEqual([]);
    });

    test("lists, configures and disables plugins from the settings dialog", async ({ page }) => {
        await signIn(page);
        await row(page, "Home").click();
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

        await probeAgain.getByRole("switch", { name: "Enable Isolation probe" }).click();
        await closeSettings(page);

        // The container is still there; nothing renders it any more, and the shell says exactly that.
        await expect(page.getByText("No installed plugin provides the container type")).toBeVisible({
            timeout: 15_000
        });

        await openSettings(page, "Plugins");
        await dialog
            .locator("[data-slot=plugin-row]")
            .filter({ hasText: "Isolation probe" })
            .getByRole("switch", { name: "Enable Isolation probe" })
            .click();
        await closeSettings(page);

        await expect(page.getByTestId("probe-heading")).toBeVisible({ timeout: 15_000 });
    });
});

async function openSettings(page: Page, section: string): Promise<void> {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: section, exact: true }).click();
}

async function closeSettings(page: Page): Promise<void> {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
}

/** Creates a probe container under Home through the sidebar and opens it. */
async function createProbe(page: Page, title: string): Promise<void> {
    await row(page, "Home").click({ button: "right" });
    await page.getByRole("menuitem", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Probe", exact: true }).click();
    const editor = page.getByLabel("Container name");
    await expect(editor).toBeFocused();
    await editor.fill(title);
    await editor.press("Enter");
    await row(page, title).click();
    await expect(page.getByTestId("probe-heading")).toBeVisible({ timeout: 15_000 });
}

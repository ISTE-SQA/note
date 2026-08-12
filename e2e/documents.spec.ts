import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from "@playwright/test";

/**
 * Milestone 3's acceptance criteria, in a real browser:
 *
 * - the line under the cursor shows raw markdown and every other line renders (§7.1, ADR 0001),
 * - two people edit one document at once and see each other's cursors,
 * - an embed survives copy-paste into a second document,
 * - and the platform can produce the document's text projection without a browser (§5).
 *
 * The document plugin is installed the same way every plugin is — by URL, through the admin API.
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

/**
 * Opens Home. A second browser context starts with the tree collapsed, and the sidebar only fetches a
 * level when it is opened — so a document created in the first context is not merely unseen there, it
 * has never been asked for.
 */
async function expandHome(page: Page): Promise<void> {
    await expect(row(page, "Home")).toBeVisible();
    await row(page, "Home").getByRole("button").first().click();
}

/** Creates a document under Home through the sidebar and opens it. */
async function createDocument(page: Page, title: string): Promise<void> {
    await row(page, "Home").click({ button: "right" });
    await page.getByRole("menuitem", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Document", exact: true }).click();
    const editor = page.getByLabel("Container name");
    await expect(editor).toBeFocused();
    await editor.fill(title);
    await editor.press("Enter");
    await row(page, title).click();
    await expect(shown(page).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });
}

/**
 * The container instance that is actually on screen.
 *
 * A pane keeps recently-shown tabs *mounted* (Milestone 5) and hides them with `visibility`, so an
 * unscoped `getByTestId` finds every document this test has opened, not the one in front of it.
 */
function shown(page: Page) {
    return page.locator("[data-testid=layout-instance][data-visible]");
}

/** `.first()` because an embedded container renders the same markers one shadow root further down. */
function content(page: Page) {
    return shown(page).locator("[data-slot=note-editor] .cm-content").first();
}

/**
 * Puts the caret in the editor by clicking its first line.
 *
 * Not the middle of `.cm-content`: once a document contains an embed, its middle is inside the
 * embedded container's shadow root, the click goes to that plugin, and the editor never takes focus —
 * so the next Ctrl-A selects the whole page instead of the document.
 */
async function focusEditor(page: Page): Promise<void> {
    await content(page).locator(".cm-line").first().click();
}

async function type(page: Page, text: string): Promise<void> {
    await focusEditor(page);
    await page.keyboard.type(text);
}

test.describe("the document editor", () => {
    test.beforeAll(async () => {
        const { api, token } = await adminApi();
        // The directory plugin too: one of these tests embeds a directory in a document, which is the
        // case that proves an embed crosses plugins rather than being a document-in-a-document trick.
        for (const name of ["document", "directory"]) {
            const response = await api.post("/api/plugins", {
                headers: { authorization: `Bearer ${token}` },
                data: { url: `${pluginOrigin}/${name}` }
            });
            expect(response.ok(), `installing the ${name} plugin returned ${response.status()}`).toBeTruthy();
        }
        await api.dispose();
    });

    test("shows raw markdown on the cursor's line and renders the others", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Doc ${Date.now()}`);

        await type(page, "# Heading\nSome **bold** text\n");

        // The cursor is now on the third, empty line. The two lines above it are rendered: the `#`
        // and the `**` are replaced, not deleted — the source still has them, which is the whole of
        // ADR 0001.
        const heading = content(page).locator(".cm-note-h1");
        await expect(heading).toBeVisible();
        await expect(heading).not.toContainText("#");
        await expect(content(page).locator(".cm-note-strong")).toHaveText("bold");
        await expect(content(page)).not.toContainText("**bold**");

        // Move the cursor onto the heading and its markup comes back. Two ArrowUps rather than a
        // click: a click lands wherever the rendered line happens to be, and the rendered heading is
        // a different height from the source one it is about to become.
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("ArrowUp");
        await expect(content(page)).toContainText("# Heading");
        // ...and the line the cursor left goes back to being rendered.
        await expect(content(page)).not.toContainText("**bold**");
    });

    test("shows two people editing one document, with cursors", async ({ browser }) => {
        test.setTimeout(60_000);
        const first = await browser.newContext();
        const second = await browser.newContext();
        const pageOne = await first.newPage();
        const pageTwo = await second.newPage();

        try {
            const title = `Shared ${Date.now()}`;
            await signIn(pageOne);
            await createDocument(pageOne, title);
            await type(pageOne, "One writes here.\n");

            await signIn(pageTwo);
            await expandHome(pageTwo);
            await row(pageTwo, title).click();
            await expect(pageTwo.getByTestId("document-view")).toBeVisible({ timeout: 15_000 });
            // The CRDT, not a reload: the second tab never asked for the text over REST.
            await expect(content(pageTwo)).toContainText("One writes here.", { timeout: 15_000 });

            await type(pageTwo, "Two writes here.\n");
            await expect(content(pageOne)).toContainText("Two writes here.", { timeout: 15_000 });

            // Presence is ephemeral and travels on its own channel; the cursor layer is what proves
            // the `presence` channel finally has a consumer.
            await expect(pageOne.locator("[data-slot=note-editor] .loro-cursor").first()).toBeVisible({
                timeout: 15_000
            });
        } finally {
            await first.close();
            await second.close();
        }
    });

    test("carries an embed through a copy-paste into another document", async ({ page, context }) => {
        await context.grantPermissions(["clipboard-read", "clipboard-write"]);
        await signIn(page);

        const stamp = Date.now();
        const source = `Source ${stamp}`;
        const destination = `Destination ${stamp}`;
        await createDocument(page, source);
        await createDocument(page, destination);

        await row(page, source).click();
        await expect(shown(page).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });
        await type(page, "Before the embed\n");

        // The slash command, the shell's container picker and a cross-plugin embed in one gesture:
        // what gets embedded is a *directory*, rendered by a different plugin inside this one.
        await page.keyboard.type("/embed");
        await page.getByText("Embed a container").click();
        const picker = page.getByRole("dialog");
        await expect(picker).toBeVisible();
        await picker.getByLabel("Filter containers").fill("Home");
        await picker.locator("[data-slot=picker-option]").first().click();

        // The cursor is left inside the embed's own line, where live preview shows source, not a
        // widget. Moving off it is what makes the embed render — which is the behaviour under test.
        await page.keyboard.press("Enter");

        const embedded = content(page).locator("[data-note-embed]").first();
        await expect(embedded).toBeVisible({ timeout: 15_000 });
        const target = await embedded.getAttribute("data-note-embed");
        await expect(shown(page).getByTestId("directory-view").first()).toBeVisible({ timeout: 15_000 });

        await focusEditor(page);
        await page.keyboard.press("Control+a");
        await page.keyboard.press("Control+c");

        await row(page, destination).click();
        await expect(shown(page).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });
        await focusEditor(page);
        await page.keyboard.press("Control+v");

        // The same target container, in a different document: the reference round-tripped, not a
        // copy of what it pointed at.
        await expect(content(page).locator(`[data-note-embed="${target}"]`).first()).toBeVisible({
            timeout: 15_000
        });
        await expect(content(page)).toContainText("Before the embed");
    });

    test("projects a document to text without a browser", async ({ page }) => {
        await signIn(page);
        const title = `Projected ${Date.now()}`;
        await createDocument(page, title);
        await type(page, "# Report\n\nA *projected* sentence.\n");

        const { api, token } = await adminApi();
        try {
            const containerId = await row(page, title).getAttribute("data-container-id");
            expect(containerId, "the sidebar row must expose its container id").toBeTruthy();

            // The server is a full Loro peer (D2), so this answer comes from its own copy of the
            // document — no client rendered it and no client was asked.
            await expect
                .poll(
                    async () => {
                        const response = await api.get(`/api/containers/${containerId}/text`, {
                            headers: { authorization: `Bearer ${token}` }
                        });
                        return response.ok() ? ((await response.json()) as { text: string }).text : "";
                    },
                    { timeout: 20_000 }
                )
                .toContain("A projected sentence.");
        } finally {
            await api.dispose();
        }
    });
});

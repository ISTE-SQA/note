import { expect, request as playwrightRequest, test, type Page } from "@playwright/test";

/**
 * Milestone 1's acceptance criteria in the browser: the tree loads, expanding is lazy, creating and
 * renaming work through the sidebar, and a change made in one tab reaches another tab live.
 */

const adminEmail = process.env.SEED_ADMIN_EMAIL ?? "admin@note.local";
const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? "devadmin-password";

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    // The shell, not a URL: a restored view group rewrites the address to `/c/<id>` for whatever tab
    // it puts in front of you, so waiting for the rail is what "we are in the shell" means now.
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

/**
 * A container's own row header. The `treeitem` element wraps its whole subtree, so clicking it would
 * land on some descendant; `[data-slot=container-row]` is the one-line-high header that owns the
 * chevron, the icon and the title.
 */
function row(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

/** True when a row for this title exists at all. */
function rowCount(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true });
}

/** Expands a row through its chevron and waits until the level below has actually rendered. */
async function expand(page: Page, title: string, expectedChild: string): Promise<void> {
    await expect(row(page, title)).toBeVisible();
    await row(page, title).getByRole("button").first().click();
    await expect(row(page, expectedChild)).toBeVisible();
}

/** Creates a directory under `parent` through the context menu and returns its generated name. */
async function createDirectory(page: Page, parent: string, name: string): Promise<void> {
    await row(page, parent).click({ button: "right" });
    await page.getByRole("menuitem", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
    // The new row opens straight into its inline rename editor.
    const editor = page.getByLabel("Container name");
    await expect(editor).toBeFocused();
    await editor.fill(name);
    await editor.press("Enter");
    await expect(row(page, name)).toBeVisible();
}

/**
 * Deletes this account's view groups, so the shell starts with nothing open.
 *
 * Since Milestone 5 the shell restores the layout it was left in, and a restored *directory* mounts
 * the directory plugin, which lists the same children the sidebar would. That is a legitimate fetch
 * and it would make the laziness assertion below depend on whichever spec ran before this one.
 */
async function clearLayout(): Promise<void> {
    const api = await playwrightRequest.newContext({ baseURL: "http://127.0.0.1:8080" });
    const login = await api.post("/api/auth/login", { data: { email: adminEmail, password: adminPassword } });
    expect(login.ok(), "the seeded admin must be able to log in").toBeTruthy();
    const headers = { authorization: `Bearer ${((await login.json()) as { accessToken: string }).accessToken}` };
    const listed = await api.get("/api/view-groups", { headers });
    for (const group of (await listed.json()) as { id: string }[]) {
        await api.delete(`/api/view-groups/${group.id}`, { headers });
    }
    await api.dispose();
}

test.describe("the container tree", () => {
    test("shows the private root and expands it lazily", async ({ page }) => {
        await clearLayout();

        // The tree fetches a level only when that level is opened. Measured before any container is
        // opened: from Milestone 2 on, selecting a row mounts its plugin, and the directory plugin
        // lists the same children for its own view — a legitimate fetch that says nothing about
        // whether the *sidebar* is lazy.
        const childRequests: string[] = [];
        page.on("request", (request) => {
            if (request.url().includes("/children")) {
                childRequests.push(request.url());
            }
        });

        await signIn(page);

        const home = row(page, "Home");
        await expect(home).toBeVisible();
        await page.waitForTimeout(300);
        expect(childRequests, "the roots are listed without fetching anyone's children").toHaveLength(0);

        await home.getByRole("button").first().click();
        await expect.poll(() => childRequests.length).toBeGreaterThan(0);
        await expect(row(page, "Projects")).toBeVisible();
    });

    test("creates, renames and deletes a directory from the context menu", async ({ page }) => {
        await signIn(page);
        const name = `E2E ${Date.now()}`;
        const renamed = `${name} renamed`;

        await createDirectory(page, "Home", name);

        await row(page, name).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Rename" }).click();
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused();
        await editor.fill(renamed);
        await editor.press("Enter");
        await expect(row(page, renamed)).toBeVisible();

        await row(page, renamed).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Delete" }).click();
        await expect(rowCount(page, renamed)).toHaveCount(0);
    });

    test("shows a change made in one tab in another tab, live", async ({ browser }) => {
        // Two independent browser contexts: two real sessions, two sockets, no shared state.
        const first = await browser.newContext();
        const second = await browser.newContext();
        const pageOne = await first.newPage();
        const pageTwo = await second.newPage();

        try {
            await signIn(pageOne);
            await signIn(pageTwo);

            // Both tabs must actually have the level open: the sidebar only reconciles changes for
            // parents whose children it has loaded, which is the point of lazy loading.
            for (const page of [pageOne, pageTwo]) {
                await expand(page, "Home", "Projects");
            }

            const name = `Live ${Date.now()}`;
            await createDirectory(pageOne, "Home", name);

            // No reload, no polling: the `containerChanged` frame has to carry it across.
            await expect(row(pageTwo, name)).toBeVisible({ timeout: 10_000 });

            await row(pageOne, name).click({ button: "right" });
            await pageOne.getByRole("menuitem", { name: "Delete" }).click();
            await expect(rowCount(pageTwo, name)).toHaveCount(0, { timeout: 10_000 });
        } finally {
            await first.close();
            await second.close();
        }
    });
});

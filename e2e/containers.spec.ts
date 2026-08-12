import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    resetLayout,
    testsRoot,
    testsRootId
} from "./fixtures.js";

/**
 * Milestone 1's acceptance criteria in the browser: the tree loads, expanding is lazy, creating and
 * renaming work through the sidebar, and a change made in one tab reaches another tab live.
 */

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

/** Opens a row through its chevron and waits for the level below to render. */
async function expand(page: Page, title: string, expectedChild: string): Promise<void> {
    await row(page, title).getByRole("button").first().click();
    await expect(row(page, expectedChild)).toBeVisible();
}

/** Types a name into the inline editor a freshly created row opens with. */
async function nameIt(page: Page, name: string): Promise<void> {
    const editor = page.getByLabel("Container name");
    await expect(editor).toBeFocused();
    await editor.fill(name);
    await editor.press("Enter");
    await expect(row(page, name)).toBeVisible();
}

/**
 * Creates a directory at the *top level*, through the tree header's "New container" menu.
 *
 * The private root is not a row any more — the sidebar is its view — so the menu that used to hang
 * off a "Home" row is now the header's, and it lists the creatable types directly rather than behind
 * a "New…" step. Only the test below uses it, and that test deletes what it makes: everything else
 * the suite creates belongs inside `Tests`.
 */
async function createTopLevelDirectory(page: Page, name: string): Promise<void> {
    await page.getByTestId("tree-new").click();
    await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
    await nameIt(page, name);
}

/** Creates a directory inside another container, through that row's context menu. */
async function createDirectoryIn(page: Page, parent: string, name: string): Promise<void> {
    await row(page, parent).click({ button: "right" });
    await page.getByRole("menuitem", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
    await nameIt(page, name);
}

test.describe("the container tree", () => {
    test("shows the top level and expands the levels below it lazily", async ({ page }) => {
        const admin = await adminApi();
        // Since Milestone 5 the shell restores the layout it was left in, and a restored *directory*
        // mounts the directory plugin, which lists the same children the sidebar would. That is a
        // legitimate fetch, and it would make the assertion below depend on the previous test.
        await resetLayout(admin);

        const stamp = Date.now();
        const branch = `Branch ${stamp}`;
        const leaf = `Leaf ${stamp}`;
        const testsId = await testsRootId(admin);
        const branchId = await createContainer(admin, testsId, "directory", branch);
        await createContainer(admin, branchId, "directory", leaf);
        await admin.api.dispose();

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

        // The top level is the inside of the private root, which is not drawn and so can never be
        // opened — that one listing is the price of having a sidebar at all. Asserted by *whose*
        // children were asked for rather than by counting: a top level long enough to paginate is
        // still one level.
        await expect(row(page, testsRoot)).toBeVisible();
        await page.waitForTimeout(300);
        expect(
            childRequests.filter((url) => url.includes(testsId) || url.includes(branchId)),
            "nothing below the top level is fetched before it is opened"
        ).toEqual([]);
        expect(childRequests.length, "the top level itself is listed").toBeGreaterThan(0);

        // One level per chevron, each fetched as it is opened and not before.
        await expand(page, testsRoot, branch);
        await expect.poll(() => childRequests.filter((url) => url.includes(testsId))).not.toEqual([]);
        expect(
            childRequests.filter((url) => url.includes(branchId)),
            "opening a row does not fetch its grandchildren"
        ).toEqual([]);

        await expand(page, branch, leaf);
        await expect.poll(() => childRequests.filter((url) => url.includes(branchId))).not.toEqual([]);
    });

    test("creates, renames and deletes a directory from the sidebar", async ({ page }) => {
        await signIn(page);
        const name = `E2E ${Date.now()}`;
        const renamed = `${name} renamed`;

        // The one test that uses the header's "+", because it is also the one that clears up after
        // itself: what it makes at the top level it deletes three lines later.
        await createTopLevelDirectory(page, name);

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
        // Something of this run's own inside `Tests`, so that "both tabs have this level" is a fact
        // about the fixture rather than a guess about somebody else's tree.
        const admin = await adminApi();
        const stamp = Date.now();
        const anchor = `Anchor ${stamp}`;
        await createContainer(admin, await testsRootId(admin), "directory", anchor);
        await admin.api.dispose();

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
                await expand(page, testsRoot, anchor);
            }

            const name = `Live ${stamp}`;
            await createDirectoryIn(pageOne, testsRoot, name);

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

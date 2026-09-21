import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    expandRow,
    revealRow,
    testsRoot,
    testsRootId
} from "./fixtures.js";

/**
 * **Taking back what was just done to the tree** — the window's own undo stack (`state/undo.ts`).
 *
 * The stack is per window and in memory: nothing on the server knows it exists, nothing is written
 * down, and a reload throws it away. That last one is a documented property rather than a gap, and it
 * is pinned here so nobody "fixes" it into a server-side journal by accident.
 *
 * The other thing this file exists to protect is the **guard**. The shell's keybindings run on the
 * capture phase and stop propagation on a match, so an unguarded `Mod+Z` would take Ctrl-Z away from
 * every editor in the product. It is bound only while the sidebar has a focused row, and the test
 * that a document's own undo still works is the one that would catch it going wrong.
 */

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

/** Everything this file makes lives in `Tests`, which has to be open before its rows are anywhere. */
async function openTests(page: Page, title: string): Promise<void> {
    await expandRow(page, testsRoot);
    await revealRow(page, title);
}

function row(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

function rows(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true });
}

test.describe("taking a change to the tree back", () => {
    /**
     * A delete takes the row away and the focus with it, so the keystroke has nothing left to aim at.
     * The toast is where the undo lives for a gesture like that, and it is the one a person meets.
     */
    test("puts a deleted folder back, with everything that went with it", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const folder = `Undo folder ${stamp}`;
        const inside = `Undo child ${stamp}`;
        const parent = await createContainer(admin, await testsRootId(admin), "directory", folder);
        await createContainer(admin, parent, "document", inside);
        await admin.api.dispose();

        await signIn(page);
        await openTests(page, folder);
        await row(page, folder).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Delete" }).click();
        const confirm = page.getByRole("alertdialog");
        if (await confirm.isVisible().catch(() => false)) {
            await confirm.getByRole("button", { name: "Delete", exact: true }).click();
        }
        await expect(rows(page, folder)).toHaveCount(0);

        await page.getByRole("button", { name: "Undo", exact: true }).click();
        await expect(row(page, folder)).toBeVisible({ timeout: 15_000 });

        // What went with it comes back with it: the restore is the delete's own subtree, not one row.
        await row(page, folder).getByRole("button").first().click();
        await expect(row(page, inside)).toBeVisible({ timeout: 15_000 });
    });

    /**
     * **One gesture is one Ctrl-Z, however many rows it took.** Three marked rows deleted at once are
     * one entry and one toast; without that they would be three of each, and taking it back would
     * mean pressing undo once per row — which is not what the person did.
     */
    test("puts back a whole selection that went at once", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const titles = [`Undo one ${stamp}`, `Undo two ${stamp}`, `Undo three ${stamp}`];
        const parent = await createContainer(admin, await testsRootId(admin), "directory", `Undo many ${stamp}`);
        for (const title of titles) {
            await createContainer(admin, parent, "document", title);
        }
        await admin.api.dispose();

        await signIn(page);
        await openTests(page, `Undo many ${stamp}`);
        await expandRow(page, `Undo many ${stamp}`);
        for (const title of titles) {
            await expect(row(page, title)).toBeVisible({ timeout: 15_000 });
        }

        await row(page, titles[0]!).click();
        await row(page, titles[1]!).click({ modifiers: ["ControlOrMeta"] });
        await row(page, titles[2]!).click({ modifiers: ["ControlOrMeta"] });
        await row(page, titles[2]!).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Delete" }).click();
        await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
        for (const title of titles) {
            await expect(rows(page, title)).toHaveCount(0, { timeout: 15_000 });
        }

        // One toast for the gesture, and one press puts all three back.
        const undoButtons = page.getByRole("button", { name: "Undo", exact: true });
        await expect(undoButtons).toHaveCount(1);
        await undoButtons.click();
        for (const title of titles) {
            await expect(row(page, title)).toBeVisible({ timeout: 15_000 });
        }
    });

    /**
     * **The keyboard has to survive the delete for the keystroke to be reachable at all.** Pressing
     * undo straight after deleting something is the commonest reflex there is, and the chord is
     * guarded by a focused row — so the row that went has to hand the focus to one that stayed.
     * Nothing is clicked between the two presses here, which is the whole point of the test.
     */
    test("keeps the keyboard in the tree after a delete, so Ctrl-Z reaches it", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const folder = `Undo focus ${stamp}`;
        const parent = await createContainer(admin, await testsRootId(admin), "directory", folder);
        const names = [`Focus a ${stamp}`, `Focus b ${stamp}`, `Focus c ${stamp}`];
        for (const name of names) {
            await createContainer(admin, parent, "directory", name);
        }
        await admin.api.dispose();

        await signIn(page);
        await openTests(page, folder);
        await expandRow(page, folder);
        await expect(row(page, names[1]!)).toBeVisible({ timeout: 15_000 });

        // Directories, so a click expands the row rather than opening a pane that would take the
        // focus off the tree. An empty one with nothing to delete asks no question.
        await row(page, names[1]!).click();
        await page.keyboard.press("Delete");
        await expect(rows(page, names[1]!)).toHaveCount(0, { timeout: 15_000 });

        await page.keyboard.press("Control+z");
        await expect(row(page, names[1]!)).toBeVisible({ timeout: 15_000 });
    });

    /**
     * The keystroke, on a gesture that leaves the row where it was. `Mod+Z` then `Mod+Shift+Z`: the
     * title goes back to what it was, and forward again.
     */
    test("takes back a rename with the keyboard, and puts it forward again", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const before = `Undo name ${stamp}`;
        const after = `Renamed ${stamp}`;
        // In a folder of its own, so the row is the only one in its level: renaming re-sorts a level,
        // and a row that moves far enough in a long one leaves the virtualised window altogether —
        // which reads here as "the undo did nothing" and is nothing of the sort.
        const folder = `Undo renames ${stamp}`;
        const parent = await createContainer(admin, await testsRootId(admin), "directory", folder);
        const id = await createContainer(admin, parent, "directory", before);
        const titleOnTheServer = async (): Promise<string> => {
            const response = await admin.api.get(`/api/containers/${id}`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
            return ((await response.json()) as { title: string }).title;
        };

        await signIn(page);
        await openTests(page, folder);
        await expandRow(page, folder);
        await expect(row(page, before)).toBeVisible({ timeout: 15_000 });
        await row(page, before).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Rename" }).click();
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused();
        await editor.fill(after);
        await editor.press("Enter");
        await expect(row(page, after)).toBeVisible();
        await expect.poll(titleOnTheServer, { timeout: 15_000 }).toBe(after);

        // The focus has to be on a row for the chord to be the tree's at all — which is the guard.
        await row(page, after).click();
        await expect(row(page, after)).toBeFocused();
        await page.keyboard.press("Control+z");
        await expect(row(page, before)).toBeVisible({ timeout: 15_000 });
        // Settled on the server before the redo is asked for. The row is written optimistically and
        // the echo of the *first* rename can still be on its way, and a redo that arrives inside that
        // window is refused by its own guard — correctly, since what it would be redoing is not what
        // the tree is showing.
        await expect.poll(titleOnTheServer, { timeout: 15_000 }).toBe(before);

        // **And nothing is clicked for the redo.** Undoing a rename moves the row, because the level
        // is sorted by title, and a moved node loses the focus — so the step has to hand it back or
        // a second press is no longer the tree's at all.
        await expect(row(page, before)).toBeFocused();
        await page.keyboard.press("Control+Shift+Z");
        await expect(row(page, after)).toBeVisible({ timeout: 15_000 });
        await admin.api.dispose();
    });

    /**
     * **The guard.** The shell's layer runs on capture and stops propagation on a match, so this is
     * the test that says the document still owns its own Ctrl-Z: with the caret in the text there is
     * no focused row, the shell's binding stands down, and the keystroke reaches CodeMirror.
     */
    test("leaves Ctrl-Z to the editor when the caret is in a document", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const title = `Undo document ${stamp}`;
        const id = await createContainer(admin, await testsRootId(admin), "document", title);
        await admin.api.dispose();

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await page.keyboard.type("Kept.");
        await expect(content).toContainText("Kept.");
        await page.keyboard.type(" Taken back.");
        await expect(content).toContainText("Taken back.");

        // The text going back is the proof: had the shell's layer taken the chord, nothing here would
        // have changed at all. How *much* it takes back is Loro's merge interval and not this file's
        // business — a burst of typing is one step.
        await page.keyboard.press("Control+z");
        await expect(content).not.toContainText("Taken back.", { timeout: 15_000 });
        // And the tree is untouched: the keystroke never reached the shell's stack.
        await expect(rows(page, title)).toHaveCount(1);
    });

    /**
     * **A reload throws the stack away**, on purpose: undo is a keystroke, not a history, and nothing
     * on the server remembers it. Pinned so that it stays a decision rather than becoming a bug
     * report somebody answers with a table.
     */
    test("forgets what it could take back when the window is reloaded", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const before = `Undo reload ${stamp}`;
        const after = `Reloaded ${stamp}`;
        await createContainer(admin, await testsRootId(admin), "directory", before);
        await admin.api.dispose();

        await signIn(page);
        await openTests(page, before);
        await row(page, before).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Rename" }).click();
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused();
        await editor.fill(after);
        await editor.press("Enter");
        await expect(row(page, after)).toBeVisible();

        await page.reload();
        await openTests(page, after);
        await row(page, after).click();
        await page.keyboard.press("Control+z");

        // Nothing happens, and nothing is claimed to have happened.
        await expect(row(page, after)).toBeVisible();
        await expect(rows(page, before)).toHaveCount(0);
    });
});

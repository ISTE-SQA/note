import { expect, type Page } from "@playwright/test";
import { revealRow } from "../e2e/fixtures.js";
import { bridgeScript, type Harness } from "./harness.js";

/**
 * Driving the window: signing it in, and finding, revealing and opening rows in its sidebar. Shared by
 * every spec in this directory, each of which starts its own harness.
 */

/** A tree row's one-line header, by its exact title. */
export const row = (page: Page, title: string) =>
    page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();

/**
 * Scrolls the sidebar until a row is in the DOM, and only then hands it back.
 *
 * **The tree is a virtual list.** `SidebarRows` mounts `viewport / row + 12` rows and no more, so a
 * row's absence says where the tree is scrolled and nothing about the tree. A fixture root here is a
 * child of Home — the busiest level in the instance — and it is created last, so it sorts last: on a
 * development instance carrying thirty other things in Home it is simply below the fold, and every
 * spec that starts by clicking its chevron times out against a row that exists, is listed, is in the
 * copy, and is not rendered. Nothing about that failure looks like what it is.
 *
 * `removeFixture` already deals with the copy's half of this (see there). This is the server's half,
 * which no amount of cleaning up after ourselves can fix: what is in Home belongs to whoever is using
 * the instance. `revealRow` is the browser suite's own sweep, and it is the same problem.
 */
export async function reveal(page: Page, title: string): Promise<void> {
    /*
     * **Swept until it is there, not swept once.**
     *
     * `revealRow` looks through the tree as it stands and gives up if the row is not in it. That is
     * right in the browser suite, where a fixture is on screen before anybody looks for it, and wrong
     * here: a row this suite has just made on the server arrives over the socket, so it can appear
     * *after* the sweep — and the caller's generous assertion timeout then waits beside a viewport
     * that nothing is going to scroll again.
     */
    const deadline = Date.now() + 20_000;
    do {
        await revealRow(page, title);
        if ((await page.getByRole("treeitem", { name: title, exact: true }).count()) > 0) {
            break;
        }
        await page.waitForTimeout(250);
    } while (Date.now() < deadline);
    /*
     * **And into view, which is not the same as into the DOM.**
     *
     * `revealRow` stops the moment the row exists, and a virtual list mounts a dozen rows past the
     * edge of its window on purpose — so the row it found is often mounted and below the fold, where
     * `toBeVisible()` is false. Clicking hid this: Playwright scrolls before a click, so every
     * assertion that happened to be a click passed and every one that was a visibility check did not.
     */
    const item = page.getByRole("treeitem", { name: title, exact: true }).first();
    if ((await item.count()) > 0) {
        await item.scrollIntoViewIfNeeded().catch(() => undefined);
    }
}

/**
 * Opens a level, and leaves it open when it already is.
 *
 * **Idempotent on purpose**, which is the browser suite's own hard-won rule (`e2e/fixtures.ts`) and
 * became this suite's the day the shell started drawing every level from its own copy. The sidebar
 * follows the tab in front, so after a reload a fixture directory holding what the restored layout is
 * showing is *already* expanded — and a test that clicks the chevron regardless closes it and then
 * waits for a row it has just hidden. Offline that used to be safe by accident: the level could not
 * be listed with no server, so nothing had expanded it.
 */
export async function expand(page: Page, title: string): Promise<void> {
    await reveal(page, title);
    const item = page.getByRole("treeitem", { name: title, exact: true }).first();
    await expect(item).toBeVisible({ timeout: 15_000 });
    if ((await item.getAttribute("aria-expanded")) !== "true") {
        await item.locator("[data-slot=container-row]").first().getByRole("button").first().click();
        await expect(item).toHaveAttribute("aria-expanded", "true");
    }
}

/**
 * Signs in through the window, which is what fills the session the origin holds.
 *
 * Idempotent, because **the session is the origin's and not the browser's**. Each test gets a fresh
 * context and therefore fresh cookies, but the refresh token lives in this process, so the second
 * test to run arrives at a shell that has already let itself in and there is no form to fill. That is
 * the desktop app's actual behaviour — a session survives the window — so the helper waits for
 * whichever of the two appears rather than insisting on the sign-in screen.
 */
export async function signInWindow(
    page: Page,
    harness: Harness,
    account: { email: string; password: string }
): Promise<void> {
    // What the preload's `server()` answers in the real app, wired to the real gateway. Without it
    // the stub answers `null`, which the shell reads as "this app cannot say" — the browser case.
    await page.exposeFunction("__gatewayOnline", () => harness.gateway.online);
    // Before anything loads: the real bridge is a non-configurable property the preload defines, and
    // the shell reads it on mount. See `bridgeScript`.
    await page.addInitScript(bridgeScript);
    await page.goto(harness.running.url);
    const email = page.getByLabel("Email");
    const tree = page.getByTestId("container-tree");
    await expect(email.or(tree).first()).toBeVisible({ timeout: 30_000 });
    if (await email.isVisible().catch(() => false)) {
        await email.fill(account.email);
        await page.getByLabel("Password").fill(account.password);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    await expect(tree).toBeVisible({ timeout: 30_000 });
}

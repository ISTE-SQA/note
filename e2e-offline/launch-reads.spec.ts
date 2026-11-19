import { expect, test, type Page } from "@playwright/test";
import { adminEmail, adminPassword, bridgeScript, serverUrl, startHarness, type Harness } from "./harness.js";

/**
 * A launch read is asked once, and the push keeps it current (ADR 0135).
 *
 * The saved workspaces are the case with no other signal: nothing about a container changes when one
 * is saved, so before this a workspace saved on another device reached a running desktop window only
 * at its next launch, and only because the window asked the server a second time behind the copy's
 * answer. Now the window asks once, the copy answers, and the chain is the server's `readChanged`, the
 * gateway refreshing the copy, and the window re-reading it. Unit suites cover each link; this runs
 * them in a row against the running stack, and then takes the server away to show the copy kept it.
 */

let harness: Harness;

test.beforeAll(async () => {
    // The first copy of the plugins' code, here rather than inside the spec's own budget: `goOffline`
    // waits for a copy pass to finish, and the first one is twelve hundred files (see `offline.spec`).
    test.setTimeout(240_000);
    harness = await startHarness();
    await harness.copyPlugins();
});

test.afterAll(async () => {
    await harness?.stop();
});

async function adminToken(): Promise<string> {
    const response = await fetch(`${serverUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: adminEmail, password: adminPassword })
    });
    expect(response.ok, "the seeded admin has to be able to sign in").toBeTruthy();
    return ((await response.json()) as { accessToken: string }).accessToken;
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

test("a workspace saved elsewhere reaches a running window, and stays with no server", async ({ page }) => {
    await page.exposeFunction("__gatewayOnline", () => harness.gateway.online);
    await page.addInitScript(bridgeScript);
    await page.goto(harness.running.url);
    await signInIfAsked(page);
    await expect.poll(() => harness.gateway.online, { timeout: 30_000 }).toBe(true);

    // Saved by somebody else's client — a second device, as far as this window can tell.
    const token = await adminToken();
    const name = `Elsewhere ${Date.now().toString(36)}`;
    const created = await fetch(`${serverUrl}/api/view-groups`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ name, pinned: true })
    });
    expect(created.status).toBe(201);
    const group = (await created.json()) as { id: string };
    const inTheRail = page.locator(`[data-testid="rail-view-group"][aria-label^="${name} ("]`);

    try {
        // Nothing was reloaded and nothing was clicked: the push is the only way it could get here.
        await expect(inTheRail).toBeVisible({ timeout: 20_000 });

        // And the copy has it, not only the window: with no server, a reload draws it again.
        await harness.goOffline();
        await page.reload();
        await expect(page.getByTestId("container-tree")).toBeVisible({ timeout: 30_000 });
        await expect(inTheRail).toBeVisible({ timeout: 20_000 });
    } finally {
        await harness.goOnline();
        await fetch(`${serverUrl}/api/view-groups/${group.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${token}` }
        });
    }
});

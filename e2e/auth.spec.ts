import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { adminEmail, adminName, adminPassword, serverUrl } from "./fixtures.js";

/**
 * Milestone 0's acceptance criteria, as a test: log in, see the shell, reload without losing the
 * session, sign out. Everything here goes through the browser, because the things most likely to
 * break — cookie scope, the router guard, the WebSocket handshake — are invisible from a unit test.
 */

async function signIn(page: Page, email = adminEmail, password = adminPassword): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/**
 * Opens settings on its account section, which is where the shell keeps everything about the session:
 * who is signed in, whether the socket is up, and the way out. There is no account tile in the rail
 * any more — an account *is* settings, and two doors to one room was one too many.
 */
async function openAccount(page: Page): Promise<void> {
    await page.getByTestId("rail-settings").click();
    await page.getByRole("dialog").getByRole("button", { name: "Account" }).click();
    await expect(page.getByTestId("shell-user")).toBeVisible();
}

/** Logs in over HTTP and returns the access token, for the admin-only calls a test needs to set up. */
async function apiLogin(request: APIRequestContext): Promise<string> {
    const response = await request.post(`${serverUrl}/api/auth/login`, {
        data: { email: adminEmail, password: adminPassword }
    });
    expect(response.status()).toBe(200);
    return (await response.json()).accessToken as string;
}

test.describe("authentication", () => {
    test("an anonymous visitor is sent to the login page", async ({ page }) => {
        await page.goto("/");
        await expect(page).toHaveURL(/\/login/);
        await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    });

    test("a wrong password is reported without leaving the page", async ({ page }) => {
        await signIn(page, adminEmail, "definitely-not-the-password");
        await expect(page.getByRole("alert")).toContainText(/invalid/i);
        await expect(page).toHaveURL(/\/login/);
    });

    test("signing in reaches the shell and opens the socket", async ({ page }) => {
        await signIn(page);
        // The shell itself, not a URL: a restored view group rewrites the address to the tab it puts
        // in front of you, so "did we leave the login page" is the honest question here.
        await expect(page).not.toHaveURL(/\/login/);
        await expect(page.getByTestId("side-rail")).toBeVisible();

        await openAccount(page);
        await expect(page.getByTestId("shell-user")).toHaveText(adminName);
        // It only reports "Connected" once the server has sent `welcome`, so this asserts the whole
        // WebSocket handshake, not merely that a socket opened.
        await expect(page.getByRole("dialog")).toContainText("Connected", { timeout: 10_000 });
    });

    test("the session survives a reload", async ({ page }) => {
        await signIn(page);
        await expect(page.getByTestId("side-rail")).toBeVisible();

        await page.reload();
        // Not an assertion on the URL: since Milestone 5 the shell restores the view group it left
        // off in and rewrites the address to `/c/<id>` for whatever tab that puts in front of you.
        // What survives a reload is the *session*, and the name in settings is that.
        await openAccount(page);
        await expect(page.getByTestId("shell-user")).toHaveText(adminName);
        await expect(page.getByRole("dialog")).toContainText("Connected", { timeout: 10_000 });
    });

    test("the access token is never written to storage", async ({ page }) => {
        await signIn(page);
        await expect(page.getByTestId("side-rail")).toBeVisible();

        const stored = await page.evaluate(() => ({
            local: JSON.stringify(window.localStorage),
            session: JSON.stringify(window.sessionStorage)
        }));
        expect(stored.local).not.toMatch(/eyJhbGciOi/);
        expect(stored.session).not.toMatch(/eyJhbGciOi/);
    });

    test("signing out ends the session for good", async ({ page }) => {
        await signIn(page);
        await openAccount(page);
        await page.getByTestId("shell-sign-out").click();
        await expect(page).toHaveURL(/\/login/);

        // A reload must not resurrect it: the refresh cookie has to be gone server-side too.
        await page.goto("/");
        await expect(page).toHaveURL(/\/login/);
    });
});

test.describe("invitations", () => {
    test("an invited person can create an account and lands in the shell", async ({ page, request }) => {
        const accessToken = await apiLogin(request);
        const email = `e2e-${Date.now()}@example.test`;

        const invite = await request.post(`${serverUrl}/api/auth/invites`, {
            headers: { authorization: `Bearer ${accessToken}` },
            data: { email, role: "member", ttlHours: 1 }
        });
        expect(invite.status()).toBe(201);
        const token = (await invite.json()).token as string;

        await page.goto(`/invite/${token}`);
        await page.getByLabel("Display name").fill("Invited Person");
        await page.getByLabel("Password", { exact: true }).fill("a-sufficiently-long-password");
        await page.getByLabel("Repeat password").fill("a-sufficiently-long-password");
        await page.getByRole("button", { name: "Create account" }).click();

        await expect(page.getByTestId("side-rail")).toBeVisible();
        await openAccount(page);
        await expect(page.getByTestId("shell-user")).toHaveText("Invited Person");
    });
});

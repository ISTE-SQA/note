import { expect, request as playwrightRequest, test, type CDPSession, type Locator, type Page } from "@playwright/test";
import { adminEmail, adminPassword, serverUrl } from "./fixtures.js";

/**
 * Signing in with a passkey (ADR 0068), against Chromium's **virtual authenticator**.
 *
 * This is where the credential path is actually proved. The server's own suite deliberately stops at
 * the rows — forging an attestation to satisfy our own verifier would test the forgery — so the
 * useful test is one where the other side of the protocol is a real implementation. CDP's
 * `WebAuthn` domain is one: a CTAP2 authenticator with a resident key, driven by the browser through
 * the same code path a YubiKey or Windows Hello would be.
 *
 * ## The origin matters, and it is not the one the rest of the suite uses
 *
 * A credential is bound to an origin, and the RP ID the server issues comes from `PUBLIC_ORIGIN`.
 * The rest of these specs reach the client at `127.0.0.1`, while `PUBLIC_ORIGIN` is conventionally
 * `localhost` — the same server, a different origin, and the browser refuses an RP ID that is not a
 * suffix of the page's own host. So this file asks the server what its RP ID is and visits the client
 * on *that* host. If the two cannot be reconciled it skips and says why, rather than failing with
 * Chromium's message about registrable domain suffixes, which reads like a bug in the product.
 */

/** The client, on whichever host the server's RP ID belongs to. */
let passkeyBaseUrl: string | undefined;
let skipReason: string | undefined;

// Playwright requires the fixtures argument to be destructured even where nothing is taken from it;
// `testInfo` is the second parameter and is what this needs.
// eslint-disable-next-line no-empty-pattern
test.beforeAll(async ({}, testInfo) => {
    const api = await playwrightRequest.newContext({ baseURL: serverUrl });
    try {
        const supported = await (await api.get("/api/auth/passkeys/support")).json();
        if (!supported.available) {
            skipReason = `the server cannot offer passkeys: ${supported.reason}`;
            return;
        }
        const challenge = await api.post("/api/auth/passkeys/login/challenge");
        const rpId = (await challenge.json()).options.rpId as string;
        const client = new URL(testInfo.project.use.baseURL!);
        if (rpId !== client.hostname && !client.hostname.endsWith(`.${rpId}`)) {
            // The client is usually reachable on the RP's host as well — same process, same port,
            // a different name for the same loopback address. Check before believing it.
            client.hostname = rpId;
        }
        const reachable = await api.get(client.origin).catch(() => undefined);
        if (!reachable?.ok()) {
            skipReason = `the client is not reachable at ${client.origin}, which is where PUBLIC_ORIGIN's RP ID lives`;
            return;
        }
        passkeyBaseUrl = client.origin;
    } finally {
        await api.dispose();
    }
});

/**
 * A platform authenticator that holds resident keys and always says the person was verified — which
 * is what a fingerprint reader or a Windows Hello PIN reports, and what makes a passkey a first
 * factor rather than a second (ADR 0068).
 */
async function addAuthenticator(page: Page): Promise<{ cdp: CDPSession; authenticatorId: string }> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: {
            protocol: "ctap2",
            transport: "internal",
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: true,
            automaticPresenceSimulation: true
        }
    });
    return { cdp, authenticatorId };
}

async function signInWithPassword(page: Page): Promise<void> {
    await page.goto(`${passkeyBaseUrl}/login`);
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("rail-settings")).toBeVisible();
}

async function openAccount(page: Page): Promise<void> {
    await page.getByTestId("rail-settings").click();
    await page.getByRole("dialog").getByRole("button", { name: "Account" }).click();
    await expect(page.getByTestId("shell-user")).toBeVisible();
}

/**
 * Empties the account's passkey list.
 *
 * Run *before* the test rather than after it, which is the only placement that helps: an "after" that
 * a failure skips is what let nineteen of these pile up in the first place. Removing by position each
 * time rather than by name, because the leftovers are all differently named now and some are not.
 */
async function removeLeftovers(list: Locator): Promise<void> {
    const removes = list.getByRole("button", { name: "Remove" });
    for (let attempt = 0; attempt < 40; attempt += 1) {
        const before = await removes.count();
        if (before === 0) {
            return;
        }
        await removes.first().click();
        // Waited for, not slept on: the row goes when the server answers, and clicking the next one
        // before it does is a click on a button that is about to be replaced.
        await expect(removes).toHaveCount(before - 1, { timeout: 10_000 });
    }
}

test.describe("passkeys", () => {
    test.beforeEach(() => {
        test.skip(skipReason !== undefined, skipReason ?? "");
    });

    test("registers one, signs in with it, and removes it again", async ({ page }) => {
        const { cdp, authenticatorId } = await addAuthenticator(page);

        /**
         * **Stamped, like every other fixture in this suite.**
         *
         * It was the constant `"The virtual one"`, on an account every run shares, and it was removed
         * only on the way past the last assertion. So one failure left a credential behind, the next
         * run's `getByText` matched two, strict mode refused to guess, and *that* failure left another
         * — a ratchet that could not unwind itself. Found at nineteen.
         */
        const name = `Virtual key ${Date.now()}`;

        await signInWithPassword(page);
        await openAccount(page);

        const list = page.getByTestId("passkey-list");
        // Whatever earlier runs left behind, before this one adds to it. The list is the account's,
        // not this test's, and a suite that only tidies up after itself when it succeeds does not.
        await removeLeftovers(list);

        // Registration. The prompt is answered by the virtual authenticator with no interaction.
        await page.getByTestId("passkey-add").click();
        await page.getByLabel("What should this one be called?").fill(name);
        // The password buys the challenge: a passkey signs in on its own and outlives a password
        // change, so a live session alone may not add one (security audit 2026-09-07, M4).
        await expect(page.getByTestId("passkey-create")).toBeDisabled();
        await page.getByLabel("Confirm your password to add it").fill(adminPassword);
        await page.getByTestId("passkey-create").click();

        await expect(list.getByText(name)).toBeVisible();
        await expect(list.getByText("never used")).toBeVisible();

        // The credential really is on the authenticator, not merely in our database.
        const stored = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
        expect(stored.credentials).toHaveLength(1);
        expect(stored.credentials[0]!.isResidentCredential).toBe(true);

        // Out, and back in with nothing typed at all.
        await page.getByTestId("shell-sign-out").click();
        await expect(page).toHaveURL(/\/login/);

        await page.getByTestId("passkey-sign-in").click();
        await expect(page.getByTestId("rail-settings")).toBeVisible();

        await openAccount(page);
        await expect(page.getByTestId("shell-user")).toContainText(/E2E worker/);
        // Signing in is what "used" means, and it is the assertion that the login went through this
        // credential rather than through a session that happened to still be lying around.
        await expect(list.getByText(name)).toBeVisible();
        await expect(list.getByText("never used")).toBeHidden();

        await list.locator("li").filter({ hasText: name }).getByRole("button", { name: "Remove" }).click();
        await expect(list.getByText(name)).toBeHidden();

        await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    });

    test("offers nothing to sign in with when the authenticator holds no credential", async ({ page }) => {
        const { cdp, authenticatorId } = await addAuthenticator(page);
        await page.goto(`${passkeyBaseUrl}/login`);

        // The button is offered — this browser and this origin can both carry one — and pressing it
        // with an empty authenticator fails the way a cancelled prompt does: quietly.
        const button = page.getByTestId("passkey-sign-in");
        await expect(button).toBeVisible();
        await button.click();
        await expect(page).toHaveURL(/\/login/);

        await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    });
});

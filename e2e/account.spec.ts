import { expect, test, type Page } from "@playwright/test";
import { generate } from "otplib";
import { adminEmail, adminPassword, serverUrl } from "./fixtures.js";

/**
 * The account panel's four cards, end to end: a password change, TOTP enrolment, and the device list
 * (ADR 0068 covers the fifth, passkeys, in its own file).
 *
 * Every one of these is destructive to the account it runs against — a password change revokes every
 * other session, and enrolling a second factor changes what signing in means — so it runs against an
 * **account invited for this run and used by nothing else**, the way `auth.spec.ts` tests invitations.
 * Pointing it at a worker account would leave a changed password behind on the first failure and
 * break every later run.
 *
 * The TOTP half works because the enrolment panel shows the secret for the case where the camera is
 * on another device. The test reads it out of the DOM and generates a real code from it, which is
 * exactly what an authenticator app does with the QR beside it.
 */

const password = "the-first-sufficiently-long-password";
const changed = "the-second-sufficiently-long-password";

async function openAccount(page: Page): Promise<void> {
    await page.getByTestId("rail-settings").click();
    await page.getByRole("dialog").getByRole("button", { name: "Account" }).click();
    await expect(page.getByTestId("shell-user")).toBeVisible();
}

async function signIn(page: Page, email: string, pass: string, totpCode?: string): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(pass);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    if (totpCode !== undefined) {
        await page.getByLabel("Authentication code").fill(totpCode);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

test("an account changes its own password, enrols a second factor, and prunes its devices", async ({
    page,
    request
}) => {
    const email = `e2e-account-${Date.now()}@example.test`;

    await test.step("invite an account of its own", async () => {
        const session = await request.post(`${serverUrl}/api/auth/login`, {
            data: { email: adminEmail, password: adminPassword }
        });
        const token = (await session.json()).accessToken as string;
        const invite = await request.post(`${serverUrl}/api/auth/invites`, {
            headers: { authorization: `Bearer ${token}` },
            data: { email, role: "member", ttlHours: 1 }
        });
        expect(invite.status()).toBe(201);

        await page.goto(`/invite/${(await invite.json()).token}`);
        await page.getByLabel("Display name").fill("Account Test");
        await page.getByLabel("Password", { exact: true }).fill(password);
        await page.getByLabel("Repeat password").fill(password);
        await page.getByRole("button", { name: "Create account" }).click();
        await expect(page.getByTestId("side-rail")).toBeVisible();
    });

    await test.step("change the password, and sign in with the new one", async () => {
        await openAccount(page);
        await page.getByLabel("Current password").fill(password);
        await page.getByLabel("New password").fill(changed);
        await page.getByLabel("Again").fill(changed);
        await page.getByTestId("change-password").click();
        await expect(page.getByText("Every other device has been signed out.")).toBeVisible();

        await page.getByTestId("shell-sign-out").click();
        await expect(page).toHaveURL(/\/login/);
        await signIn(page, email, changed);
    });

    await test.step("enrol in TOTP, and be asked for a code at the next sign-in", async () => {
        await openAccount(page);
        await page.getByTestId("totp-begin").click();
        await page.getByLabel("Confirm your password to begin").fill(changed);
        await page.getByRole("button", { name: "Continue" }).click();

        await expect(page.getByTestId("totp-qr")).toBeVisible();
        const secret = (await page.getByTestId("totp-secret").textContent())!.trim();
        await page.getByLabel("Then enter the code it shows").fill(await generate({ secret }));
        await page.getByTestId("totp-confirm").click();
        await expect(page.getByText("A six-digit code is asked for after your password.")).toBeVisible();

        await page.getByTestId("shell-sign-out").click();
        await expect(page).toHaveURL(/\/login/);
        await signIn(page, email, changed, await generate({ secret }));

        // And off again, so the account is left the way the next step expects to find it.
        await openAccount(page);
        await page.getByTestId("totp-begin").click();
        await page.getByLabel("Confirm your password to remove it").fill(changed);
        await page.getByRole("button", { name: "Continue" }).click();
        await expect(page.getByText("A passkey does not need one.")).toBeVisible();
    });

    await test.step("list the devices, and sign the others out", async () => {
        // A second family, made the way a second browser would make one.
        const elsewhere = await request.post(`${serverUrl}/api/auth/login`, {
            data: { email, password: changed }
        });
        expect(elsewhere.status()).toBe(200);

        await page.reload();
        await openAccount(page);
        const devices = page.getByTestId("session-list");
        await expect(devices.getByRole("listitem")).toHaveCount(2);
        // This one is named and offered no sign-out of its own: that is what the button below is.
        await expect(devices.getByText("this device")).toBeVisible();

        await page.getByTestId("revoke-other-sessions").click();
        await expect(devices.getByRole("listitem")).toHaveCount(1);
        await expect(devices.getByText("this device")).toBeVisible();
    });
});

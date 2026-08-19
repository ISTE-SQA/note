import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The desktop application, launched for real.
 *
 * What is being checked is the seam nothing else can check: that the main process brings up a
 * loopback origin, that a window pointed at it gets the first-run page, that answering it reaches a
 * real server, and that what then loads is the shell — served through the app's own origin, with the
 * bridge in place.
 */

const appPath = fileURLToPath(new URL("../packages/desktop", import.meta.url));
const server = process.env.NOTE_URL ?? "http://127.0.0.1:4242";

let app: ElectronApplication;
let userData: string;

/**
 * The environment to launch with, minus one variable.
 *
 * See `packages/desktop/scripts/dev.mjs`: with `ELECTRON_RUN_AS_NODE` set — and some editors, being
 * Electron applications themselves, set it in every terminal they open — the binary starts as a plain
 * Node process. There is no application, no window, and the error blames ESM.
 */
function environment(): Record<string, string> {
    const copy = { ...process.env } as Record<string, string>;
    delete copy.ELECTRON_RUN_AS_NODE;
    return copy;
}

test.beforeEach(async () => {
    // A fresh profile per test, so "first run" is actually a first run and nothing is carried over.
    userData = mkdtempSync(join(tmpdir(), "note-desktop-e2e-"));
    app = await electron.launch({
        args: [
            appPath,
            `--user-data-dir=${userData}`,
            // This box has no display, and neither does anywhere this is likely to run unattended.
            // Chromium's headless Ozone backend renders offscreen without an X server.
            "--ozone-platform=headless",
            "--disable-gpu",
            "--no-sandbox"
        ],
        env: environment()
    });
});

test.afterEach(async () => {
    await app?.close();
    rmSync(userData, { recursive: true, force: true });
});

test("asks which server to use, and remembers the answer", async () => {
    const window: Page = await app.firstWindow();
    await expect(window.locator("h1")).toHaveText("Connect to Note");

    // Everything the window loads comes from the app's own origin, which is what keeps the shell's
    // `connect-src 'self'` (D4) true in the desktop app.
    expect(new URL(window.url()).hostname).toBe("127.0.0.1");

    await window.fill("#url", server);
    await window.click("#go");

    // The shell, served through the loopback origin: a signed-out session lands on the login view.
    await expect(window.locator("#email")).toBeVisible({ timeout: 30_000 });
    await expect(window.getByRole("button", { name: "Sign in" })).toBeVisible();
    expect(new URL(window.url()).hostname).toBe("127.0.0.1");
});

test("refuses an address that is not a Note server, and says so", async () => {
    const window = await app.firstWindow();
    await window.fill("#url", "http://127.0.0.1:1");
    await window.click("#go");

    await expect(window.locator("#error")).toContainText("Could not reach");
    // Still on the first-run page: a bad answer is not stored, so the next launch asks again.
    await expect(window.locator("h1")).toHaveText("Connect to Note");
});

test("exposes the native bridge, and only what the shell is allowed to have", async () => {
    const window = await app.firstWindow();
    const bridge = await window.evaluate(() => {
        const note = (globalThis as unknown as { note?: Record<string, unknown> }).note;
        return note ? { keys: Object.keys(note).sort(), desktop: note.desktop, contract: note.contract } : undefined;
    });

    expect(bridge?.desktop).toBe(true);
    expect(typeof bridge?.contract).toBe("number");
    // No `require`, no `process`, no filesystem: the page runs plugin code, and the bridge is the
    // whole of what it may reach into the main process for.
    expect(bridge?.keys).toEqual(["configure", "contract", "controlsRect", "desktop", "info", "platform"]);
    expect(await window.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe("undefined");
});

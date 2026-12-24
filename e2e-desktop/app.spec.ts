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
            "--no-sandbox",
            // macOS asks the person at the machine before an app it does not know may use their Keychain,
            // and the launch waits for the answer.
            "--use-mock-keychain"
        ],
        env: environment()
    });
});

/**
 * The application's window — not the splash in front of it.
 *
 * Since `splash.ts` the first window Electron opens is a logo on a `data:` URL, closed as soon as the
 * real window has painted. `firstWindow()` answers with that one, and everything then asked of it
 * fails with "Target page, context or browser has been closed". The window is the one on the app's
 * own origin.
 */
async function appWindow(): Promise<Page> {
    const own = (page: Page) => page.url().startsWith("http://127.0.0.1:");
    const deadline = Date.now() + 30_000;
    for (;;) {
        const window = app.windows().find(own);
        if (window) {
            return window;
        }
        if (Date.now() > deadline) {
            throw new Error(`no window on the app's own origin after 30s: ${app.windows().map((w) => w.url())}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}

test.afterEach(async () => {
    await app?.close();
    rmSync(userData, { recursive: true, force: true });
});

test("asks which server to use, and remembers the answer", async () => {
    const window: Page = await appWindow();
    await expect(window.locator("h2")).toHaveText("Connect to Note");

    // Everything the window loads comes from the app's own origin, which is what keeps the shell's
    // `connect-src 'self'` true in the desktop app.
    expect(new URL(window.url()).hostname).toBe("127.0.0.1");

    await window.fill("#url", server);
    await window.click("#go");

    // The shell, served through the loopback origin: a signed-out session lands on the login view.
    await expect(window.locator("#email")).toBeVisible({ timeout: 30_000 });
    await expect(window.getByRole("button", { name: "Sign in" })).toBeVisible();
    expect(new URL(window.url()).hostname).toBe("127.0.0.1");
});

test("refuses an address that is not a Note server, and says so", async () => {
    const window = await appWindow();
    await window.fill("#url", "http://127.0.0.1:1");
    await window.click("#go");

    await expect(window.locator("#error")).toContainText("Could not reach");
    // Still on the first-run page: a bad answer is not stored, so the next launch asks again.
    await expect(window.locator("h2")).toHaveText("Connect to Note");
});

test("exposes the native bridge, and only what the shell is allowed to have", async () => {
    const window = await appWindow();
    const bridge = await window.evaluate(() => {
        const note = (globalThis as unknown as { note?: Record<string, unknown> }).note;
        return note ? { keys: Object.keys(note).sort(), desktop: note.desktop, contract: note.contract } : undefined;
    });

    expect(bridge?.desktop).toBe(true);
    expect(typeof bridge?.contract).toBe("number");
    // No `require`, no `process`, no filesystem: the page runs plugin code, and the bridge is the
    // whole of what it may reach into the main process for.
    expect(bridge?.keys).toEqual([
        "clock",
        "closeNotifications",
        "configure",
        "contract",
        "controlsRect",
        "desktop",
        "downloads",
        "info",
        "notify",
        "offline",
        "onDownloadStarted",
        "onDownloadsChanged",
        "onNotificationActivated",
        "onOutboxChanged",
        "onServerChanged",
        "onUpdateChanged",
        "outbox",
        "platform",
        "quit",
        "server",
        "setTheme",
        "survival",
        "update"
    ]);
    expect(await window.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe("undefined");
});

/**
 * The sync socket, through the app's own origin.
 *
 * Every request the window makes carries the launch secret as a header the session adds — every
 * request except this one: `webRequest`'s filter is a set of `http://` patterns and a handshake's
 * URL is `ws://`, so the upgrade has only the cookie the first navigation was given. When that
 * cookie stopped being issued, the origin refused every socket by destroying it, which raises no
 * error the shell can report: the window looked entirely well and had no sync, no presence and no
 * notifications. Nothing above this line would have noticed, which is why this test exists.
 */
test("carries the sync socket, which the launch header cannot reach", async () => {
    const window = await appWindow();
    await window.fill("#url", server);
    await window.click("#go");
    await expect(window.locator("#email")).toBeVisible({ timeout: 30_000 });

    const opened = await window.evaluate(
        async () =>
            await new Promise<string>((resolve) => {
                const socket = new WebSocket(`ws://${location.host}/api/ws`);
                socket.onopen = () => {
                    socket.close();
                    resolve("open");
                };
                socket.onerror = () => resolve("refused");
                setTimeout(() => resolve("timed out"), 10_000);
            })
    );
    expect(opened).toBe("open");
});

/**
 * The offline setting (ADR 0041), driven in the real application.
 *
 * It is the one setting in the product that belongs to the machine rather than to the account, so it
 * only exists here — and the only way to know the three pieces agree (the section, the bridge, the
 * store) is to press the buttons in a window that has all three.
 */
test("keeps a copy, in the amount the settings say", async () => {
    const window = await appWindow();
    await window.fill("#url", server);
    await window.click("#go");
    await expect(window.locator("#email")).toBeVisible({ timeout: 30_000 });

    // The bridge, which is what the settings section reads. Asked directly because signing in needs
    // an account this suite deliberately does not create.
    const read = () =>
        window.evaluate(() => (globalThis as { note: { offline: () => Promise<unknown> } }).note.offline());
    const write = (policy: unknown) =>
        window.evaluate(
            (given) => (globalThis as { note: { offline: (p: unknown) => Promise<unknown> } }).note.offline(given),
            policy
        );

    const initial = (await read()) as { ok: boolean; available: boolean; usage: { rows: number } };
    expect(initial).toMatchObject({ ok: true, policy: { mode: "recent" } });

    if (!initial.available) {
        /*
         * No keyring on this system, so there is no key to hold and therefore no copy — which is a
         * refusal rather than a fallback, because an unencrypted copy would be a silent downgrade of
         * the one thing being asked for. A headless Linux box is exactly this case, and the check
         * that matters here is that the refusal is *complete*: nothing kept, and the setting still
         * readable and writable so the section can say what happened.
         */
        expect(initial.usage.rows).toBe(0);
        expect(await write({ mode: "all" })).toMatchObject({ ok: true, policy: { mode: "all" }, available: false });
        expect(await write({ mode: "some-of-it" })).toMatchObject({ ok: false });
        return;
    }

    // The copy belongs to an account and opens at sign-in, so nothing fetched on the way here was kept.
    expect(initial.usage.rows).toBe(0);
    // Turning it off means now, not at the next sweep: somebody who has just said "keep nothing"
    // wants the disk back.
    expect(await write({ mode: "nothing" })).toMatchObject({
        ok: true,
        policy: { mode: "nothing" },
        usage: { rows: 0 }
    });
    expect(await write({ mode: "some-of-it" })).toMatchObject({ ok: false });
});

/**
 * The window's drag region, and the drop it used to swallow.
 *
 * With no title bar the tab strip is what the window is moved by (ADR 0002), and a draggable region
 * takes every event inside it — which is why each control in the strip opts back out. What nothing
 * opted out was the strip's own empty run, and that run is a **drop target**: dropping a container on
 * a strip opens it there. So on the desktop, and only on the desktop, the one part of the strip with
 * room to aim at was the one part that refused, and it refused silently.
 *
 * The fix is to stop being a drag region for as long as something is being carried. This asserts that
 * directly, because it is the whole of the mechanism: at rest the strip is `drag`, mid-drag it is
 * `no-drag`, and afterwards it is `drag` again. A dispatched drop would prove nothing about a region —
 * dispatching goes straight to the element and skips the hit test that is the thing under discussion.
 */
test("gives up the window drag region while something is being carried", async () => {
    const window = await appWindow();
    await window.fill("#url", server);
    await window.click("#go");
    await expect(window.locator("#email")).toBeVisible({ timeout: 30_000 });

    // A worker account rather than the seed admin: this suite attaches to somebody's running instance,
    // and opening tabs in their workspace is not a thing a test should do.
    await window.fill("#email", "e2e-w0@note.local");
    await window.fill("#password", "e2e-worker-password");
    await window.getByRole("button", { name: "Sign in", exact: true }).click();

    const strip = window.locator("[data-testid=layout-tab-strip], [data-testid=layout-drag-strip]").first();
    await expect(strip).toBeVisible({ timeout: 30_000 });

    const region = async (): Promise<string> =>
        strip.evaluate((node) => getComputedStyle(node).getPropertyValue("-webkit-app-region").trim());

    // At rest it is the window's handle.
    expect(await region()).toBe("drag");

    // Something picked up. `dragstart` is dispatched rather than mimed because what is being checked
    // is the shell's reaction to a drag being in flight, not where a pointer landed.
    const row = window.locator("[data-slot=container-row]").first();
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.evaluate((node) =>
        node.dispatchEvent(
            new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })
        )
    );
    await expect.poll(region).toBe("no-drag");

    // Put down: the window is draggable again.
    await row.evaluate((node) =>
        node.dispatchEvent(
            new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })
        )
    );
    await expect.poll(region).toBe("drag");
});

import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The update nobody presses (ADR 0101).
 *
 * The sibling file, `updater.test.ts`, covers the refusals — every state this class reaches *without*
 * touching electron-updater. This one is the other side: what it asks the library for once it has a
 * server, a session and a packaged app, which is where the silence is actually configured. It matters
 * because the whole reported complaint was two default arguments and two `false`s, none of which any
 * amount of driving the app on this machine would have shown: `check` returns before `ready` is ever
 * reached unless `app.isPackaged`, and nothing here can be packaged.
 */

interface Fake {
    autoDownload: boolean;
    autoInstallOnAppQuit: boolean;
    disableWebInstaller: boolean;
    logger: unknown;
    requestHeaders: Record<string, string> | undefined;
    setFeedURL: ReturnType<typeof vi.fn>;
    checkForUpdates: ReturnType<typeof vi.fn>;
    downloadUpdate: ReturnType<typeof vi.fn>;
    quitAndInstall: ReturnType<typeof vi.fn>;
    on: (event: string, handler: (payload: never) => void) => Fake;
}

const handlers = new Map<string, (payload: never) => void>();

const fake: Fake = {
    // The two values under test start wrong on purpose: if the class stopped setting them, every
    // assertion below would read the default rather than a leftover from a previous test.
    autoDownload: false,
    autoInstallOnAppQuit: false,
    disableWebInstaller: false,
    logger: {},
    requestHeaders: undefined,
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(async () => undefined),
    downloadUpdate: vi.fn(async () => undefined),
    quitAndInstall: vi.fn(),
    on(event, handler) {
        handlers.set(event, handler);
        return fake;
    }
};

vi.mock("electron", () => ({ app: { getVersion: () => "0.1.5", isPackaged: true } }));
vi.mock("electron-updater", () => ({ autoUpdater: fake }));
const canBeReplaced = vi.fn(async () => true);
vi.mock("../src/mac-signature.js", () => ({ canBeReplaced }));

const { Updater, currentPlatform } = await import("../src/updater.js");

function updaterWith(bearer: () => string | undefined): InstanceType<typeof Updater> {
    return new Updater({
        session: { serverUrl: () => "https://note.test" } as never,
        origin: { lastBearer: bearer, seemsOffline: () => false } as never,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
        onChange: () => {}
    });
}

beforeEach(() => {
    handlers.clear();
    fake.autoDownload = false;
    fake.autoInstallOnAppQuit = false;
    fake.disableWebInstaller = false;
    fake.setFeedURL.mockClear();
    fake.checkForUpdates.mockClear();
    fake.quitAndInstall.mockClear();
});

describe("an update that installs itself", () => {
    it("downloads without being asked and installs on the way out", async () => {
        const updater = updaterWith(() => "a-bearer");
        await updater.check();

        // The whole of ADR 0101, as two booleans. `autoDownload` is what makes a check that finds
        // something fetch it; `autoInstallOnAppQuit` is what makes electron-updater register a quit
        // handler that runs the installer with `/S` — silently — as the process exits.
        expect(fake.autoDownload).toBe(true);
        expect(fake.autoInstallOnAppQuit).toBe(true);
        // Our NSIS target is a full installer. Saying so avoids a differential path that cannot apply.
        expect(fake.disableWebInstaller).toBe(true);
    });

    it("asks this instance, with the window's own credential", async () => {
        const updater = updaterWith(() => "a-bearer");
        await updater.check();

        const platform = currentPlatform();
        expect(fake.setFeedURL).toHaveBeenCalledWith({
            provider: "generic",
            url: `https://note.test/api/desktop/updates/${platform}/`
        });
        expect(fake.requestHeaders).toEqual({ authorization: "Bearer a-bearer" });
        expect(fake.checkForUpdates).toHaveBeenCalled();
    });

    it("does not download what macOS would refuse to install", async () => {
        canBeReplaced.mockResolvedValueOnce(false);
        const state = await updaterWith(() => "a-bearer").check();

        expect(state).toMatchObject({ state: "unsupported", reason: expect.stringContaining("not signed") });
        expect(fake.checkForUpdates).not.toHaveBeenCalled();
    });

    /**
     * The default argument that was the bug.
     *
     * `quitAndInstall()` is `quitAndInstall(false, false)`, and on Windows `isSilent: false` spawns
     * the NSIS installer with its window up — a setup wizard, with a Next button, for software the
     * person is already running. Silent, and force-run-after so that "Restart now" is a restart.
     */
    it("restarts silently rather than opening a setup wizard", async () => {
        const updater = updaterWith(() => "a-bearer");
        await updater.check();

        handlers.get("update-downloaded")?.({ version: "0.1.6" } as never);
        expect(updater.current()).toEqual({ state: "ready", version: "0.1.6" });

        updater.install();
        expect(fake.quitAndInstall).toHaveBeenCalledWith(true, true);
    });

    /**
     * The credential arrives when the window makes its first request, which is after this process
     * starts looking. A refusal for that reason is a reason to ask again shortly; anything else waits
     * out the long period, because an install that happens on quit is only silent if the bytes are
     * already there when somebody quits.
     */
    it("asks again soon while it is still waiting to be able to ask", async () => {
        if (!currentPlatform()) {
            return; // No releases for this platform, so `start` refuses before it schedules anything.
        }
        vi.useFakeTimers();
        try {
            // Explicitly initialised: it is read through the closure below before it is assigned,
            // which eslint cannot see, and a bare `let` here is reported as a `const`.
            let bearer: string | undefined = undefined;
            const updater = updaterWith(() => bearer);
            updater.start();

            // Nothing at once: the first look waits for the window to have signed in.
            expect(fake.checkForUpdates).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(45_000);
            expect(fake.checkForUpdates).not.toHaveBeenCalled();
            expect(updater.current()).toEqual({
                state: "unsupported",
                reason: "Sign in first — the release feed needs a session"
            });

            // Thirty seconds, not six hours.
            await vi.advanceTimersByTimeAsync(30_000);
            expect(fake.checkForUpdates).not.toHaveBeenCalled();

            bearer = "a-bearer";
            await vi.advanceTimersByTimeAsync(30_000);
            expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);

            // And now it settles into the long rhythm rather than hammering the instance.
            await vi.advanceTimersByTimeAsync(60_000);
            expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
            expect(fake.checkForUpdates).toHaveBeenCalledTimes(2);

            updater.stop();
            await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
            expect(fake.checkForUpdates).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });
});

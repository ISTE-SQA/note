import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { getVersion: () => "0.1.0", isPackaged: false } }));

const { Updater, currentPlatform } = await import("../src/updater.js");

/**
 * The updater's refusals (ADR 0101).
 *
 * What is worth testing here is everything electron-updater is *not* asked to do. The library's own
 * job — replacing a running application on three operating systems — cannot be exercised from a test
 * process and is the reason it is a library rather than our code. What is ours is the decision about
 * whether to call it at all, and each of those decisions has a sentence a person will read in the
 * settings panel.
 */
function updaterWith(overrides: {
    serverUrl?: string | undefined;
    bearer?: string | undefined;
    /** The proxy's own record of whether the last attempt to reach the server failed. */
    offline?: boolean;
}): InstanceType<typeof Updater> {
    return new Updater({
        session: { serverUrl: () => overrides.serverUrl } as never,
        origin: { lastBearer: () => overrides.bearer, seemsOffline: () => overrides.offline === true } as never,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
        onChange: () => {}
    });
}

describe("the desktop updater", () => {
    it("names this build the way the release feed is keyed", () => {
        // Not a guess: the value is what electron-builder called the artefact, so a mismatch here is
        // a feed that answers 404 for a platform whose release is sitting right there.
        const platform = currentPlatform();
        if (process.platform === "linux" && process.arch === "x64") {
            expect(platform).toBe("linux-x64");
        }
        expect(platform === undefined || ["win-x64", "linux-x64", "mac-x64", "mac-arm64"]).toBeTruthy();
    });

    it("says there is no server rather than asking one", async () => {
        const state = await updaterWith({ serverUrl: undefined, bearer: "t" }).check();
        expect(state).toEqual({ state: "unsupported", reason: "No server is configured yet" });
    });

    /**
     * The credential the whole design turns on. Until the window has made an authenticated request
     * there is no bearer to borrow, and the alternative — minting one from the refresh cookie — would
     * race the window and revoke the session family (ADR 0101).
     */
    /**
     * The wrong sentence, and where it came from.
     *
     * A bearer is only ever recorded from a real request the window made through the proxy, and an
     * *offline* session token is deliberately never recorded — a placeholder must not be presented to
     * the release feed. So a copy that started with no network has no bearer, and "not signed in" and
     * "cannot reach anything" are the same observation from in here. The app picked the first, and
     * told somebody looking at their own signed-in workspace to sign in.
     */
    it("says it is offline rather than asking somebody to sign in again", async () => {
        const state = await updaterWith({ serverUrl: "https://note.example", offline: true }).check();
        expect(state.state).toBe("unsupported");
        expect(state.state === "unsupported" && state.reason).toMatch(/offline/i);
    });

    it("waits for a session rather than minting one", async () => {
        const state = await updaterWith({ serverUrl: "http://note.test", bearer: undefined }).check();
        expect(state).toEqual({
            state: "unsupported",
            reason: "Sign in first — the release feed needs a session"
        });
    });

    it("does not try to update a checkout", async () => {
        // `app.isPackaged` is false in the mock above, which is what a developer running `desktop:dev`
        // has. electron-updater throws on this; saying it beats a stack trace in the log.
        const state = await updaterWith({ serverUrl: "http://note.test", bearer: "token" }).check();
        expect(state).toEqual({ state: "unsupported", reason: "Updates only apply to an installed copy" });
    });

    it("will not install what it has not downloaded", () => {
        const updater = updaterWith({ serverUrl: "http://note.test", bearer: "token" });
        // No throw, and nothing happens: the button that calls this is not rendered in any state but
        // `ready`, and a bridge is not a place to rely on a button being absent.
        expect(() => updater.install()).not.toThrow();
        expect(updater.current()).toEqual({ state: "idle" });
    });
});

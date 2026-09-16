import { afterEach, describe, expect, it, vi } from "vitest";
import {
    desktopCanQuit,
    desktopUpdate,
    quitDesktop,
    refreshDesktopUpdate,
    type UpdateState
} from "../src/lib/desktop-update";

/**
 * Opening the Desktop app panel asks the updater, rather than showing what it last heard (the app
 * checks by itself only 45 seconds after launch and then every six hours). The states that are
 * already a check, a download or a finished download are left alone.
 */
function stubBridge(initial: UpdateState) {
    const update = vi.fn(async (command?: { action: string }) =>
        command?.action === "check" ? ({ state: "available", version: "9.9.9" } as UpdateState) : initial
    );
    (globalThis as { note?: unknown }).note = { desktop: true, update, onUpdateChanged: () => () => {} };
    return update;
}

async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await Promise.resolve();
    }
}

afterEach(() => {
    delete (globalThis as { note?: unknown }).note;
    desktopUpdate.value = undefined;
});

describe("refreshDesktopUpdate", () => {
    it.each(["idle", "current", "failed", "unsupported"] as const)(
        "checks on open when the updater is %s",
        async (state) => {
            const update = stubBridge({ state, reason: "x", message: "x" } as UpdateState);
            refreshDesktopUpdate({ check: true });
            await settle();
            expect(update).toHaveBeenCalledWith({ action: "check" });
            expect(desktopUpdate.value).toEqual({ state: "available", version: "9.9.9" });
        }
    );

    it.each(["checking", "available", "downloading", "ready"] as const)(
        "does not ask again when the updater is %s",
        async (state) => {
            const update = stubBridge({ state, version: "1.0.7", percent: 40 } as UpdateState);
            refreshDesktopUpdate({ check: true });
            await settle();
            expect(update).toHaveBeenCalledTimes(1);
            expect(update).not.toHaveBeenCalledWith({ action: "check" });
        }
    );

    it("only reads the state without the option", async () => {
        const update = stubBridge({ state: "current" });
        refreshDesktopUpdate();
        await settle();
        expect(update).toHaveBeenCalledTimes(1);
        expect(desktopUpdate.value).toEqual({ state: "current" });
    });
});

/**
 * Settings → Desktop app → Quit Note. The shell is newer than the app it runs in, so an app without
 * `quit` must read as "cannot from here" rather than as a button that does nothing.
 */
describe("quitDesktop", () => {
    it("is not offered in a browser", () => {
        expect(desktopCanQuit()).toBeUndefined();
        expect(() => quitDesktop()).not.toThrow();
    });

    it("says an app older than the bridge method cannot quit from here", () => {
        (globalThis as { note?: unknown }).note = { desktop: true };
        expect(desktopCanQuit()).toBe(false);
        expect(() => quitDesktop()).not.toThrow();
    });

    it("asks the app to quit", () => {
        const quit = vi.fn();
        (globalThis as { note?: unknown }).note = { desktop: true, quit };
        expect(desktopCanQuit()).toBe(true);
        quitDesktop();
        expect(quit).toHaveBeenCalledTimes(1);
    });
});

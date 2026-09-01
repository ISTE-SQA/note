import { describe, expect, it, vi } from "vitest";

/**
 * Electron, as much of it as `window.ts` touches at import time.
 *
 * A partial factory is the point rather than a shortcut: what is under test is one pure function, and
 * the rest of the module only has to be constructible for the import to succeed.
 */
const displays: { workArea: { x: number; y: number; width: number; height: number } }[] = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
];

vi.mock("electron", () => ({
    BrowserWindow: class {},
    Menu: { setApplicationMenu: () => {} },
    shell: { openExternal: () => {} },
    screen: { getAllDisplays: () => displays }
}));

const { onScreen } = await import("../src/window.js");

/**
 * Where the window opens.
 *
 * It was a hard-coded 1440×900 on every launch, so a person who had sized and placed the window found
 * it back in the middle at half the size every time — the other half of "the desktop app does not
 * remember opened workspaces etc.".
 *
 * The interesting half is not remembering, it is **refusing to remember something unreachable**. A
 * saved position is only good while the display it was on still exists, and a window restored onto a
 * monitor that has been unplugged is a window with no way back that does not involve finding and
 * editing a JSON file.
 */
describe("where the window opens", () => {
    it("uses the default size when nothing has been remembered", () => {
        expect(onScreen(undefined)).toEqual({ width: 1440, height: 900 });
    });

    it("puts it back where it was", () => {
        expect(onScreen({ x: 120, y: 80, width: 1200, height: 800 })).toEqual({
            x: 120,
            y: 80,
            width: 1200,
            height: 800
        });
    });

    it("keeps the size and drops the position when that display is gone", () => {
        // The second monitor it was on has been unplugged: nothing at x=2400 overlaps anything now.
        expect(onScreen({ x: 2400, y: 100, width: 1200, height: 800 })).toEqual({ width: 1200, height: 800 });
    });

    /** Partly off an edge is still reachable — the title bar is in view and it can be dragged back. */
    it("keeps a position that only overlaps a display", () => {
        expect(onScreen({ x: 1800, y: 900, width: 1200, height: 800 })).toEqual({
            x: 1800,
            y: 900,
            width: 1200,
            height: 800
        });
    });

    /** The window's own minimums. A saved 200×100 would restore a window with nothing usable in it. */
    it("will not restore something smaller than the window can be", () => {
        expect(onScreen({ x: 10, y: 10, width: 200, height: 100 })).toEqual({
            x: 10,
            y: 10,
            width: 720,
            height: 480
        });
    });
});

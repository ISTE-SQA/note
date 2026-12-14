import { describe, expect, it, vi } from "vitest";

/** Electron, as much of it as `window.ts` touches at import time; what is under test is pure. */
vi.mock("electron", () => ({
    BrowserWindow: class {},
    Menu: { setApplicationMenu: () => {} },
    shell: { openExternal: () => {} },
    screen: { getAllDisplays: () => [] }
}));

const { isOwnOrigin } = await import("../src/window.js");

/** The URL a window is opened on: the origin, with the launch secret the first navigation carries. */
const origin = "http://127.0.0.1:43117/?__note_desktop=secret";

/**
 * What stays in the window, and what the launch header goes to (security review 2026-12-14, L39).
 *
 * It was `url.startsWith("http://127.0.0.1:")`, which kept every port on the machine in the window —
 * and sent the secret there — and read `http://127.0.0.1:1@evil.example/` as loopback.
 */
describe("the window's own origin", () => {
    it("is the origin's scheme, host and port, whatever the path", () => {
        expect(isOwnOrigin("http://127.0.0.1:43117/", origin)).toBe(true);
        expect(isOwnOrigin("http://127.0.0.1:43117/__setup", origin)).toBe(true);
        expect(isOwnOrigin("http://127.0.0.1:43117/c/abc?x=1#y", origin)).toBe(true);
    });

    it("is not another port on loopback", () => {
        expect(isOwnOrigin("http://127.0.0.1:43118/", origin)).toBe(false);
        expect(isOwnOrigin("http://127.0.0.1/", origin)).toBe(false);
        expect(isOwnOrigin("http://127.0.0.1:80/", origin)).toBe(false);
    });

    it("is not a host hiding behind a user name", () => {
        expect(isOwnOrigin("http://127.0.0.1:1@evil.example/", origin)).toBe(false);
        expect(isOwnOrigin("http://127.0.0.1:43117@evil.example:43117/", origin)).toBe(false);
        expect(isOwnOrigin("http://user:pass@127.0.0.1:43117/", origin)).toBe(false);
    });

    it("is not another scheme or another name for the machine", () => {
        expect(isOwnOrigin("https://127.0.0.1:43117/", origin)).toBe(false);
        expect(isOwnOrigin("ws://127.0.0.1:43117/", origin)).toBe(false);
        expect(isOwnOrigin("http://localhost:43117/", origin)).toBe(false);
        expect(isOwnOrigin("http://[::1]:43117/", origin)).toBe(false);
        expect(isOwnOrigin("file:///etc/passwd", origin)).toBe(false);
    });

    it("is nothing for a URL that does not parse", () => {
        expect(isOwnOrigin("not a url", origin)).toBe(false);
        expect(isOwnOrigin("http://127.0.0.1:43117/", "not a url")).toBe(false);
    });
});

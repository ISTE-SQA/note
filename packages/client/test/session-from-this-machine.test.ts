import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The window let in on the session the desktop app remembers (ADR 0002).
 *
 * Nothing renders until `restoreSession` resolves — the router awaits it before the first route — so
 * what this is about is which answer the shell is willing to open on, and what it does behind it. The
 * local origin says "this one is mine" by the prefix on the token it hands over; a server never
 * answers that way, so a browser takes the path it always did.
 */

vi.mock("@/lib/window-controls", () => ({ runningInDesktop: () => false }));

const fetchMock = vi.fn();
/** Every refresh the shell made, and whether it asked this machine or the server. */
let refreshes: boolean[] = [];

function answer(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const remembered = {
    accessToken: "note-offline.abcdef",
    expiresIn: 300,
    user: { id: "u", email: "a@b", displayName: "A", role: "member", totpEnabled: false, settings: {} }
};
const real = { ...remembered, accessToken: "a-real-one", expiresIn: 900 };

beforeEach(() => {
    refreshes = [];
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

/** Answers the refresh with the remembered session when asked copy-first, and the real one when not. */
function serveBoth(): void {
    fetchMock.mockImplementation(
        onlyRefreshes((init) => {
            const early = init.headers["x-note-copy-first"] === "1";
            refreshes.push(early);
            return answer(early ? remembered : real);
        })
    );
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Only the refresh is the subject. Adopting a server's session also tells it the device's time zone
 * (`reportTimeZone`), which is a `fetch` too; counted as a refresh, it read as a chase nobody made.
 */
function onlyRefreshes(
    handle: (init: { headers: Record<string, string> }) => Response
): (url: string, init: { headers: Record<string, string> }) => Promise<Response> {
    return async (url, init) =>
        String(url).endsWith("/api/auth/refresh") ? handle(init) : answer({ ...real.user, settings: {} });
}

describe("restoring a session on a desktop app", () => {
    it("opens on the session this machine remembers, and chases the real one behind it", async () => {
        serveBoth();
        const { restoreSession, authStatus, currentUser } = await import("@/state/auth");

        await restoreSession();

        // The window is in, on the local session: the *first* thing asked was this machine, and the
        // answer it opened on came from there. (This fake answers in a microtask, so the chase behind
        // it may already have gone out by the time this line runs; what matters is the order.)
        expect(authStatus.value).toBe("authenticated");
        expect(currentUser.value?.id).toBe("u");
        expect(refreshes[0]).toBe(true);

        await settle();
        expect(refreshes).toEqual([true, false]);
        expect(authStatus.value).toBe("authenticated");
    });

    it("asks once and stops when the answer was the server's — a browser, or an older app", async () => {
        fetchMock.mockImplementation(
            onlyRefreshes((init) => {
                refreshes.push(init.headers["x-note-copy-first"] === "1");
                return answer(real);
            })
        );
        const { restoreSession, authStatus } = await import("@/state/auth");

        await restoreSession();
        await settle();

        expect(authStatus.value).toBe("authenticated");
        expect(refreshes).toEqual([true]);
    });

    /** The genuine sign-out: this machine vouched for a session the server will not renew. */
    it("signs out when the server refuses the cookie behind the remembered session", async () => {
        fetchMock.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) => {
            const early = init.headers["x-note-copy-first"] === "1";
            refreshes.push(early);
            return early ? answer(remembered) : answer({ error: { code: "unauthorized", message: "no" } }, 401);
        });
        const { restoreSession, authStatus } = await import("@/state/auth");

        await restoreSession();
        expect(authStatus.value).toBe("authenticated");

        await settle();
        expect(authStatus.value).toBe("anonymous");
    });

    /** A bad network is not a sign-out: the window stays on the remembered session (2026-11-27). */
    it("stays on the remembered session when the server never answers the chase", async () => {
        vi.useFakeTimers();
        fetchMock.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) => {
            if (init.headers["x-note-copy-first"] === "1") {
                return answer(remembered);
            }
            throw new TypeError("Failed to fetch");
        });
        const { restoreSession, authStatus } = await import("@/state/auth");

        await restoreSession();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(authStatus.value).toBe("authenticated");
        vi.useRealTimers();
    });

    it("falls back to asking the server properly when this machine has nothing", async () => {
        fetchMock.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) => {
            refreshes.push(init.headers["x-note-copy-first"] === "1");
            // What the origin does with nothing to continue: it forwards, and the server answers.
            return answer(real);
        });
        const { restoreSession, currentUser } = await import("@/state/auth");

        await restoreSession();
        expect(currentUser.value?.id).toBe("u");
    });
});

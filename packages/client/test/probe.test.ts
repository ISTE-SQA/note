import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reachability probe, and the one question it is worth asking: **would an answer tell this
 * window anything?**
 *
 * It exists because a window nobody is touching makes no requests, and so never finds out it is
 * offline. The cost is a request on a timer, and in a browser with a healthy socket that request buys
 * nothing at all — the header it is there to read is the desktop app's, and the `reconnectNow` it
 * leads to returns immediately on an open socket.
 */

const request = vi.fn(async (_path: string, _init?: unknown) => undefined);
const reconnectNow = vi.fn();
const socketState = { value: "open" as "open" | "closed" | "connecting" };
const desktop = { value: false };

vi.mock("@/state/auth", () => ({ api: { request: (path: string, init?: unknown) => request(path, init) } }));
vi.mock("@/lib/api", () => ({ answeringOffline: { value: false } }));
vi.mock("@/lib/logger", () => ({ logger: { debug: () => {}, warn: () => {}, info: () => {} } }));
vi.mock("@/lib/connection", () => ({
    connection: {
        state: socketState,
        looksOffline: { value: false },
        reconnectNow: (why: string) => reconnectNow(why)
    }
}));
vi.mock("@/state/reachability", () => ({ reachability: { value: "online" } }));
vi.mock("@/lib/window-controls", () => ({ runningInDesktop: () => desktop.value }));

const { watchReachability } = await import("@/state/probe");

/** The tick is on a timer and the window has to look visible, neither of which a node run provides. */
function visible(): void {
    Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} }
    });
}

beforeEach(() => {
    vi.useFakeTimers();
    visible();
    socketState.value = "open";
    desktop.value = false;
    request.mockClear();
    reconnectNow.mockClear();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("the reachability probe", () => {
    it("asks nothing in a browser while the socket is open", async () => {
        const stop = watchReachability();
        await vi.advanceTimersByTimeAsync(60_000);
        stop();

        // Not "fewer requests": none. An open socket is the whole of the answer in a browser, and
        // every one of these was a body that got discarded and a `reconnectNow` that did nothing.
        expect(request).not.toHaveBeenCalled();
    });

    it("asks as soon as the socket is not open, which is what it is for", async () => {
        const stop = watchReachability();
        socketState.value = "closed";
        await vi.advanceTimersByTimeAsync(20_000);
        stop();

        expect(request.mock.calls.length).toBeGreaterThan(0);
        expect(request.mock.calls[0]?.[0]).toBe("/api/health");
        // The point of asking: an answer is proof, and proof empties the backoff ladder rather than
        // waiting out its next rung.
        expect(reconnectNow).toHaveBeenCalled();
    });

    /**
     * **Unauthenticated, which this always claimed to be and was not.**
     *
     * `ApiClient` puts the access token on everything, and the token a window holds offline is the
     * placeholder the desktop app signed it in with — which the app answers out of the copy instead
     * of forwarding, because an invented credential must never leave that machine (ADR 0002). So the
     * one request whose whole job is to reach the server was the one guaranteed not to, and an app
     * that started offline stayed offline with the server up. `/api/health` needs no credential in
     * the first place: the platform answers it before it looks at one.
     */
    it("asks without a credential, so the app has no reason to answer it itself", async () => {
        socketState.value = "closed";
        const stop = watchReachability();
        await vi.advanceTimersByTimeAsync(20_000);
        stop();

        expect(request.mock.calls[0]?.[1]).toMatchObject({ skipAuth: true });
    });

    it("keeps asking in the desktop app even with an open socket", async () => {
        // Its socket ends in the main process and stays open through anything the network does, so
        // there the header on this request is the only thing that knows (ADR 0042).
        desktop.value = true;
        const stop = watchReachability();
        await vi.advanceTimersByTimeAsync(20_000);
        stop();

        expect(request.mock.calls.length).toBeGreaterThan(0);
    });
});

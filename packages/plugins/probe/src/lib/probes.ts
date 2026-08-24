/**
 * **This file belongs to a test fixture.** The probe plugin exists so the end-to-end suite can prove
 * the isolation claims in Note.md §2.4; it is only ever installed in development.
 *
 * Both probes deliberately reach for an external origin. Under the platform's CSP (`connect-src
 * 'self'`, D4) they must fail, and the result strings below are the contract the e2e suite asserts
 * on: exactly `blocked` when the request does not get out, and `reachable: <status>` when it does —
 * which is a failing test, not a bug in this plugin.
 */

/** A host that is guaranteed to exist and to answer, so `reachable` really means the CSP let it out. */
const externalHttpUrl = "https://example.com/";

/** Same idea over WebSocket; the origin is external, which is the only property that matters here. */
const externalWsUrl = "wss://echo.websocket.events/";

export const blocked = "blocked";

/**
 * Attempts a cross-origin `fetch`. A CSP violation surfaces in the page as a plain `TypeError`,
 * indistinguishable from DNS failure or an offline machine — which is acceptable here, because from
 * the page's point of view all three mean the same thing: nothing got out.
 */
export async function probeExternalFetch(): Promise<string> {
    try {
        const response = await fetch(externalHttpUrl, { method: "GET", cache: "no-store" });
        return `reachable: ${response.status}`;
    } catch {
        return blocked;
    }
}

/**
 * Attempts a cross-origin WebSocket. Three outcomes have to be folded into two:
 *
 * - Chromium refuses the constructor outright under `connect-src 'self'` — a synchronous throw.
 * - Other engines let the constructor return and fire `error`/`close` instead.
 * - A connection that neither opens nor errors within the timeout never got out either, so it is
 *   reported as blocked as well rather than inventing a third result the suite would have to know.
 *
 * The socket is closed on every path: a fixture that leaks a half-open connection per click would
 * make the very isolation it is testing harder to reason about.
 */
export function probeExternalWebSocket(timeoutMs = 5000): Promise<string> {
    return new Promise((resolve) => {
        let socket: WebSocket | undefined;
        let settled = false;

        // `finish` reads `timer`, `timer` calls `finish`: the cycle is fine because neither runs
        // until the other is initialised — the timeout is asynchronous by construction.
        const finish = (outcome: string): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            try {
                socket?.close();
            } catch {
                // Closing a socket that never opened is not interesting.
            }
            resolve(outcome);
        };

        const timer = setTimeout(() => finish(blocked), timeoutMs);

        try {
            socket = new WebSocket(externalWsUrl);
        } catch {
            finish(blocked);
            return;
        }

        socket.onopen = () => finish(`reachable: ${socket?.readyState}`);
        socket.onerror = () => finish(blocked);
        socket.onclose = () => finish(blocked);
    });
}

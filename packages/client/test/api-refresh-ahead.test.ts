import { ApiClient } from "@/lib/api";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A token that expired while the phone slept is refreshed before the first request needs it, not
 * after the server refuses that request — which was 0.2–1.5 s of every notification opened after a
 * quarter of an hour in the background (exported opens, 2026-10-19).
 */

const id = "01a00000-0000-7000-8000-000000000001";

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A server that accepts only `fresh`, and hands it out on refresh — or never answers a refresh. */
function server(refresh: "answers" | "silent" = "answers") {
    return vi.fn((input: string, init: { headers?: Record<string, string> }) => {
        if (input.endsWith("/api/auth/refresh")) {
            return refresh === "answers"
                ? Promise.resolve(json({ accessToken: "fresh", expiresIn: 900 }))
                : new Promise<Response>(() => {});
        }
        return Promise.resolve(
            init.headers?.authorization === "Bearer fresh"
                ? json({ items: [], nextCursor: null })
                : json({ error: { code: "unauthorized", message: "expired" } }, 401)
        );
    });
}

function paths(fetch: ReturnType<typeof server>): string[] {
    return fetch.mock.calls.map(([input, init]) => `${input} ${init.headers?.authorization ?? "-"}`);
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("refreshing ahead of a refusal", () => {
    it("refreshes an expired token before the read, so the read is never refused", async () => {
        vi.useFakeTimers();
        const fetch = server();
        vi.stubGlobal("fetch", fetch);
        const client = new ApiClient();
        client.setSession({ accessToken: "stale", expiresIn: 900 } as never);
        vi.setSystemTime(Date.now() + 55 * 60_000);

        await expect(client.listChildren(id)).resolves.toEqual({ items: [], nextCursor: null });
        expect(paths(fetch)).toEqual(["/api/auth/refresh -", `/api/containers/${id}/children Bearer fresh`]);
    });

    it("sends a token close to expiry at once, refreshing beside it", async () => {
        vi.useFakeTimers();
        const fetch = server();
        vi.stubGlobal("fetch", fetch);
        const client = new ApiClient();
        client.setSession({ accessToken: "stale", expiresIn: 900 } as never);
        vi.setSystemTime(Date.now() + 13 * 60_000);

        const reading = client.listChildren(id);
        expect(paths(fetch)).toEqual(["/api/auth/refresh -"]);
        await reading.catch(() => undefined);
        expect(client.token).toBe("fresh");
        // Not waited for: the read went out holding the token it had.
        expect(
            fetch.mock.calls.some(
                ([input, init]) => input.includes("/children") && init.headers?.authorization === "Bearer stale"
            )
        ).toBe(true);
    });

    it("does not hold a read for ever behind a refresh that is never answered", async () => {
        vi.useFakeTimers();
        const fetch = server("silent");
        vi.stubGlobal("fetch", fetch);
        const client = new ApiClient();
        client.setSession({ accessToken: "stale", expiresIn: 900 } as never);
        vi.setSystemTime(Date.now() + 55 * 60_000);

        const reading = client.listChildren(id).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(4_000);
        expect(fetch).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_500);
        expect(paths(fetch)).toContain(`/api/containers/${id}/children Bearer stale`);
        void reading;
    });

    it("leaves a token with time to run alone", async () => {
        const fetch = server();
        vi.stubGlobal("fetch", fetch);
        const client = new ApiClient();
        client.setSession({ accessToken: "fresh", expiresIn: 900 } as never);
        await client.listChildren(id);
        expect(paths(fetch)).toEqual([`/api/containers/${id}/children Bearer fresh`]);
    });
});

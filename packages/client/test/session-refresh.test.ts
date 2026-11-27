import { ApiClient, ApiRequestError } from "@/lib/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What a refresh that fails says about the session.
 *
 * **Only a refusal ends it.** A refresh that could not reach the server — a network error, a 5xx —
 * used to clear the session exactly like a 401, so a page loaded during a blip went to the sign-in
 * screen with a perfectly good cookie, and a socket reconnecting on a dead network went to `closed`,
 * which the shell reads as signed out.
 */

vi.mock("@/lib/window-controls", () => ({ runningInDesktop: () => false }));

const fetchMock = vi.fn();

beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetModules();
});

const session = { accessToken: "token", expiresIn: 3600, user: { id: "u" } } as never;

function answer(status: number, body: unknown = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("a refresh that fails", () => {
    it("ends the session when the server refuses the cookie", async () => {
        const api = new ApiClient();
        api.setSession(session);
        fetchMock.mockResolvedValue(answer(401, { error: { code: "unauthorized", message: "no" } }));

        await expect(api.refresh()).resolves.toBeUndefined();
        expect(api.token).toBeUndefined();
    });

    it("keeps the session and throws when the network did not answer", async () => {
        const api = new ApiClient();
        api.setSession(session);
        fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

        await expect(api.refresh()).rejects.toBeInstanceOf(ApiRequestError);
        expect(api.token).toBe("token");
    });

    it("keeps the session on a 4xx that is not a refusal: a rate limit, a portal, the app restarting", async () => {
        for (const [status, code] of [
            [429, "rate_limited"],
            [408, "internal"],
            [403, "internal"]
        ] as const) {
            const api = new ApiClient();
            api.setSession(session);
            fetchMock.mockResolvedValue(answer(status, { error: { code, message: "not a refusal" } }));

            await expect(api.refresh()).rejects.toMatchObject({ status });
            expect(api.token).toBe("token");
        }
    });

    it("ends the session when the account was disabled", async () => {
        const api = new ApiClient();
        api.setSession(session);
        fetchMock.mockResolvedValue(answer(403, { error: { code: "forbidden", message: "disabled" } }));

        await expect(api.refresh()).resolves.toBeUndefined();
        expect(api.token).toBeUndefined();
    });

    it("keeps the session and throws on a server error", async () => {
        const api = new ApiClient();
        api.setSession(session);
        fetchMock.mockResolvedValue(answer(503, { error: { code: "internal", message: "down" } }));

        await expect(api.refresh()).rejects.toMatchObject({ status: 503 });
        expect(api.token).toBe("token");
    });
});

describe("restoring a session on a cold load", () => {
    it("asks again through a blip instead of showing the sign-in page", async () => {
        vi.useFakeTimers();
        const auth = await import("@/state/auth");
        const refresh = vi
            .spyOn(auth.api, "refresh")
            .mockRejectedValueOnce(new ApiRequestError("network", "Cannot reach the server", 0))
            .mockRejectedValueOnce(new ApiRequestError("network", "Cannot reach the server", 0))
            .mockResolvedValueOnce({ accessToken: "fresh", expiresIn: 3600, user: { id: "u" } } as never);

        const restoring = auth.restoreSession();
        await vi.advanceTimersByTimeAsync(5000);
        await restoring;

        expect(refresh).toHaveBeenCalledTimes(3);
        expect(auth.authStatus.value).toBe("authenticated");
    });

    it("still ends at the sign-in page when the server refuses", async () => {
        const auth = await import("@/state/auth");
        vi.spyOn(auth.api, "refresh").mockResolvedValue(undefined);

        await auth.restoreSession();

        expect(auth.authStatus.value).toBe("anonymous");
    });
});

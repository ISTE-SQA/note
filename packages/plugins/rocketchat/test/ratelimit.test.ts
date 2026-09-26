import { RocketChatSource } from "../service/rocketchat.js";
import { readSettings } from "../service/source.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * RocketChat's rate limiter (ADR 0069).
 *
 * Ten calls a minute per endpoint is the default, and a mirror pass over an account with a dozen open
 * rooms is more `chat.syncMessages` than that. These hold that a 429 is waited out rather than thrown,
 * that a call the server has already said would be refused is not made early, and that a server which
 * keeps refusing still surfaces as an error.
 */

afterEach(() => {
    vi.unstubAllGlobals();
});

const room = { id: "GENERAL", name: "general", kind: "c", parentRoomId: undefined, topic: "", unread: 0 };

function server(answer: (call: number) => Response): { calls: number[]; fetch: typeof fetch } {
    const calls: number[] = [];
    const fetcher = (async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/api/v1/login")) {
            return new Response(JSON.stringify({ data: { userId: "u1", authToken: "session" } }), { status: 200 });
        }
        calls.push(Date.now());
        return answer(calls.length);
    }) as unknown as typeof fetch;
    return { calls, fetch: fetcher };
}

function limited(resetInMs: number): Response {
    return new Response("{}", {
        status: 429,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.now() + resetInMs) }
    });
}

const synced = (): Response => new Response(JSON.stringify({ result: { updated: [], deleted: [] } }), { status: 200 });

describe("a chat server's rate limit", () => {
    it("waits for the window to reopen and asks again, rather than failing", async () => {
        const stub = server((call) => (call === 1 ? limited(150) : synced()));
        vi.stubGlobal("fetch", stub.fetch);
        const source = new RocketChatSource(
            readSettings({ url: "http://limited.test", username: "a" }, { password: "p" })
        );

        await expect(source.fetchSince(room, 100, "2026-09-01T00:00:00.000Z")).resolves.toMatchObject({ messages: [] });

        expect(stub.calls).toHaveLength(2);
        expect(stub.calls[1]! - stub.calls[0]!).toBeGreaterThanOrEqual(100);
    });

    it("does not spend a call it has been told will be refused", async () => {
        const stub = server((call) =>
            call === 1
                ? new Response(JSON.stringify({ result: {} }), {
                      status: 200,
                      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.now() + 150) }
                  })
                : synced()
        );
        vi.stubGlobal("fetch", stub.fetch);
        const source = new RocketChatSource(
            readSettings({ url: "http://spent.test", username: "a" }, { password: "p" })
        );

        await source.fetchSince(room, 100, "2026-09-01T00:00:00.000Z");
        await source.fetchSince(room, 100, "2026-09-01T00:00:00.000Z");

        expect(stub.calls).toHaveLength(2);
        expect(stub.calls[1]! - stub.calls[0]!).toBeGreaterThanOrEqual(100);
    });

    it("gives up after its retries, with the refusal as the error", async () => {
        const stub = server(() => limited(20));
        vi.stubGlobal("fetch", stub.fetch);
        const source = new RocketChatSource(
            readSettings({ url: "http://refusing.test", username: "a" }, { password: "p" })
        );

        await expect(source.fetchSince(room, 100, "2026-09-01T00:00:00.000Z")).rejects.toThrow(/429/);
        expect(stub.calls).toHaveLength(3);
    });
});

import { ApiClient, ApiRequestError } from "@/lib/api";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A read that hears nothing: asked once more, then reported, and never left pending for ever — which
 * was a chat room saying "Loading…" for as long as the phone's connection stayed silent.
 */
function silentThen(answers: ("silent" | "answer")[]) {
    let call = 0;
    return vi.fn(
        (_input: string, init: { signal?: AbortSignal }) =>
            new Promise<Response>((resolve, reject) => {
                const what = answers[call++] ?? "answer";
                if (what === "answer") {
                    resolve(
                        new Response(JSON.stringify({ items: [], nextCursor: null }), {
                            status: 200,
                            headers: { "content-type": "application/json" }
                        })
                    );
                    return;
                }
                init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
            })
    );
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("a read that hears nothing", () => {
    it("is asked once more, and the second answer is the answer", async () => {
        vi.useFakeTimers();
        const fetch = silentThen(["silent", "answer"]);
        vi.stubGlobal("fetch", fetch);
        const reading = new ApiClient().listChildren("01a00000-0000-7000-8000-000000000001");
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(reading).resolves.toEqual({ items: [], nextCursor: null });
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("is reported as unreachable after the second silence, rather than waited on", async () => {
        vi.useFakeTimers();
        vi.stubGlobal("fetch", silentThen(["silent", "silent"]));
        const reading = new ApiClient().listChildren("01a00000-0000-7000-8000-000000000001");
        const outcome = expect(reading).rejects.toBeInstanceOf(ApiRequestError);
        await vi.advanceTimersByTimeAsync(60_000);
        await outcome;
    });

    it("leaves a write alone: it is never sent twice", async () => {
        vi.useFakeTimers();
        const fetch = silentThen(["silent", "answer"]);
        vi.stubGlobal("fetch", fetch);
        const writing = new ApiClient().deleteContainer("01a00000-0000-7000-8000-000000000001").catch(() => undefined);
        await vi.advanceTimersByTimeAsync(70_000);
        expect(fetch).toHaveBeenCalledTimes(1);
        void writing;
    });
});

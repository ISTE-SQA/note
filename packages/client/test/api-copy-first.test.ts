import { ApiClient, answeredFromCopy, answeringOffline } from "@/lib/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The client half of the desktop's early answer (ADR 0172): the header it sends, and the mark it puts
 * on an answer that says it came out of the copy.
 */
const sent: Record<string, string>[] = [];
let answerHeaders: Record<string, string> = {};

beforeEach(() => {
    sent.length = 0;
    answerHeaders = {};
    answeringOffline.value = false;
    vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: string, init: { headers: Record<string, string> }) => {
            sent.push(init.headers);
            return new Response(JSON.stringify({ items: [], nextCursor: null }), {
                status: 200,
                headers: { "content-type": "application/json", ...answerHeaders }
            });
        })
    );
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("a copy-first read", () => {
    it("asks for the copy only when the caller does", async () => {
        const api = new ApiClient();
        await api.listChildren("01a00000-0000-7000-8000-000000000001", { copyFirst: true });
        await api.listChildren("01a00000-0000-7000-8000-000000000001");

        expect(sent[0]?.["x-note-copy-first"]).toBe("1");
        expect(sent[1]?.["x-note-copy-first"]).toBeUndefined();
    });

    it("marks an answer that came out of the copy, and not one that did not", async () => {
        const api = new ApiClient();
        const plain = await api.listChildren("01a00000-0000-7000-8000-000000000001", { copyFirst: true });
        answerHeaders = { "x-note-from-copy": "1" };
        const ahead = await api.listChildren("01a00000-0000-7000-8000-000000000001", { copyFirst: true });
        const batch = await api.getContainers(["01a00000-0000-7000-8000-000000000001"], { copyFirst: true });

        expect(answeredFromCopy(plain)).toBe(false);
        expect(answeredFromCopy(ahead)).toBe(true);
        expect(answeredFromCopy(batch)).toBe(true);
    });

    it("does not take an early answer for the server having gone", async () => {
        const api = new ApiClient();
        answerHeaders = { "x-note-from-copy": "1" };
        await api.listRoots({ copyFirst: true });
        expect(answeringOffline.value).toBe(false);

        answerHeaders = { "x-note-offline": "1" };
        await api.listRoots();
        expect(answeringOffline.value).toBe(true);
    });
});

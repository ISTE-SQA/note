import { afterEach, describe, expect, it, vi } from "vitest";

import { canReadClipboard, copyText, readClipboardFlavours } from "../src/lib/clipboard.js";

/**
 * What is left once the `execCommand` fallback is gone: a caller gets a boolean rather than a
 * rejection, and a browser without `clipboard.read` — Firefox — still gets its text.
 */

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("copyText", () => {
    it("writes through the async clipboard", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal("navigator", { clipboard: { writeText } });

        await expect(copyText("hello")).resolves.toBe(true);
        expect(writeText).toHaveBeenCalledWith("hello");
    });

    it("answers false rather than throwing when the write is refused", async () => {
        vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });

        await expect(copyText("hello")).resolves.toBe(false);
    });
});

describe("reading", () => {
    it("reports that it cannot read where there is no async read", () => {
        vi.stubGlobal("navigator", { clipboard: { readText: vi.fn() } });
        expect(canReadClipboard()).toBe(false);
    });

    it("prefers the richest flavour an item offers", async () => {
        const item = {
            types: ["text/plain", "text/html"],
            getType: vi.fn(async (type: string) => new Blob([type === "text/html" ? "<b>hi</b>" : "hi"]))
        };
        vi.stubGlobal("navigator", { clipboard: { read: vi.fn().mockResolvedValue([item]) } });

        await expect(readClipboardFlavours(["text/html", "text/plain"])).resolves.toEqual({
            "text/html": "<b>hi</b>",
            "text/plain": "hi"
        });
    });

    /** Firefox has `readText` and no `read`; the reader falls back to plain text rather than nothing. */
    it("falls back to plain text where the async read is missing", async () => {
        vi.stubGlobal("navigator", { clipboard: { readText: vi.fn().mockResolvedValue("hi") } });

        await expect(readClipboardFlavours(["text/html", "text/plain"])).resolves.toEqual({ "text/plain": "hi" });
    });

    it("answers with nothing rather than throwing when the read is refused", async () => {
        vi.stubGlobal("navigator", {
            clipboard: {
                read: vi.fn().mockRejectedValue(new Error("denied")),
                readText: vi.fn().mockRejectedValue(new Error("denied"))
            }
        });

        await expect(readClipboardFlavours(["text/plain"])).resolves.toEqual({});
    });
});

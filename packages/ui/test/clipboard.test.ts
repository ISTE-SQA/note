import { afterEach, describe, expect, it, vi } from "vitest";

import { canReadClipboard, copyText, readClipboardFlavours } from "../src/lib/clipboard.js";

/**
 * The case that matters is the third one: on an origin without a certificate `navigator.clipboard`
 * is `undefined` rather than denied, so the call that used to be there was a synchronous `TypeError`
 * out of a click handler, not a rejected promise anything could catch.
 */

interface FakeElement {
    value: string;
    style: Record<string, string>;
    tabIndex: number;
    removed: boolean;
    setAttribute(name: string, value: string): void;
    focus(): void;
    select(): void;
    setSelectionRange(start: number, end: number): void;
    remove(): void;
}

function fakeDocument(execCommand: ((command: string) => boolean) | undefined) {
    const created: FakeElement[] = [];
    const document = {
        activeElement: null,
        body: { append: () => undefined },
        createElement: () => {
            const element: FakeElement = {
                value: "",
                style: {},
                tabIndex: 0,
                removed: false,
                setAttribute: () => undefined,
                focus: () => undefined,
                select: () => undefined,
                setSelectionRange: () => undefined,
                remove() {
                    this.removed = true;
                }
            };
            created.push(element);
            return element;
        },
        ...(execCommand ? { execCommand } : {})
    };
    return { document, created };
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("copyText", () => {
    it("uses the async clipboard when there is one", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal("navigator", { clipboard: { writeText } });
        vi.stubGlobal("document", fakeDocument(() => true).document);

        await expect(copyText("hello")).resolves.toBe(true);
        expect(writeText).toHaveBeenCalledWith("hello");
    });

    it("falls back when the async clipboard refuses", async () => {
        vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
        const execCommand = vi.fn().mockReturnValue(true);
        vi.stubGlobal("document", fakeDocument(execCommand).document);

        await expect(copyText("hello")).resolves.toBe(true);
        expect(execCommand).toHaveBeenCalledWith("copy");
    });

    it("copies without a secure context, where navigator.clipboard does not exist", async () => {
        vi.stubGlobal("navigator", {});
        const execCommand = vi.fn().mockReturnValue(true);
        const { document, created } = fakeDocument(execCommand);
        vi.stubGlobal("document", document);

        await expect(copyText("hello")).resolves.toBe(true);
        expect(execCommand).toHaveBeenCalledWith("copy");
        expect(created).toHaveLength(1);
        expect(created[0].value).toBe("hello");
        // The textarea is scaffolding, and a page that keeps one per copy is a leak.
        expect(created[0].removed).toBe(true);
    });

    it("answers false rather than throwing when neither route exists", async () => {
        vi.stubGlobal("navigator", {});
        vi.stubGlobal("document", fakeDocument(undefined).document);

        await expect(copyText("hello")).resolves.toBe(false);
    });
});

describe("reading", () => {
    it("reports that it cannot read without a secure context", () => {
        vi.stubGlobal("navigator", {});
        expect(canReadClipboard()).toBe(false);
    });

    it("answers with nothing rather than throwing", async () => {
        vi.stubGlobal("navigator", {});
        await expect(readClipboardFlavours(["text/plain"])).resolves.toEqual({});
    });
});

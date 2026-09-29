// @vitest-environment jsdom
import { mayGrow, pendingIn, settle } from "../src/lib/settle.js";
import { describe, expect, it, vi } from "vitest";

/**
 * What keeps a new message hidden (ADR 0179). jsdom lays nothing out, so heights are all zero and
 * what is under test is the evidence: what counts as still loading, and that the wait is bounded.
 */

function row(html: string): HTMLElement {
    const element = document.createElement("article");
    element.innerHTML = html;
    document.body.append(element);
    return element;
}

describe("pending work in a message", () => {
    it("is nothing for a line of text", () => {
        const text = row("<p>hello</p>");
        expect(pendingIn(text)).toBe(false);
        expect(mayGrow(text)).toBe(false);
    });

    it("is a body still asking what it carried", () => {
        const body = row('<div data-chat-pending=""></div>');
        expect(pendingIn(body)).toBe(true);
        expect(mayGrow(body)).toBe(true);
    });

    it("is an embed host nothing has been mounted into, and stops once something is", () => {
        const embed = row('<div class="note-embed"><div class="note-embed-host"></div></div>');
        const host = embed.querySelector<HTMLElement>(".note-embed-host")!;
        expect(pendingIn(embed)).toBe(true);
        const root = host.attachShadow({ mode: "open" });
        root.innerHTML =
            '<div class="note-embedded-root"><p class="note-embedded-message select-none">Loading…</p></div>';
        expect(pendingIn(embed)).toBe(true);
        root.innerHTML = '<div class="note-embedded-root"><p>drawn</p></div>';
        expect(pendingIn(embed)).toBe(false);
    });

    it("looks inside nested shadow roots", () => {
        const embed = row('<div class="note-embed"><div class="note-embed-host"></div></div>');
        const root = embed.querySelector<HTMLElement>(".note-embed-host")!.attachShadow({ mode: "open" });
        root.innerHTML = "<div><span></span></div>";
        const inner = root.querySelector("span")!.attachShadow({ mode: "open" });
        inner.innerHTML = '<div data-slot="skeleton"></div>';
        expect(pendingIn(embed)).toBe(true);
    });
});

describe("settling", () => {
    it("lets go of text at once", async () => {
        const text = row("<p>hello</p>");
        const started = performance.now();
        await settle(() => [text], { cap: 2000 });
        expect(performance.now() - started).toBeLessThan(500);
    });

    it("shows a picture that has loaded after one look, without waiting for stillness", async () => {
        // No `src`, so jsdom calls it complete: a picture that has arrived and has its shape.
        const picture = row('<img data-slot="chat-image">');
        expect(pendingIn(picture)).toBe(false);
        const started = performance.now();
        await settle(() => [picture], { quiet: 1000, interval: 20, cap: 5000 });
        expect(performance.now() - started).toBeLessThan(500);
    });

    it("still waits for stillness around an embed, whose plugin says nothing while it grows", async () => {
        const embed = row('<div class="note-embed"><div class="note-embed-host"></div></div>');
        embed.querySelector<HTMLElement>(".note-embed-host")!.attachShadow({ mode: "open" }).innerHTML = "<p>drawn</p>";
        expect(pendingIn(embed)).toBe(false);
        const started = performance.now();
        await settle(() => [embed], { quiet: 300, interval: 20, cap: 5000 });
        expect(performance.now() - started).toBeGreaterThanOrEqual(290);
    });

    it("gives up at the cap on something that never finishes", async () => {
        const stuck = row('<div data-chat-pending=""></div>');
        const started = performance.now();
        await settle(() => [stuck], { cap: 300, interval: 20 });
        const took = performance.now() - started;
        expect(took).toBeGreaterThanOrEqual(290);
        expect(took).toBeLessThan(1500);
    });
});

/**
 * A window that is hidden, minimised, occluded or headless runs no frame loop, so the frame this
 * asks for at the start is never given. Awaited bare it is the one way out of `settle` the cap does
 * not govern, and every row of the transcript stays `invisible` for as long as the room is open.
 */
describe("a window that is given no frames", () => {
    it("shows its messages anyway", async () => {
        const frames = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(() => 0);
        try {
            const text = row("<p>hello</p>");
            const raced = await Promise.race([
                settle(() => [text], { cap: 2000, interval: 20 }).then(() => "shown"),
                new Promise((resolve) => setTimeout(() => resolve("hidden for ever"), 1500))
            ]);
            expect(raced).toBe("shown");
        } finally {
            frames.mockRestore();
        }
    });

    it("still gives up at the cap on something that never finishes", async () => {
        const frames = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(() => 0);
        try {
            const stuck = row('<div data-chat-pending=""></div>');
            const started = performance.now();
            await settle(() => [stuck], { cap: 400, interval: 20 });
            expect(performance.now() - started).toBeLessThan(1500);
        } finally {
            frames.mockRestore();
        }
    });
});

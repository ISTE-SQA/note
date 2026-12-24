// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * How much of the top edge the window's buttons take (ADR 0002).
 *
 * The measurement is the interesting part: `windowControlsOverlay` reports the rectangle the *page*
 * owns, so what the buttons take has to be worked out from what is left — and which side they are on
 * falls out of the same arithmetic, which is what lets one code path serve Windows and macOS.
 */

interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

function withOverlay(rect: Rect, visible = true): () => void {
    const listeners: (() => void)[] = [];
    (navigator as unknown as { windowControlsOverlay: unknown }).windowControlsOverlay = {
        visible,
        getTitlebarAreaRect: () => rect,
        addEventListener: (_type: string, listener: () => void) => listeners.push(listener)
    };
    return () => listeners.forEach((listener) => listener());
}

beforeEach(() => {
    vi.resetModules();
    delete (globalThis as { note?: unknown }).note;
    delete (navigator as unknown as { windowControlsOverlay?: unknown }).windowControlsOverlay;
    document.documentElement.removeAttribute("style");
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
});

describe("the window controls inset", () => {
    it("is nothing in a browser, and says so in the custom properties", async () => {
        const module = await import("@/lib/window-controls");
        module.startWindowControls();

        expect(module.isDesktop.value).toBe(false);
        expect(module.controlsInset.value.width).toBe(0);
    });

    it("measures buttons on the right from what is left of the window", async () => {
        (globalThis as { note?: unknown }).note = { desktop: true };
        withOverlay({ x: 0, y: 0, width: 1062, height: 40 });

        const module = await import("@/lib/window-controls");
        module.startWindowControls();

        expect(module.controlsInset.value).toEqual({ side: "right", width: 138, height: 40 });
        expect(document.documentElement.style.getPropertyValue("--note-controls-right")).toBe("138px");
        expect(document.documentElement.style.getPropertyValue("--note-controls-left")).toBe("0px");
    });

    it("measures buttons on the left the same way", async () => {
        (globalThis as { note?: unknown }).note = { desktop: true };
        withOverlay({ x: 84, y: 0, width: 1116, height: 40 });

        const module = await import("@/lib/window-controls");
        module.startWindowControls();

        expect(module.controlsInset.value).toEqual({ side: "left", width: 84, height: 40 });
        expect(document.documentElement.style.getPropertyValue("--note-controls-left")).toBe("84px");
        expect(module.controlsOnLeft.value).toBe(true);
    });

    /** Maximising a window moves the buttons; the strip has to be told, or it pads the wrong amount. */
    it("re-measures when the window geometry changes", async () => {
        (globalThis as { note?: unknown }).note = { desktop: true };
        let rect: Rect = { x: 0, y: 0, width: 1062, height: 40 };
        const listeners: (() => void)[] = [];
        (navigator as unknown as { windowControlsOverlay: unknown }).windowControlsOverlay = {
            visible: true,
            getTitlebarAreaRect: () => rect,
            addEventListener: (_type: string, listener: () => void) => listeners.push(listener)
        };

        const module = await import("@/lib/window-controls");
        module.startWindowControls();
        expect(module.controlsInset.value.width).toBe(138);

        rect = { x: 0, y: 0, width: 1000, height: 40 };
        listeners.forEach((listener) => listener());
        expect(module.controlsInset.value.width).toBe(200);
    });

    it("falls back to the app's own answer where there is no overlay API", async () => {
        (globalThis as { note?: unknown }).note = {
            desktop: true,
            controlsRect: () => Promise.resolve({ side: "left" as const, width: 84, height: 40 })
        };

        const module = await import("@/lib/window-controls");
        module.startWindowControls();
        await Promise.resolve();
        await Promise.resolve();

        expect(module.controlsInset.value.side).toBe("left");
        expect(module.controlsInset.value.width).toBe(84);
    });

    it("takes nothing when the overlay is switched off, as in full screen", async () => {
        (globalThis as { note?: unknown }).note = { desktop: true };
        withOverlay({ x: 0, y: 0, width: 1062, height: 40 }, false);

        const module = await import("@/lib/window-controls");
        module.startWindowControls();

        expect(module.controlsInset.value.width).toBe(0);
        expect(module.controlsOnLeft.value).toBe(false);
    });
});

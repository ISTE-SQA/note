// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { primeEmbed } from "../src/editor/embed-size.js";
import { EmbedWidget } from "../src/editor/widgets.js";

/**
 * A card the editor already knows the size and shape of (ADR 0227).
 *
 * A picture pasted into a page is drawn by a stand-in at its final size while it is stored; the card
 * that replaces it used to start as a grey bar a line tall at the width of the page — the shell had
 * not looked the shape up yet and the file's view had not mounted — and that was the middle of the
 * sizes the picture flickered through. `primeEmbed` hands the stand-in's measurements to the card.
 */

const id = "01a12345-0000-7000-8000-000000000001";

beforeAll(() => {
    // jsdom has neither; the card's watcher needs both and measures nothing here.
    globalThis.ResizeObserver ??= class {
        observe(): void {}
        disconnect(): void {}
        unobserve(): void {}
    } as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame ??= ((callback: FrameRequestCallback) =>
        setTimeout(() => callback(0), 0)) as unknown as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame ??= ((handle: number) => clearTimeout(handle)) as typeof cancelAnimationFrame;
});

let view: EditorView | undefined;

afterEach(() => {
    view?.destroy();
    view = undefined;
});

function card(containerId: string): { widget: EmbedWidget; host: HTMLElement } {
    view ??= new EditorView({ state: EditorState.create({ doc: "" }), parent: document.body });
    const widget = new EmbedWidget({ containerId, mode: "embed" }, () => Promise.resolve(() => undefined), true);
    const root = widget.toDOM(view);
    return { widget, host: root.querySelector<HTMLElement>(".cm-note-embed")! };
}

describe("a primed card", () => {
    it("holds the stand-in's height open and wears the picture's shape from its first frame", () => {
        primeEmbed(id, {
            block: 488,
            card: 472,
            shape: { chrome: "none", size: "natural", keepsAspect: true }
        });

        const { widget, host } = card(id);

        expect(widget.estimatedHeight).toBe(488);
        expect(host.style.minBlockSize).toBe("472px");
        expect(host.dataset.noteEmbedChrome).toBe("none");
        expect(host.dataset.noteEmbedSize).toBe("natural");
        expect(host.dataset.noteEmbedAspect).toBe("");
    });

    it("says the shape once: the shell's own answer is the truth after that", () => {
        const other = "01a12345-0000-7000-8000-000000000002";
        primeEmbed(other, { block: 100, card: 90, shape: { chrome: "none", size: "natural", keepsAspect: true } });
        card(other);

        const { host } = card(other);

        expect(host.dataset.noteEmbedChrome).toBeUndefined();
    });

    it("leaves a card nobody primed as it was", () => {
        const { widget, host } = card("01a12345-0000-7000-8000-000000000003");

        expect(widget.estimatedHeight).toBe(-1);
        expect(host.style.minBlockSize).toBe("");
        expect(host.dataset.noteEmbedChrome).toBeUndefined();
    });
});

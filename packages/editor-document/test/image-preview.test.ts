// @vitest-environment jsdom
import { renderBlocks } from "../src/render/nodes";
import { previewEventName, type PreviewEventDetail } from "../src/preview";
import type { Block } from "@note/editor-model";
import { createApp, h } from "vue";
import { afterEach, describe, expect, test } from "vitest";

/**
 * Clicking a picture in rendered markdown asks the shell to show it (`preview.ts`).
 *
 * The event is the contract, so this tests the event: that it is dispatched, that it **composes** —
 * without which it dies at the shadow boundary of whichever plugin is rendering, which is every one of
 * them — and that it carries the whole page's pictures with the clicked one's position in them, which
 * is what makes the arrow keys work in the viewer.
 */

const image = (src: string, alt: string, title?: string): Block => ({
    kind: "paragraph",
    children: [{ kind: "image", src, alt, title }]
});

let host: HTMLElement | undefined;

function render(blocks: Block[]): HTMLElement {
    host = document.createElement("div");
    document.body.append(host);
    createApp({ render: () => h("div", renderBlocks(blocks)) }).mount(host);
    return host;
}

afterEach(() => {
    host?.remove();
    host = undefined;
});

describe("a picture in rendered markdown", () => {
    test("asks the shell to show it, with every picture on the page beside it", () => {
        const root = render([image("one.png", "One"), image("two.png", "Two", "The second")]);
        const seen: PreviewEventDetail[] = [];
        document.addEventListener(previewEventName, (event) => {
            seen.push((event as CustomEvent<PreviewEventDetail>).detail);
        });

        const images = [...root.querySelectorAll("img")];
        expect(images).toHaveLength(2);
        images[1].click();

        expect(seen).toHaveLength(1);
        expect(seen[0].index).toBe(1);
        expect(seen[0].images.map((entry) => entry.src)).toEqual(["one.png", "two.png"]);
        // The caption falls back to the alt text: a markdown image usually has no title, and a viewer
        // with an empty bar over it looks like a viewer that failed to load something.
        expect(seen[0].images[1]).toMatchObject({ alt: "Two", caption: "The second" });
        expect(seen[0].images[0]).toMatchObject({ caption: "One" });
    });

    test("composes, or it would never leave the plugin it was drawn in", () => {
        const root = render([image("one.png", "One")]);
        let composed: boolean | undefined;
        document.addEventListener(previewEventName, (event) => {
            composed = event.composed;
        });
        root.querySelector("img")!.click();
        expect(composed, "a shadow root is between every one of these and the shell").toBe(true);
    });

    test("keeps each rendered page's pictures to itself", () => {
        const first = render([image("one.png", "One")]);
        const details: PreviewEventDetail[] = [];
        document.addEventListener(previewEventName, (event) => {
            details.push((event as CustomEvent<PreviewEventDetail>).detail);
        });
        first.querySelector("img")!.click();
        first.remove();

        const second = render([image("two.png", "Two"), image("three.png", "Three")]);
        second.querySelectorAll("img")[0].click();

        expect(details[0].images.map((entry) => entry.src)).toEqual(["one.png"]);
        expect(details[1].images.map((entry) => entry.src)).toEqual(["two.png", "three.png"]);
    });
});

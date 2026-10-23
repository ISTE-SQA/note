// @vitest-environment jsdom
import MarkdownView from "../src/render/MarkdownView.vue";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h } from "vue";

/**
 * A chat server's custom emoji in rendered markdown (`RenderOptions.customEmoji`): `:partyparrot:` is
 * not in the dialect's table, so the parser leaves it as text, and the host's resolver turns it into
 * the server's picture.
 */

const pictures: Record<string, string> = {
    partyparrot: "/api/blobs/b1/content?containerId=s1",
    birb: "/api/blobs/b1/content?containerId=s1"
};

function draw(source: string, withEmoji = true): HTMLElement {
    const host = document.createElement("div");
    document.body.append(host);
    const customEmoji = withEmoji ? (name: string) => pictures[name] : undefined;
    const mention = { name: (username: string) => (username === "anna" ? "Anna Berg" : undefined), open: () => {} };
    createApp({ render: () => h(MarkdownView, { source, customEmoji, mention }) }).mount(host);
    return host;
}

afterEach(() => {
    document.body.innerHTML = "";
});

describe("custom emoji in rendered markdown", () => {
    it("draws a known name as its picture, inline, with the shortcode as its text", () => {
        const host = draw("ship it :partyparrot: now");
        const image = host.querySelector<HTMLImageElement>("img.note-custom-emoji")!;
        expect(image.getAttribute("src")).toBe(pictures.partyparrot);
        expect(image.alt).toBe(":partyparrot:");
        expect(host.querySelector("p")?.textContent).toBe("ship it  now");
    });

    it("draws an alias, two in a row, and keeps mentions working around them", () => {
        const host = draw("@anna :birb::partyparrot:");
        expect(host.querySelectorAll("img.note-custom-emoji")).toHaveLength(2);
        expect(host.querySelector(".note-mention")?.textContent).toBe("Anna Berg");
    });

    it("leaves unknown names, times, standard emoji and code alone", () => {
        const host = draw("at 12:30:45 :nothere: :tada: `:partyparrot:`");
        expect(host.querySelectorAll("img")).toHaveLength(0);
        expect(host.querySelector(".note-emoji")?.textContent).toBe("🎉");
        expect(host.querySelector("code")?.textContent).toBe(":partyparrot:");
    });

    it("draws nothing as a picture when the host has no custom emoji", () => {
        expect(draw(":partyparrot:", false).querySelectorAll("img")).toHaveLength(0);
    });
});

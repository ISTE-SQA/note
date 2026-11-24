import { CompletionContext } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { emojiCompletions, hostEmoji } from "@note/editor-document";
import { noteMarkdownExtensions } from "@note/editor-model";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { customEmojiSet, indexCustomEmoji, readCustomEmoji, searchCustomEmoji } from "../src/lib/custom-emoji.js";

/**
 * A server's custom emoji as the browser reads them off the server container (`custom-emoji.ts`):
 * the list the mirror wrote, the search the picker and the composer use, and a picture per shortcode.
 */

function server(customEmoji: unknown): Container {
    return { id: "s1", type: "rocketchat-server", config: { customEmoji } } as unknown as Container;
}

const list = readCustomEmoji(
    server({
        shipit: { id: "e2", blobId: "b2", aliases: ["squirrel"], updatedAt: "" },
        partyparrot: { id: "e1", blobId: "b1", aliases: ["parrot", "party"], updatedAt: "" },
        broken: { id: "e3" },
        // An alias that is somebody else's name does not take it from them.
        party: { id: "e4", blobId: "b4", updatedAt: "" }
    })
);

describe("a server's custom emoji in the browser", () => {
    it("reads the mirrored list, sorted, and skips an entry with no picture", () => {
        expect(list.map((emoji) => emoji.name)).toEqual(["party", "partyparrot", "shipit"]);
        expect(readCustomEmoji(server(undefined))).toEqual([]);
        expect(readCustomEmoji(undefined)).toEqual([]);
    });

    it("finds one by name first, then by alias, then anywhere in either", () => {
        expect(searchCustomEmoji(list, "party").map((emoji) => emoji.name)).toEqual(["party", "partyparrot"]);
        expect(searchCustomEmoji(list, ":squ").map((emoji) => emoji.name)).toEqual(["shipit"]);
        expect(searchCustomEmoji(list, "rot").map((emoji) => emoji.name)).toEqual(["partyparrot"]);
        expect(searchCustomEmoji(list, "").length).toBe(3);
        expect(indexCustomEmoji(list).get("party")?.name).toBe("party");
    });

    it("gives a picture and the canonical name for a shortcode, by name or alias, with or without colons", () => {
        const set = customEmojiSet(list, (blobId) => `/api/blobs/${blobId}/content`);
        expect(set.url(":partyparrot:")).toBe("/api/blobs/b1/content");
        expect(set.url("parrot")).toBe("/api/blobs/b1/content");
        expect(set.canonical(":squirrel:")).toBe(":shipit:");
        expect(set.url(":thumbsup:")).toBeUndefined();
    });
});

describe("custom emoji in the composer's completion", () => {
    const language = markdown({ extensions: noteMarkdownExtensions });

    function offered(doc: string): string[] | null {
        const pictures = hostEmoji.of((query) =>
            searchCustomEmoji(list, query).map((emoji) => ({ name: emoji.name, src: "/p", aliases: emoji.aliases }))
        );
        const state = EditorState.create({ doc, extensions: [language, pictures] });
        const result = emojiCompletions(new CompletionContext(state, doc.length, false));
        // Only the server's own here; the standard ones a name also matches are `emoji.test.ts`'s.
        return result
            ? result.options.filter((option) => option.detail === "custom").map((option) => option.label)
            : null;
    }

    it("offers the server's emoji after a colon and two characters", () => {
        expect(offered("ship :sq")).toEqual([":shipit:"]);
        expect(offered(":par")).toEqual([":party:", ":partyparrot:"]);
        expect(offered(":squ")).toEqual([":shipit:"]);
    });

    it("stays shut for one character, after a word, and in code", () => {
        expect(offered(":p")).toBeNull();
        expect(offered("Note:pa")).toBeNull();
        expect(offered("`:par")).toBeNull();
    });
});

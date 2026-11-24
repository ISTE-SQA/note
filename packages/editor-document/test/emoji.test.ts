// @vitest-environment jsdom
import { trackFocus } from "../src/editor/active";
import { emojiCompletions, emojiOptionGlyph, hostEmoji } from "../src/editor/emoji-complete";
import { emojiUse } from "../src/emoji-usage";
import { livePreview } from "../src/editor/live-preview";
import { CompletionContext } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import { afterEach, describe, expect, it } from "vitest";

const language = markdown({ extensions: noteMarkdownExtensions });

/** What the menu offers with the caret at `pos` (the end, by default): where it replaces from, and the labels. */
function offered(doc: string, options: { pos?: number; explicit?: boolean; extensions?: Extension[] } = {}) {
    const state = EditorState.create({ doc, extensions: [language, ...(options.extensions ?? [])] });
    const result = emojiCompletions(new CompletionContext(state, options.pos ?? doc.length, options.explicit ?? false));
    return result
        ? { from: result.from, labels: result.options.map((option) => option.label), options: result.options }
        : null;
}

/** A chat server's custom emoji, as RocketChat's composer hands them over. */
const server = hostEmoji.of((query) =>
    [
        { name: "bigsmile", src: "/p/bigsmile", aliases: [] },
        { name: "smilecat", src: "/p/smilecat", aliases: ["grin"] }
    ].filter((emoji) => emoji.name.includes(query) || emoji.aliases.some((alias) => alias.startsWith(query)))
);

afterEach(() => {
    document.body.innerHTML = "";
    localStorage.clear();
});

describe("emoji completion", () => {
    it("offers shortcodes for a colon and two letters, replacing from the colon", () => {
        expect(offered("Shipped :tad")).toMatchObject({ from: 8, labels: expect.arrayContaining([":tada:"]) });
        expect(offered(":thumb")?.labels[0]).toBe(":thumbsup:");
        expect(offered("(:+1")?.labels[0]).toBe(":thumbsup:");
    });

    it("stays shut for a colon after a word, and for one letter unless asked", () => {
        expect(offered("Note:ta")).toBeNull();
        expect(offered("look :D")).toBeNull();
        expect(offered("a :t")).toBeNull();
        expect(offered("a :t", { explicit: true })).not.toBeNull();
    });

    it("stays shut in code", () => {
        const inline = "a `x :tad` b";
        expect(offered(inline, { pos: inline.indexOf("`", 3) })).toBeNull();
        expect(offered("```\n:tad")).toBeNull();
    });

    it("stays shut once the name is closed", () => {
        expect(offered("done :tada:")).toBeNull();
    });
});

describe("emoji completion's ranking", () => {
    it("puts a name starting with the query above a custom one merely containing it", () => {
        const labels = offered(":smi", { extensions: [server] })!.labels;
        expect(labels[0]).toBe(":smile:");
        expect(labels.indexOf(":smilecat:")).toBeLessThan(labels.indexOf(":bigsmile:"));
        expect(labels.indexOf(":smiley:")).toBeLessThan(labels.indexOf(":bigsmile:"));
    });

    it("puts the most used first among names starting with the query, from the record reactions share", () => {
        emojiUse.remember(":smirk:");
        emojiUse.remember("smirk");
        const labels = offered(":smi")!.labels;
        expect(labels[0]).toBe(":smirk:");
        expect(labels[1]).toBe(":smile:");
    });

    it("keeps use from lifting a weaker match over a prefix match", () => {
        emojiUse.remember("bigsmile");
        const labels = offered(":smi", { extensions: [server] })!.labels;
        expect(labels.indexOf(":smile:")).toBeLessThan(labels.indexOf(":bigsmile:"));
    });

    it("counts a pick as a use", () => {
        const view = new EditorView({
            state: EditorState.create({ doc: ":tad", extensions: [language] }),
            parent: document.body
        });
        const tada = offered(":tad")!.options.find((option) => option.label === ":tada:")!;
        (tada.apply as (view: EditorView, completion: typeof tada, from: number, to: number) => void)(view, tada, 0, 4);
        expect(view.state.doc.toString()).toBe(":tada:");
        expect(emojiUse.ranked()[0]).toBe("tada");
        view.destroy();
    });

    it("draws a custom emoji's picture beside its name", () => {
        const option = offered(":bigs", { extensions: [server] })!.options[0]!;
        const glyph = emojiOptionGlyph(option) as HTMLImageElement;
        expect(glyph.tagName).toBe("IMG");
        expect(glyph.getAttribute("src")).toBe("/p/bigsmile");
    });
});

describe("the shared emoji record", () => {
    it("starts from the reaction picker's scores and the phone panel's recent list", () => {
        localStorage.setItem("note.rocketchat.reactions", JSON.stringify({ ":thumbsup:": 3, ":tada:": 1 }));
        localStorage.setItem("note.keyboard.recent-emoji", JSON.stringify(["heart", "tada"]));
        expect(emojiUse.ranked()).toEqual(["thumbsup", "tada", "heart"]);
    });
});

describe("emoji in live preview", () => {
    it("draws the character over the shortcode and leaves the source alone", () => {
        const view = new EditorView({
            state: EditorState.create({ doc: "a :tada: b", extensions: [language, trackFocus(), livePreview()] }),
            parent: document.body
        });
        expect(view.dom.querySelector(".cm-note-emoji")?.textContent).toBe("🎉");
        expect(view.state.doc.toString()).toBe("a :tada: b");
        view.destroy();
    });

    it("draws nothing for a name that is not an emoji", () => {
        const view = new EditorView({
            state: EditorState.create({ doc: "a :nope: b", extensions: [language, trackFocus(), livePreview()] }),
            parent: document.body
        });
        expect(view.dom.querySelector(".cm-note-emoji")).toBeNull();
        view.destroy();
    });
});

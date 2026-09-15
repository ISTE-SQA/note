// @vitest-environment jsdom
import { trackFocus } from "../src/editor/active";
import { emojiCompletions } from "../src/editor/emoji-complete";
import { livePreview } from "../src/editor/live-preview";
import { CompletionContext } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import { afterEach, describe, expect, it } from "vitest";

const language = markdown({ extensions: noteMarkdownExtensions });

/** What the menu offers with the caret at `pos` (the end, by default): where it replaces from, and the labels. */
function offered(doc: string, options: { pos?: number; explicit?: boolean } = {}) {
    const state = EditorState.create({ doc, extensions: [language] });
    const result = emojiCompletions(new CompletionContext(state, options.pos ?? doc.length, options.explicit ?? false));
    return result ? { from: result.from, labels: result.options.map((option) => option.label) } : null;
}

afterEach(() => {
    document.body.innerHTML = "";
});

describe("emoji completion", () => {
    it("offers shortcodes for a colon and two letters, replacing from the colon", () => {
        expect(offered("Shipped :tad")).toEqual({ from: 8, labels: expect.arrayContaining([":tada:"]) });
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

// @vitest-environment jsdom
import { trackFocus } from "../src/editor/active";
import { livePreview } from "../src/editor/live-preview";
import { forceParsing } from "@codemirror/language";
import { markdown as markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Live preview follows the parser, not only the page.
 *
 * CodeMirror parses the first few thousand characters when a document opens and the rest in the
 * background. A checklist past that point was left as `- [x]` source on a page short enough that
 * nobody scrolled it, because the decorations were rebuilt on a new viewport and never on a new tree
 * (reported 2026-10-05). `forceParsing` stands in for the background worker: it finishes the parse
 * and dispatches it as a transaction that changes nothing but the tree, which is what the worker does.
 */

const prose = Array.from({ length: 8 }, (_, i) => `Paragraph ${i} ` + "lorem ipsum dolor sit amet ".repeat(20));
const doc = `# Open items\n\n${prose.join("\n\n")}\n\n## Packen\n${Array.from({ length: 20 }, (_, i) => `- [x] Item ${i}`).join("\n")}\n`;

afterEach(() => {
    document.body.innerHTML = "";
});

describe("a checklist the first parse did not reach", () => {
    it("is drawn as boxes once the parser gets there", () => {
        const view = new EditorView({
            state: EditorState.create({
                doc,
                extensions: [markdownLanguage({ extensions: noteMarkdownExtensions }), trackFocus(), livePreview()]
            }),
            parent: document.body
        });
        // Counted over the lines CodeMirror drew, which in jsdom is not necessarily all twenty: what
        // matters is that no item it drew is left as source.
        const items = (): { boxes: number; source: number } => ({
            boxes: view.dom.querySelectorAll("input.cm-note-task").length,
            source: [...view.dom.querySelectorAll(".cm-line")].filter((line) => line.textContent?.includes("[x]"))
                .length
        });
        const before = items();
        forceParsing(view, view.state.doc.length, 5000);
        const after = items();
        view.destroy();

        // The premise, so the test cannot pass by the parse happening to reach the list on its own.
        expect(before.source).toBeGreaterThan(0);
        expect(after.source).toBe(0);
        expect(after.boxes).toBe(before.boxes + before.source);
    });
});

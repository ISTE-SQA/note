// @vitest-environment jsdom
import { trackFocus } from "../src/editor/active";
import { livePreview } from "../src/editor/live-preview";
import { isRule } from "../src/editor/rule-nav";
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The half of the divider's arrow stop that can be tested without pixels.
 *
 * Whether ↑/↓ *land* on the line is geometry — CodeMirror moves the caret by coordinates, and jsdom
 * measures everything as zero — so that is checked in a browser. What decides whether the stop is
 * offered at all is this predicate, and it has one trap in it worth pinning down.
 */

const language = markdown({ extensions: noteMarkdownExtensions });

/**
 * A state whose syntax tree is finished. `EditorState.create` parses only for a short time budget, and
 * the file's first parse — cold, on a loaded machine — can run out of it before line 3, leaving a
 * tree that says nothing is a rule. A live editor keeps parsing in the background; a bare state does
 * not, so the parse is finished here and carried into the state by an empty transaction.
 */
function parse(doc: string): EditorState {
    const state = EditorState.create({ doc, extensions: [language] });
    ensureSyntaxTree(state, state.doc.length, 10_000);
    const parsed = state.update({}).state;
    expect(syntaxTreeAvailable(parsed)).toBe(true);
    return parsed;
}

/** Whether the divider is standing in for its line, which is what makes the stop necessary. */
function drawsRule(doc: string): boolean {
    const view = new EditorView({
        state: EditorState.create({ doc, extensions: [language, trackFocus(), livePreview()] }),
        parent: document.body
    });
    const drawn = view.dom.querySelectorAll(".cm-note-rule").length;
    view.destroy();
    return drawn === 1;
}

afterEach(() => {
    document.body.innerHTML = "";
});

describe("what counts as a divider", () => {
    it("is a rule on a line of its own, however it is written", () => {
        for (const mark of ["---", "***", "___", "- - -"]) {
            const state = parse(`above\n\n${mark}\n\nbelow\n`);
            expect(isRule(state, state.doc.line(3).from)).toBe(true);
        }
    });

    it("is not `---` directly under a paragraph, which is a heading's underline", () => {
        // The reason this asks the parser rather than matching the line: stopping here would be
        // stopping on the second half of "above", drawn as a heading and not as a rule.
        const state = parse("above\n---\nbelow\n");
        expect(isRule(state, state.doc.line(2).from)).toBe(false);
    });

    it("is not a line that merely starts with dashes", () => {
        const state = parse("above\n\n-- not a rule\n\nbelow\n");
        expect(isRule(state, state.doc.line(3).from)).toBe(false);
    });
});

describe("why the stop is needed at all", () => {
    it("draws the divider as a block widget, so there is no text on the line to aim at", () => {
        expect(drawsRule("above\n\n---\n\nbelow\n")).toBe(true);
    });

    it("draws nothing for the heading underline, which is ordinary text", () => {
        expect(drawsRule("above\n---\nbelow\n")).toBe(false);
    });
});

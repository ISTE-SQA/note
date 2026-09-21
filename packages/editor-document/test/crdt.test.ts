// @vitest-environment jsdom
import { CONTENT, documentText } from "../src/editor/collab";
import { loroCollab } from "../src/editor/crdt";
import { EditorView } from "@codemirror/view";
import { LoroDoc } from "loro-crdt";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Undo over the CRDT, and where it leaves the caret.
 *
 * A view rather than a bare state, because the binding is a `ViewPlugin` and the whole question is
 * what one transaction carries. jsdom measures nothing, and nothing here asks it to: the assertions
 * are the document's text, the CRDT's text, and the selection — the three things that were wrong.
 */

const MERGE = { mergeInterval: 0 };

let view: EditorView | undefined;

function open(text: string): { view: EditorView; doc: LoroDoc } {
    const doc = new LoroDoc();
    doc.getText(CONTENT).insert(0, text);
    doc.commit();
    view?.destroy();
    view = new EditorView({ doc: text, extensions: [loroCollab(doc, documentText, MERGE)] });
    return { view, doc };
}

/** Both halves have to agree; a test that only reads the view would pass with a divorced CRDT. */
function textOf(view: EditorView, doc: LoroDoc): string {
    expect(doc.getText(CONTENT).toString()).toBe(view.state.doc.toString());
    return view.state.doc.toString();
}

afterEach(() => {
    view?.destroy();
    view = undefined;
});

describe("undo over a Loro document", () => {
    it("takes back an insertion and puts the caret where it started", () => {
        const { view, doc } = open("one two three");
        view.dispatch({ selection: { anchor: 7 } });
        view.dispatch({ changes: { from: 7, insert: " and a half" }, selection: { anchor: 18 } });
        expect(textOf(view, doc)).toBe("one two and a half three");

        undo(view);
        expect(textOf(view, doc)).toBe("one two three");
        expect(view.state.selection.main).toMatchObject({ anchor: 7, head: 7 });
    });

    it("redoes with Ctrl-Shift-Z as well as Ctrl-Y", () => {
        const { view, doc } = open("one two three");
        view.dispatch({ changes: { from: 7, insert: " and a half" } });
        undo(view);
        expect(textOf(view, doc)).toBe("one two three");

        redoShifted(view);
        expect(textOf(view, doc)).toBe("one two and a half three");
    });

    it("redoes it and puts the caret after what came back", () => {
        const { view, doc } = open("one two three");
        view.dispatch({ selection: { anchor: 7 } });
        view.dispatch({ changes: { from: 7, insert: " and a half" }, selection: { anchor: 18 } });
        undo(view);

        redo(view);
        expect(textOf(view, doc)).toBe("one two and a half three");
        expect(view.state.selection.main).toMatchObject({ anchor: 18, head: 18 });
    });

    it("puts back a deleted selection, selected", () => {
        const { view, doc } = open("one two three");
        view.dispatch({ selection: { anchor: 4, head: 7 } });
        view.dispatch({ changes: { from: 4, to: 7 }, selection: { anchor: 4 } });
        expect(textOf(view, doc)).toBe("one  three");

        undo(view);
        expect(textOf(view, doc)).toBe("one two three");
        expect(view.state.selection.main).toMatchObject({ anchor: 4, head: 7 });
    });

    it("steps back through several edits, one at a time", () => {
        const { view, doc } = open("");
        view.dispatch({ changes: { from: 0, insert: "first" }, selection: { anchor: 5 } });
        view.dispatch({ changes: { from: 5, insert: " second" }, selection: { anchor: 12 } });
        view.dispatch({ changes: { from: 12, insert: " third" }, selection: { anchor: 18 } });

        undo(view);
        expect(textOf(view, doc)).toBe("first second");
        undo(view);
        expect(textOf(view, doc)).toBe("first");
        undo(view);
        expect(textOf(view, doc)).toBe("");
        // And nothing left to take back: the empty document is where it started.
        undo(view);
        expect(textOf(view, doc)).toBe("");
    });

    it("leaves somebody else's paragraph alone", () => {
        const { view, doc } = open("mine\n");
        view.dispatch({ changes: { from: 5, insert: "and more of mine\n" }, selection: { anchor: 22 } });

        // A colleague, arriving over the socket.
        const other = new LoroDoc();
        other.import(doc.export({ mode: "snapshot" }));
        other.getText(CONTENT).insert(other.getText(CONTENT).length, "theirs\n");
        other.commit();
        doc.import(other.export({ mode: "update" }));

        expect(textOf(view, doc)).toBe("mine\nand more of mine\ntheirs\n");
        undo(view);
        expect(textOf(view, doc)).toBe("mine\ntheirs\n");
    });

    it("carries a remote edit into the view without writing it back", () => {
        const { view, doc } = open("hello");
        const other = new LoroDoc();
        other.import(doc.export({ mode: "snapshot" }));
        other.getText(CONTENT).insert(5, " world");
        other.commit();
        doc.import(other.export({ mode: "update" }));

        expect(textOf(view, doc)).toBe("hello world");
        // Written back once, it would be "hello world world".
        expect(doc.getText(CONTENT).toString()).toBe("hello world");
    });
});

/**
 * What may be merged into one step, **at the interval the product runs with**.
 *
 * Every test above passes `mergeInterval: 0`, which switches merging off — and merging is where this
 * was wrong. Loro merges by the clock alone, so a picture removed from its menu within a second of
 * being written was folded into the step that wrote it: one Ctrl-Z took back "insert, then delete",
 * whose net is a newline, and the picture never came back. Found as an end-to-end test that failed one
 * run in four under load. Nothing here waits, so everything below lands inside the one second.
 */
describe("what one undo step holds", () => {
    function openMerging(text: string): { view: EditorView; doc: LoroDoc } {
        const doc = new LoroDoc();
        doc.getText(CONTENT).insert(0, text);
        doc.commit();
        view?.destroy();
        view = new EditorView({ doc: text, extensions: [loroCollab(doc, documentText, { mergeInterval: 1000 })] });
        return { view, doc };
    }

    it("takes back a removal on its own, however soon it follows what it removed", () => {
        const { view, doc } = openMerging("Here:\n");
        // What a paste writes, and what the menu's Remove takes out: neither carries a typing event.
        view.dispatch({ changes: { from: 6, insert: "\n!embed[picture]\n" } });
        view.dispatch({ changes: { from: 7, to: 23 } });
        expect(textOf(view, doc)).toBe("Here:\n\n");

        undo(view);
        expect(textOf(view, doc)).toBe("Here:\n\n!embed[picture]\n");
    });

    it("still takes a typed word back in one step", () => {
        const { view, doc } = openMerging("");
        for (const [at, letter] of [..."word"].entries()) {
            view.dispatch({
                changes: { from: at, insert: letter },
                selection: { anchor: at + 1 },
                userEvent: "input.type"
            });
        }

        undo(view);
        expect(textOf(view, doc)).toBe("");
    });

    it("does not let the keystroke after a paste disappear into it", () => {
        const { view, doc } = openMerging("");
        view.dispatch({ changes: { from: 0, insert: "pasted" }, selection: { anchor: 6 }, userEvent: "input.paste" });
        view.dispatch({ changes: { from: 6, insert: "!" }, selection: { anchor: 7 }, userEvent: "input.type" });

        undo(view);
        expect(textOf(view, doc)).toBe("pasted");
    });
});

function undo(view: EditorView): void {
    press(view, "z");
}

function redo(view: EditorView): void {
    press(view, "y");
}

/**
 * The other redo, and the reason it is tested separately.
 *
 * `Ctrl-Shift-Z` reaches its binding the long way round, and every step of it can be got wrong by a
 * test. A real keyboard sends `key: "Z"` — capital, because shift is down. Nothing is bound to
 * `Ctrl-Z`, so CodeMirror falls back to `base[event.keyCode]`, the letter engraved on the key, and
 * looks up `Shift-Ctrl-z`, which is the redo binding. Hence both `key` and `keyCode` here.
 *
 * Two ways to synthesise it wrongly, and this project has now hit both:
 *
 * - **No `keyCode`.** The fallback has nothing to look up and the press matches nothing at all.
 * - **A lowercase `key`.** Then the *first* lookup strips Shift — CodeMirror does that for character
 *   keys — and finds `Ctrl-z`, so `Ctrl-Shift-Z` **undoes**. Playwright's `Control+Shift+z` sends
 *   exactly this; its `Control+Shift+Z` is the one that matches a keyboard.
 *
 * Both read as a broken redo binding in a browser probe, and the binding is fine. Measured
 * 2026-08-27.
 */
function redoShifted(view: EditorView): void {
    view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
            key: "Z",
            code: "KeyZ",
            keyCode: 90,
            ctrlKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true
        })
    );
}

/** The keymap is part of what is under test: nothing else reaches these commands. */
function press(view: EditorView, key: string): void {
    view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true })
    );
}

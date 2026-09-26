// @vitest-environment jsdom
import { CONTENT, documentText } from "../src/editor/collab";
import { loroCollab } from "../src/editor/crdt";
import { asIncoming } from "../src/editor/undo-scope";
import { EditorView } from "@codemirror/view";
import { LoroDoc, type LoroText } from "loro-crdt";
import { afterEach, describe, expect, it } from "vitest";

/**
 * **Taking back what the assistant wrote into a document you have open** (ADR 0084).
 *
 * Loro's own undo cannot do this one: an `UndoManager` is per peer and the assistant writes as the
 * server's peer, so its edit is somebody else's as far as that manager is concerned. The step is
 * therefore built out of what the arriving change said it did, put on the page's stack beside the
 * steps this peer typed, and run as an ordinary local edit.
 *
 * Two properties are what make it safe to put on a key, and every test here is about one of them:
 *
 * - **Only the assistant's, and only for this person.** An edit that arrives unmarked — a colleague
 *   typing, a mirror filling a message, another person's assistant — is not on the stack at all.
 * - **A step that no longer applies is refused, not forced.** It checks that what it is about to
 *   remove is still there, which is also what keeps a second window from taking the same sentence
 *   back twice.
 */

const MERGE = { mergeInterval: 0 };

const views: EditorView[] = [];

function page(): HTMLElement {
    const element = document.createElement("div");
    element.setAttribute("data-note-page", "");
    document.body.append(element);
    return element;
}

function open(doc: LoroDoc, host?: HTMLElement): EditorView {
    const parent = document.createElement("div");
    (host ?? page()).append(parent);
    const view = new EditorView({
        doc: documentText(doc).toString(),
        parent,
        extensions: [loroCollab(doc, documentText, MERGE)]
    });
    views.push(view);
    return view;
}

function made(text: string): LoroDoc {
    const doc = new LoroDoc();
    doc.getText(CONTENT).insert(0, text);
    doc.commit();
    return doc;
}

/** A write arriving over the socket, from another peer — the server's, where the assistant runs. */
function arrives(doc: LoroDoc, write: (text: LoroText) => void, as?: "assistant"): void {
    const other = new LoroDoc();
    other.import(doc.export({ mode: "snapshot" }));
    write(documentText(other));
    other.commit();
    const update = other.export({ mode: "update" });
    if (as === undefined) {
        doc.import(update);
        return;
    }
    // What the shell does around the import: the bytes cannot say whose behalf they were written on,
    // so the frame that carried them does.
    asIncoming(as, () => doc.import(update));
}

function type(view: EditorView, at: number, what: string): void {
    view.dispatch({ changes: { from: at, insert: what }, selection: { anchor: at + what.length } });
}

function press(view: EditorView, key: string): void {
    view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true })
    );
}

const undo = (view: EditorView): void => press(view, "z");
const redo = (view: EditorView): void => press(view, "y");

/** Both halves have to agree; a test that only read the view would pass with a divorced CRDT. */
function textOf(view: EditorView, doc: LoroDoc): string {
    expect(documentText(doc).toString()).toBe(view.state.doc.toString());
    return view.state.doc.toString();
}

afterEach(() => {
    for (const view of views.splice(0)) {
        view.destroy();
    }
    document.body.replaceChildren();
});

describe("an edit the assistant made in a document you are looking at", () => {
    it("goes back out with Ctrl-Z, and comes back with the redo", () => {
        const doc = made("A note.\n");
        const view = open(doc);
        arrives(doc, (text) => text.insert(text.length, "Written by the assistant.\n"), "assistant");
        expect(textOf(view, doc)).toBe("A note.\nWritten by the assistant.\n");

        undo(view);
        expect(textOf(view, doc)).toBe("A note.\n");

        redo(view);
        expect(textOf(view, doc)).toBe("A note.\nWritten by the assistant.\n");
    });

    it("puts back what it replaced, not merely what it added", () => {
        const doc = made("The old sentence.\n");
        const view = open(doc);
        arrives(
            doc,
            (text) => {
                text.delete(4, 12);
                text.insert(4, "new wording");
            },
            "assistant"
        );
        expect(textOf(view, doc)).toBe("The new wording.\n");

        undo(view);
        expect(textOf(view, doc)).toBe("The old sentence.\n");
    });

    /**
     * The step is made when the write lands and run when a key is pressed, and the document moves in
     * between. Anchored on a Loro cursor rather than an offset, which is what carries it over an edit
     * that arrived above it.
     */
    it("finds what it wrote again after somebody types above it", () => {
        const doc = made("A note.\n");
        const view = open(doc);
        arrives(doc, (text) => text.insert(text.length, "Assistant.\n"), "assistant");
        arrives(doc, (text) => text.insert(0, "A colleague's paragraph, first.\n"));
        expect(textOf(view, doc)).toBe("A colleague's paragraph, first.\nA note.\nAssistant.\n");

        undo(view);
        expect(textOf(view, doc)).toBe("A colleague's paragraph, first.\nA note.\n");
    });

    /** One order per page: the assistant's write is a step among the ones this peer typed. */
    it("takes the most recent thing back first, whoever did it", () => {
        const doc = made("");
        const view = open(doc);
        type(view, 0, "I typed this.\n");
        arrives(doc, (text) => text.insert(text.length, "The assistant typed this.\n"), "assistant");

        undo(view);
        expect(textOf(view, doc)).toBe("I typed this.\n");
        undo(view);
        expect(textOf(view, doc)).toBe("");
    });

    /**
     * **The guard, and the reason there is one.** An edit that arrives unmarked is somebody else's,
     * and Ctrl-Z reaching somebody else's typing is the one thing per-peer undo exists to prevent —
     * so the press takes back what this peer did and leaves the arriving paragraph alone.
     */
    it("leaves an edit that is not the assistant's alone", () => {
        const doc = made("");
        const view = open(doc);
        type(view, 0, "Mine.\n");
        arrives(doc, (text) => text.insert(text.length, "A colleague's.\n"));
        expect(textOf(view, doc)).toBe("Mine.\nA colleague's.\n");

        undo(view);
        expect(textOf(view, doc)).toBe("A colleague's.\n");
    });

    /**
     * A refusal rather than a wrong edit: what the step would remove is not there any more, so the
     * press walks down to the step below — which is the same loop a stale hub goes through.
     */
    it("is walked past once what it wrote has gone another way", () => {
        const doc = made("");
        const view = open(doc);
        type(view, 0, "Mine.\n");
        arrives(doc, (text) => text.insert(text.length, "The assistant's.\n"), "assistant");

        // A colleague deletes the assistant's line — or a second window took it back first.
        arrives(doc, (text) => text.delete(6, 17));
        expect(textOf(view, doc)).toBe("Mine.\n");

        undo(view);
        expect(textOf(view, doc)).toBe("");
    });

    /** No page, no stack to put it on: a composer, an editor in a test. Nothing changes for those. */
    it("is not offered in an editor that is not on a page", () => {
        const doc = made("");
        const parent = document.createElement("div");
        document.body.append(parent);
        const view = new EditorView({
            doc: "",
            parent,
            extensions: [loroCollab(doc, documentText, MERGE)]
        });
        views.push(view);

        type(view, 0, "Mine.\n");
        arrives(doc, (text) => text.insert(text.length, "The assistant's.\n"), "assistant");

        undo(view);
        expect(textOf(view, doc)).toBe("The assistant's.\n");
    });
});

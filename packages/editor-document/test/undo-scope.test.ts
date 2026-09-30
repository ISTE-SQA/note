// @vitest-environment jsdom
import { CONTENT, documentText } from "../src/editor/collab";
import { amendsStep, loroCollab } from "../src/editor/crdt";
import { EditorView } from "@codemirror/view";
import type { LoroText } from "loro-crdt";
import { LoroDoc } from "loro-crdt";
import { afterEach, describe, expect, it } from "vitest";

/**
 * One undo stack per page, across every document on it (ADR 0084).
 *
 * The two things this is about cannot be seen with one editor over one document, which is every test
 * in `crdt.test.ts`: that a table's cells are a dozen editors over **one** document, and that a page
 * and a table on it are **two** documents that undo in one order.
 *
 * The page is a `data-note-page` element with the editors inside it, which is exactly what the shell
 * marks and what `pageRootOf` climbs to. jsdom has no shadow boundary here and does not need one —
 * the climb crosses shadow roots by their hosts, and an ordinary parent chain is the same walk with
 * fewer steps.
 */

const MERGE = { mergeInterval: 0 };

const views: EditorView[] = [];

/** An editor over `text` in `doc`, drawn inside `page` — or nowhere, which means "not on a page". */
function open(doc: LoroDoc, text: (doc: LoroDoc) => LoroText, page?: HTMLElement): EditorView {
    const parent = document.createElement("div");
    (page ?? document.body).append(parent);
    const view = new EditorView({
        doc: text(doc).toString(),
        parent,
        extensions: [loroCollab(doc, text, MERGE)]
    });
    views.push(view);
    return view;
}

/** A page, as the shell marks one: the container it is drawing, and the mark that it is a page. */
function page(container?: string): HTMLElement {
    const element = document.createElement("div");
    element.setAttribute("data-note-page", "");
    if (container !== undefined) {
        element.setAttribute("data-note-container", container);
    }
    document.body.append(element);
    return element;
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

/** A document with one text container, standing in for a page's content or a table's cell. */
function made(text: string): LoroDoc {
    const doc = new LoroDoc();
    doc.getText(CONTENT).insert(0, text);
    doc.commit();
    return doc;
}

afterEach(() => {
    for (const view of views.splice(0)) {
        view.destroy();
    }
    document.body.replaceChildren();
});

describe("two editors over one document", () => {
    /**
     * The latent bug ADR 0084 names: every cell editor used to build an `UndoManager` of its own over
     * the *table's* document, and each recorded every local operation on it. Undoing twice in the
     * second editor took back its own edit and then the first editor's, because the second manager had
     * been recording both.
     */
    it("undo once, and the other editor's edit is not taken back too", () => {
        const doc = made("");
        const first = open(doc, documentText);
        const second = open(doc, documentText);

        type(first, 0, "one");
        type(second, 3, " two");
        expect(documentText(doc).toString()).toBe("one two");

        // Pressed in the **first** editor, which is the half that discriminates. One manager holds
        // one order of steps, so this takes back the last one — the second editor's — wherever it was
        // typed. A manager per editor gave the first one a private history containing only "one", and
        // undoing there took back a word from the middle of somebody else's sentence.
        undo(first);
        expect(documentText(doc).toString()).toBe("one");

        undo(second);
        expect(documentText(doc).toString()).toBe("");
        undo(second);
        expect(documentText(doc).toString()).toBe("");
    });

    it("undoes from either editor, because the history is the document's", () => {
        const doc = made("");
        const first = open(doc, documentText);
        const second = open(doc, documentText);

        type(first, 0, "written here");
        undo(second);
        expect(documentText(doc).toString()).toBe("");

        redo(first);
        expect(documentText(doc).toString()).toBe("written here");
    });
});

describe("one page, two documents", () => {
    /** The reported bug: a page and a table on it did not share a stack. */
    it("takes back the last thing typed on the page, whichever document it was in", () => {
        const host = page();
        const prose = made("");
        const cell = made("");
        const proseView = open(prose, documentText, host);
        const cellView = open(cell, documentText, host);

        type(proseView, 0, "a paragraph");
        type(cellView, 0, "a cell");

        // Pressed in the prose, and the last step was in the cell: it is the cell's that goes.
        undo(proseView);
        expect(documentText(cell).toString()).toBe("");
        expect(documentText(prose).toString()).toBe("a paragraph");

        // And then the prose's, from the same key in the same editor.
        undo(proseView);
        expect(documentText(prose).toString()).toBe("");
    });

    it("folds an amendment into the step before it without adding one to the page", async () => {
        const host = page();
        const prose = made("");
        const cell = made("");
        const proseView = open(prose, documentText, host);
        const cellView = open(cell, documentText, host);

        type(proseView, 0, "a paragraph");
        type(cellView, 0, "a cell");
        type(proseView, 11, " | pipes |");
        // What the table importer dispatches once the server has made the table, a while later.
        await new Promise((resolve) => setTimeout(resolve, 5));
        proseView.dispatch({ changes: { from: 11, to: 21, insert: " [table]" }, annotations: amendsStep.of(true) });

        // The paste and what became of it go together, and the next Ctrl-Z is the cell's: a step noted
        // for the amendment would have reached into the prose again and taken "a paragraph".
        undo(proseView);
        expect(documentText(prose).toString()).toBe("a paragraph");
        undo(proseView);
        expect(documentText(cell).toString()).toBe("");
        expect(documentText(prose).toString()).toBe("a paragraph");

        redo(proseView);
        redo(proseView);
        expect(documentText(prose).toString()).toBe("a paragraph [table]");
    });

    it("redoes back up the same order", () => {
        const host = page();
        const prose = made("");
        const cell = made("");
        const proseView = open(prose, documentText, host);
        const cellView = open(cell, documentText, host);

        type(proseView, 0, "a paragraph");
        type(cellView, 0, "a cell");
        undo(cellView);
        undo(cellView);
        expect([documentText(prose).toString(), documentText(cell).toString()]).toEqual(["", ""]);

        redo(proseView);
        expect(documentText(prose).toString()).toBe("a paragraph");
        redo(proseView);
        expect(documentText(cell).toString()).toBe("a cell");
    });

    it("does not reach into a document that is a page of its own", () => {
        const host = page();
        const prose = made("");
        const proseView = open(prose, documentText, host);

        // An embedded document: the shell marks it `data-note-page` because it is not a block, so the
        // climb from the editor inside it stops there instead of reaching the page around it.
        const embedded = document.createElement("div");
        embedded.setAttribute("data-note-page", "");
        host.append(embedded);
        const inner = made("");
        const innerView = open(inner, documentText, embedded);

        type(proseView, 0, "a paragraph");
        type(innerView, 0, "an embedded document");

        undo(proseView);
        expect(documentText(prose).toString()).toBe("");
        expect(documentText(inner).toString()).toBe("an embedded document");

        undo(innerView);
        expect(documentText(inner).toString()).toBe("");
    });

    it("keeps one stack per page, so two pages do not undo each other", () => {
        const first = page();
        const second = page();
        const one = made("");
        const two = made("");
        const oneView = open(one, documentText, first);
        const twoView = open(two, documentText, second);

        type(oneView, 0, "first page");
        type(twoView, 0, "second page");

        undo(oneView);
        expect(documentText(one).toString()).toBe("");
        expect(documentText(two).toString()).toBe("second page");
    });

    it("carries on down the stack when a document's editors have gone", () => {
        const host = page();
        const prose = made("");
        const cell = made("");
        const proseView = open(prose, documentText, host);
        const cellView = open(cell, documentText, host);

        type(proseView, 0, "a paragraph");
        type(cellView, 0, "a cell");

        // The table was scrolled out of the page, or the embed removed: its editors are gone and the
        // top of the stack names a document nothing can show. The prose's step is still reachable.
        cellView.destroy();
        views.splice(views.indexOf(cellView), 1);

        undo(proseView);
        expect(documentText(prose).toString()).toBe("");
    });
});

/**
 * **The order belongs to the page, not to the element drawing it** (ADR 0084).
 *
 * Anything that rebuilds a view starts a new element, and the scope used to be keyed by the element
 * alone — so opening the assistant beside a document, which puts the document in a column, left
 * everything typed before it unreachable by Ctrl-Z while the document's own manager still held every
 * step of it.
 */
describe("a page whose view is rebuilt", () => {
    /** The layout changed around it: same container, same document, a new host and a new editor. */
    function rebuild(host: HTMLElement, view: EditorView): void {
        view.destroy();
        views.splice(views.indexOf(view), 1);
        host.remove();
    }

    it("can still take back what was typed before the view was replaced", () => {
        const doc = made("");
        const host = page("container-1");
        const before = open(doc, documentText, host);
        type(before, 0, "typed before the layout changed");
        rebuild(host, before);

        const after = open(doc, documentText, page("container-1"));
        undo(after);
        expect(documentText(doc).toString()).toBe("");
    });

    it("keeps two pages apart, however often either is rebuilt", () => {
        const one = made("");
        const two = made("");
        const oneView = open(one, documentText, page("container-1"));
        const twoView = open(two, documentText, page("container-2"));
        type(oneView, 0, "first page");
        type(twoView, 0, "second page");

        undo(open(one, documentText, page("container-1")));
        expect(documentText(one).toString()).toBe("");
        expect(documentText(two).toString()).toBe("second page");
    });

    /** No container to be keyed by — a composer, an editor in a test — and the element is the key. */
    it("starts a new order for a page that is not a container", () => {
        const doc = made("");
        const host = page();
        const before = open(doc, documentText, host);
        type(before, 0, "typed before");
        rebuild(host, before);

        const after = open(doc, documentText, page());
        undo(after);
        expect(documentText(doc).toString()).toBe("typed before");
    });
});

describe("an editor that is not on a page", () => {
    it("keeps a stack of its own", () => {
        const composer = made("");
        const other = made("");
        const composerView = open(composer, documentText);
        const otherView = open(other, documentText);

        type(composerView, 0, "a draft");
        type(otherView, 0, "somewhere else");

        undo(composerView);
        expect(documentText(composer).toString()).toBe("");
        expect(documentText(other).toString()).toBe("somewhere else");
    });
});

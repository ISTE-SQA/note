// @vitest-environment jsdom
import { dropCaret, dropPointAt, hideDropCaret, showDropCaret } from "../src/editor/drop-caret";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The caret that says where a drop will land (`drop-caret.ts`).
 *
 * The bug it exists for cannot be reproduced here — it is a question about pixels, and jsdom has
 * none — so what is asserted is the part that is not: the position is never *nothing*, the bar is
 * drawn while a drag is over the editor and taken away when it goes, and a hop between two elements
 * inside the content is not "it went".
 */
/** One block embed, which is a whole card on screen and one line of source in here. */
const EMBED = "!embed[019ff718-3a5e-7524-b39a-4ff21aeeb9d8]{mode=embed}";

let view: EditorView | undefined;

afterEach(() => {
    view?.destroy();
    view = undefined;
    document.body.innerHTML = "";
});

function editor(doc: string): EditorView {
    view = new EditorView({ doc, extensions: [dropCaret()], parent: document.body });
    return view;
}

/**
 * What the shell's drags look like from in here: a pointer somewhere over the content.
 *
 * A `MouseEvent` rather than a `DragEvent`, which jsdom does not implement. Everything the caret
 * reads off one — where the pointer is, and what it is going to — is on this.
 */
function drag(type: string, over: Node, related?: Node | null): void {
    over.dispatchEvent(
        new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: 40,
            clientY: 20,
            relatedTarget: related ?? null
        })
    );
}

function caret(view: EditorView): Element | null {
    return view.scrollDOM.querySelector(".cm-dropCursor");
}

describe("the drop caret", () => {
    it("always has a position to draw at", () => {
        const view = editor("a line of text");
        // The precise `posAtCoords` answers null for a point with no text under it, which is what
        // made the caret vanish inside an empty box. This one is what every drop inserts at, so it
        // has to answer something for any point at all.
        expect(dropPointAt(view, { clientX: 400, clientY: 4000 })).toBeTypeOf("number");
        expect(dropPointAt(view, { clientX: 0, clientY: 0 })).toBeTypeOf("number");
    });

    it("is drawn while a drag is over the editor, and taken away when it ends", () => {
        const view = editor("");
        expect(caret(view)).toBeNull();

        drag("dragover", view.contentDOM);
        expect(caret(view)).not.toBeNull();

        drag("dragend", view.contentDOM);
        expect(caret(view)).toBeNull();
    });

    it("stays while the pointer moves from one element of the content to another", () => {
        // Empty, which is both the case this was reported about and the only one jsdom can measure:
        // it has no `getClientRects` on a text range, so anything that resolves *onto* a character
        // throws in here and nowhere else.
        const view = editor("");
        drag("dragover", view.contentDOM);
        const line = view.contentDOM.firstElementChild;
        expect(line).not.toBeNull();

        // `dragleave` fires for every hop inside the content. CodeMirror's own version clears on
        // those and redraws on the `dragover` that follows — a caret that blinks down the page.
        drag("dragleave", view.contentDOM, line);
        expect(caret(view)).not.toBeNull();

        drag("dragleave", view.contentDOM, document.body);
        expect(caret(view)).toBeNull();
    });

    /**
     * The two halves of the report on 2026-08-29 — a screenshot of a two-pixel bar down the side of a
     * card, with the drag long over. A card is one line of source drawn as a page-high object, so a
     * point anywhere on it resolves *inside* `!embed[…]`: the caret drawn there is as tall as the card,
     * and the drop taken there splices text into a uuid.
     */
    it("answers at the edge of a card, never inside its markup", () => {
        const view = editor(`${EMBED}\nA paragraph`);
        const card = view.state.doc.line(1);
        // `posAtCoords` is stubbed because jsdom has no `getClientRects` on a text range and throws
        // inside it. What is under test is what this file does with the answer, not how CodeMirror
        // arrives at one: a point anywhere on a card resolves to a position inside `!embed[…]`, and
        // text put *there* is text spliced into a uuid.
        view.posAtCoords = () => Math.round((card.from + card.to) / 2);
        const at = dropPointAt(view, { clientX: 4, clientY: 20 });
        expect([card.from, card.to]).toContain(at);

        showDropCaret(view, { clientX: 4, clientY: 20 });
        // Drawn, and the placement caps it at one line: a bar the height of the card is the bug.
        expect(caret(view)).not.toBeNull();
    });

    it("keeps the edge for a page that is one card and nothing else", () => {
        const view = editor(EMBED);
        const card = view.state.doc.line(1);
        view.posAtCoords = () => Math.round(card.to / 2);
        expect([card.from, card.to]).toContain(dropPointAt(view, { clientX: 4, clientY: 20 }));
    });

    it("comes down when the drag ends somewhere this editor never hears about", () => {
        const view = editor("a line of text");
        showDropCaret(view, { clientX: 4, clientY: 20 });
        expect(caret(view)).not.toBeNull();

        // A drag released on a card, in another editor or on the shell's pane: CodeMirror discards
        // the `drop` and the `dragend` before any observer of this editor's runs, and the bar used to
        // be left on screen for the rest of the session.
        drag("dragend", document.body);
        expect(caret(view)).toBeNull();
    });

    it("comes down when the drop itself lands somewhere else", () => {
        const view = editor("a line of text");
        showDropCaret(view, { clientX: 4, clientY: 20 });
        drag("drop", document.body);
        expect(caret(view)).toBeNull();
    });

    it("can be drawn and put away by a handler the editor never sees", () => {
        const view = editor("a line of text");
        // The margins either side of the text are `.cm-scroller`, and CodeMirror discards a
        // `dragover` there before any observer runs — so `marginDrop` and `marginText` say it here.
        showDropCaret(view, { clientX: 4, clientY: 20 });
        expect(caret(view)).not.toBeNull();

        hideDropCaret(view);
        expect(caret(view)).toBeNull();
    });
});

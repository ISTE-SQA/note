// @vitest-environment jsdom
import {
    blockEmbedLine,
    embedSelection,
    land,
    removeEmbed,
    selectEmbed,
    selectedEmbed
} from "../src/editor/embed-select";
import { sendOnEnter } from "../src/editor/submit";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The rule that a block embed is one object, and the state that remembers which one is selected.
 *
 * A view rather than a bare state, because the selection is a `StateField` driven by effects and the
 * functions that set it take a view. No layout is involved — jsdom measures everything as zero and
 * none of this asks — so what is under test is exactly what can be wrong here: which card the field
 * holds after an edit, a caret move, or a deletion.
 */

const ID = "019ff718-3a5e-7524-b39a-4ff21aeeb9d8";
const EMBED = `!embed[${ID}]{mode=embed}`;
const REFERENCE = `!embed[${ID}]{mode=link}`;

let view: EditorView | undefined;

function open(doc: string, extra: Extension[] = []): EditorView {
    view?.destroy();
    view = new EditorView({ state: EditorState.create({ doc, extensions: [embedSelection(), ...extra] }) });
    return view;
}

/**
 * A **composer**: the same editor with the extension that makes Enter send, in the order `setup.ts`
 * assembles them — this file's extensions first, the host's `extra` after.
 *
 * It is the arrangement the keymap has to survive rather than a detail of the test: `sendOnEnter`
 * binds Shift-Enter to a newline at the same precedence this file's keymap uses, so which of the two
 * answers a keystroke is decided by that order and by nothing else.
 */
function openComposer(doc: string): EditorView {
    return open(doc, [sendOnEnter(() => undefined)]);
}

afterEach(() => {
    view?.destroy();
    view = undefined;
});

/** A keystroke as the editor receives it, for the tests whose subject is the keymap. */
function press(view: EditorView, key: string, keyCode: number, shiftKey = false): void {
    view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key, keyCode, shiftKey, bubbles: true, cancelable: true })
    );
}

describe("what counts as a block embed", () => {
    const doc = EditorState.create({ doc: `${EMBED}\n${REFERENCE}\nsee ${EMBED} here\n\n` }).doc;

    it("is a line that is one embed and nothing else", () => {
        expect(blockEmbedLine(doc, 0)?.text).toBe(EMBED);
    });

    it("is not a reference, which is a badge inside a sentence", () => {
        expect(blockEmbedLine(doc, doc.line(2).from)).toBeNull();
    });

    it("is not a paragraph that merely mentions one", () => {
        expect(blockEmbedLine(doc, doc.line(3).from)).toBeNull();
    });

    it("is not an empty line, and not a position outside the document", () => {
        expect(blockEmbedLine(doc, doc.line(4).from)).toBeNull();
        expect(blockEmbedLine(doc, -1)).toBeNull();
        expect(blockEmbedLine(doc, 9999)).toBeNull();
    });
});

describe("selecting a card", () => {
    it("holds the card, and parks the caret on the line below it", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        expect(selectedEmbed(view.state)?.number).toBe(2);
        // Below it, because that position exists in the DOM and a position on the card's own line
        // does not — see the note at the top of `embed-select.ts`.
        expect(view.state.selection.main.head).toBe(line.to + 1);
    });

    it("parks above it when the card is the last line", () => {
        const view = open(`Above\n${EMBED}`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        expect(view.state.selection.main.head).toBe(line.from - 1);
    });

    it("parks on the card itself when the page is that card and nothing else", () => {
        const view = open(EMBED);
        const line = view.state.doc.line(1);
        selectEmbed(view, line);
        // There is no line below to park on and none above either, so the caret rests on the card —
        // and the field reads a caret there as this card being selected, which is what keeps the ring.
        expect(view.state.selection.main.head).toBe(line.from);
        expect(selectedEmbed(view.state)?.number).toBe(1);
    });

    it("stays selected when the DOM hands the caret back, having nowhere to put it", () => {
        const view = open(EMBED);
        selectEmbed(view, view.state.doc.line(1));
        // What CodeMirror's observer dispatches after the browser has resolved a selection it could
        // not place: a plain selection, at either end of the one line there is.
        view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length), userEvent: "select" });
        expect(selectedEmbed(view.state)?.number).toBe(1);
        view.dispatch({ selection: EditorSelection.cursor(0), userEvent: "select" });
        expect(selectedEmbed(view.state)?.number).toBe(1);
    });

    it("is selected by a click that lands on its line, which is what a click beside a card is", () => {
        const view = open(`Above\n${EMBED}`);
        const line = view.state.doc.line(2);
        expect(selectedEmbed(view.state)).toBeNull();
        view.dispatch({ selection: EditorSelection.cursor(line.to), userEvent: "select.pointer" });
        expect(selectedEmbed(view.state)?.number).toBe(2);
    });

    it("keeps the card it holds when a read-back lands on the one next door", () => {
        // Two cards and no text between them: the parked caret is on the neighbour's line, because
        // that is the nearest line there is, and a read-back must not hand the ring over.
        const view = open(`${EMBED}\n${EMBED}`);
        selectEmbed(view, view.state.doc.line(2));
        view.dispatch({ selection: EditorSelection.cursor(0), userEvent: "select" });
        expect(selectedEmbed(view.state)?.number).toBe(2);
        // A click on the first one is an instruction, and does hand it over.
        view.dispatch({ selection: EditorSelection.cursor(0), userEvent: "select.pointer" });
        expect(selectedEmbed(view.state)?.number).toBe(1);
    });

    it("is dropped by a selection this file did not make — a click, a command, the DOM", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        selectEmbed(view, view.state.doc.line(2));
        view.dispatch({ selection: EditorSelection.cursor(0), userEvent: "select" });
        expect(selectedEmbed(view.state)).toBeNull();
    });

    it("survives an edit above it, which moves the card", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        selectEmbed(view, view.state.doc.line(2));
        view.dispatch({ changes: { from: 0, insert: "New\n" } });
        expect(selectedEmbed(view.state)?.number).toBe(3);
        expect(selectedEmbed(view.state)?.text).toBe(EMBED);
    });

    it("is dropped when the card stops being one", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        view.dispatch({ changes: { from: line.from, to: line.to, insert: "just text" } });
        expect(selectedEmbed(view.state)).toBeNull();
    });
});

describe("landing on the line beyond a card", () => {
    it("selects that line when it is another card", () => {
        const view = open(`${EMBED}\n${EMBED}\nBelow`);
        expect(land(view, 2, "start")).toBe(true);
        expect(selectedEmbed(view.state)?.number).toBe(2);
    });

    it("puts the caret in ordinary text, and lets go of whatever was selected", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        selectEmbed(view, view.state.doc.line(2));
        expect(land(view, 3, "start")).toBe(true);
        expect(selectedEmbed(view.state)).toBeNull();
        expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from);
    });

    it("refuses a line outside the document, so the card stays selected", () => {
        const view = open(`Above\n${EMBED}`);
        selectEmbed(view, view.state.doc.line(2));
        expect(land(view, 3, "start")).toBe(false);
        expect(selectedEmbed(view.state)?.number).toBe(2);
    });
});

describe("Enter, with a card selected", () => {
    const pressEnter = (view: EditorView): void => press(view, "Enter", 13);

    it("opens a line under the card and puts the caret on it", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        pressEnter(view);
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\n\nBelow`);
        expect(view.state.selection.main.head).toBe(line.to + 1);
        expect(selectedEmbed(view.state)).toBeNull();
    });

    /**
     * The case the parked caret got backwards. With no line after it the caret sits at the *end of
     * the line before*, so the default keymap opened a line above the card.
     */
    it("opens it under the card even when the card is the last line", () => {
        const view = open(`Above\n${EMBED}`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        pressEnter(view);
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\n`);
        expect(view.state.selection.main.head).toBe(view.state.doc.length);
    });

    it("is the ordinary line break when no card is selected", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        view.dispatch({ selection: EditorSelection.cursor(5), userEvent: "select" });
        pressEnter(view);
        // Whatever the default keymap does with it, this file does not touch the document.
        expect(view.state.doc.toString()).toContain(`${EMBED}\nBelow`);
    });

    /**
     * **Shift-Enter is the same gesture** (reported 2026-09-04, of a chat message and of a page).
     *
     * It is the newline in a composer — Enter sends there — so a message that is one card and a
     * sentence about it is written with this key and no other. Unbound here, it went to whatever else
     * had it: `submit.ts` binds it to `insertNewlineAndIndent`, the default keymap binds it too, and
     * both act on the **parked** caret, which is the start of the card's own line when there is
     * nowhere else to park and the end of the line *above* when the card is last. So the line arrived
     * above the card in the first case and between the paragraph and the card in the second.
     */
    const pressShiftEnter = (view: EditorView): void => press(view, "Enter", 13, true);

    it("opens a line under the card for Shift-Enter too", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        pressShiftEnter(view);
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\n\nBelow`);
        expect(view.state.selection.main.head).toBe(line.to + 1);
        expect(selectedEmbed(view.state)).toBeNull();
    });

    it("wins over the composer's own Shift-Enter, which is a newline at the parked caret", () => {
        const view = openComposer(`Above\n${EMBED}`);
        selectEmbed(view, view.state.doc.line(2));
        pressShiftEnter(view);
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\n`);
    });

    /**
     * …and loses to the composer's **Enter**, which is the other half of the same arrangement.
     *
     * Reported 2026-09-16: "in RC, when I have an embed and press enter, it makes a newline instead of
     * sending it". Dropping a container into the message box leaves its card selected, and this
     * keymap's Return — bound so that the key means "carry on writing after the card" in a page —
     * took the keystroke in a composer too. So the one gesture that posts a message did not, and the
     * message sat in the box with a blank line under it.
     *
     * The two bindings now sit on either side of this one: Enter above it, Shift-Enter below.
     */
    it("loses to the composer's Enter, which sends the message", () => {
        let sent: string | undefined;
        const view = open(`Above\n${EMBED}`, [
            sendOnEnter((typed) => {
                sent = typed;
            })
        ]);
        selectEmbed(view, view.state.doc.line(2));

        press(view, "Enter", 13);

        expect(sent).toBe(`Above\n${EMBED}`);
        // Nothing opened under the card: the keystroke was the message going, not a line arriving.
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}`);
    });

    it("still opens a line under the card for Enter in a page, where there is nothing to send", () => {
        const view = open(`Above\n${EMBED}`);
        selectEmbed(view, view.state.doc.line(2));
        press(view, "Enter", 13);
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\n`);
    });

    it("opens it under a card that is the whole document, where the caret is parked on the card", () => {
        const view = open(EMBED);
        selectEmbed(view, view.state.doc.line(1));
        pressShiftEnter(view);
        expect(view.state.doc.toString()).toBe(`${EMBED}\n`);
        expect(view.state.selection.main.head).toBe(view.state.doc.length);
    });
});

describe("Backspace and Delete on a blank line beside a card", () => {
    const backspace = (view: EditorView): void => press(view, "Backspace", 8);
    const del = (view: EditorView): void => press(view, "Delete", 46);

    /** Where the caret is put, given a document and a line number. */
    function caretOn(doc: string, number: number): EditorView {
        const view = open(doc);
        view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(number).from), userEvent: "select" });
        return view;
    }

    it("takes the row and selects the card above it", () => {
        const view = caretOn(`Above\n${EMBED}\n\nBelow`, 3);
        backspace(view);
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\nBelow`);
        expect(selectedEmbed(view.state)?.number).toBe(2);
    });

    it("takes the row and selects the card below it", () => {
        const view = caretOn(`Above\n\n${EMBED}\nBelow`, 2);
        del(view);
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\nBelow`);
        expect(selectedEmbed(view.state)?.number).toBe(2);
    });

    it("leaves the caret where the card's selection parks it", () => {
        const view = caretOn(`Above\n\n${EMBED}\nBelow`, 2);
        del(view);
        expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from);
    });

    it("goes the way the key points when there is a card on both sides", () => {
        const view = caretOn(`${EMBED}\n\n${EMBED}`, 2);
        backspace(view);
        expect(view.state.doc.toString()).toBe(`${EMBED}\n${EMBED}`);
        expect(selectedEmbed(view.state)?.number).toBe(1);

        const forwards = caretOn(`${EMBED}\n\n${EMBED}`, 2);
        del(forwards);
        expect(forwards.state.doc.toString()).toBe(`${EMBED}\n${EMBED}`);
        expect(selectedEmbed(forwards.state)?.number).toBe(2);
    });

    /**
     * The two-step is what the blank line was getting in the way of, not something it replaced: on a
     * line with writing on it the first press still only selects.
     */
    it("still only selects when the line has something on it", () => {
        const view = caretOn(`${EMBED}\nBelow`, 2);
        backspace(view);
        expect(view.state.doc.toString()).toBe(`${EMBED}\nBelow`);
        expect(selectedEmbed(view.state)?.number).toBe(1);
    });

    it("is the ordinary deletion when the blank line has no card next to it", () => {
        const view = caretOn("Above\n\nBelow", 2);
        backspace(view);
        expect(selectedEmbed(view.state)).toBeNull();
    });
});

describe("removing an embed", () => {
    it("takes the line with it, so the paragraphs around it close up", () => {
        const state = EditorState.create({ doc: `Above\n${EMBED}\nBelow`, extensions: [embedSelection()] });
        const next = state.update(removeEmbed(state, state.doc.line(2))).state;
        expect(next.doc.toString()).toBe("Above\nBelow");
        expect(next.selection.main.head).toBe(6);
        expect(selectedEmbed(next)).toBeNull();
    });

    it("eats the newline before it when there is no line after", () => {
        const state = EditorState.create({ doc: `Above\n${EMBED}`, extensions: [embedSelection()] });
        const next = state.update(removeEmbed(state, state.doc.line(2))).state;
        expect(next.doc.toString()).toBe("Above");
        expect(next.selection.main.head).toBe(5);
    });

    it("empties a document that was nothing else", () => {
        const state = EditorState.create({ doc: EMBED, extensions: [embedSelection()] });
        const next = state.update(removeEmbed(state, state.doc.line(1))).state;
        expect(next.doc.toString()).toBe("");
        expect(next.selection.main.head).toBe(0);
    });
});

/**
 * The invariant, which is the thing the two rules above are for: **no caret is ever left standing on
 * a card's line with nothing selected.** There is no position on that line — it is one atomic block
 * widget — so what the browser draws for such a caret is a two-pixel bar the height of the whole card
 * down its left edge, which is what both reports on 2026-08-29 were.
 *
 * The tests below are the ways a caret gets there without anybody dispatching one: an edit that moves
 * the document out from under it, and a deletion whose perfectly reasonable caret lands on the next
 * card. Each pairs the ring (the state field's half) with where the caret ends up once the parked
 * caret has run (the view plugin's half, which is a microtask later).
 */
describe("a caret left on a card's line", () => {
    /** The parked caret is dispatched from a microtask, so a test that asks about it waits one. */
    const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    it("selects the card a block drag has just moved under it", async () => {
        const view = open("Above\nBelow");
        const at = view.state.doc.line(2).from;
        view.dispatch({ selection: EditorSelection.cursor(at), userEvent: "select" });
        // What `moveLines` dispatches: changes and nothing else. The caret keeps the offset it had,
        // and the line at that offset is now a card.
        view.dispatch({ changes: { from: at, insert: `${EMBED}\n` }, userEvent: "move.block" });
        expect(selectedEmbed(view.state)?.number).toBe(2);
        await settled();
        // And the caret itself is off the card, on the line below it, where the DOM can hold it.
        expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from);
        expect(selectedEmbed(view.state)?.number).toBe(2);
    });

    it("selects the next card when the one in front of it is deleted", async () => {
        const view = open(`${EMBED}\n${EMBED}\nBelow`);
        selectEmbed(view, view.state.doc.line(1));
        view.dispatch(removeEmbed(view.state, view.state.doc.line(1)));
        expect(view.state.doc.toString()).toBe(`${EMBED}\nBelow`);
        // `removeEmbed` clears the selection and puts the caret where the line it took used to start
        // — which is the second card's line. The ring goes to that card rather than to nobody.
        expect(selectedEmbed(view.state)?.number).toBe(1);
        await settled();
        expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from);
    });

    it("parks the caret off a card that was selected with one left on its line", async () => {
        const view = open(`${EMBED}\nBelow`);
        const line = view.state.doc.line(1);
        // A caller that selects the card without parking anything — which is every caller that does
        // not go through `selectEmbed`.
        view.dispatch({ selection: EditorSelection.cursor(line.from), effects: [] });
        expect(selectedEmbed(view.state)?.number).toBe(1);
        await settled();
        expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from);
    });

    it("leaves the caret alone on a page that is one card, because there is nowhere to park", async () => {
        const view = open(EMBED);
        selectEmbed(view, view.state.doc.line(1));
        await settled();
        expect(view.state.selection.main.head).toBe(0);
        expect(selectedEmbed(view.state)?.number).toBe(1);
    });

    it("stays out of the way of somebody typing the source by hand", () => {
        const view = open("!embed[019ff718-3a5e-7524-b39a-4ff21aeeb9d");
        // The last character of the uuid, and the closing bracket the auto-close put there: the line
        // is a complete embed with the caret still in the middle of being written.
        view.dispatch({
            changes: { from: view.state.doc.length, insert: "8]" },
            selection: EditorSelection.cursor(view.state.doc.length + 1),
            userEvent: "input.type"
        });
        expect(blockEmbedLine(view.state.doc, 0)).not.toBeNull();
        expect(selectedEmbed(view.state)).toBeNull();
    });

    it("selects a leading card when an untouched editor takes the focus", () => {
        // Nobody has touched it, so the caret is at 0 — in front of the card, which is not a place.
        // Focusing moves nothing, so no transaction ever reported it (2026-09-16: a chat composer
        // holding a quote, opened with its room).
        const view = open(`${EMBED}\nafter`);
        expect(selectedEmbed(view.state)).toBeNull();
        view.contentDOM.dispatchEvent(new FocusEvent("focus"));
        expect(selectedEmbed(view.state)?.from).toBe(0);
        // Parked on the text below it, where the DOM can hold a caret.
        expect(view.state.selection.main.head).toBe(EMBED.length + 1);
    });

    it("leaves a caret in text alone when the editor takes the focus", () => {
        const view = open(`before\n${EMBED}`);
        view.contentDOM.dispatchEvent(new FocusEvent("focus"));
        expect(selectedEmbed(view.state)).toBeNull();
        expect(view.state.selection.main.head).toBe(0);
    });

    it("does not take back a ring another editor has claimed", () => {
        // Two cards and nothing else, so the caret is parked on a card's own line and stays there.
        const view = open(`${EMBED}\n${EMBED}`);
        selectEmbed(view, view.state.doc.line(1));
        expect(view.state.selection.main.head).toBe(0);
        // Another editor on the page takes the focus, and every other one drops its ring
        // (`onlySelectionOnThePage`). The claim is a plain event on `document`, so a test can be the
        // editor next door without building one.
        document.dispatchEvent(new CustomEvent("note-embed-claim", { detail: document.body }));
        expect(selectedEmbed(view.state)).toBeNull();
        // And a collaborator typing at the far end of the document is not a reason to take it back.
        view.dispatch({ changes: { from: view.state.doc.length, insert: "\ntyping" } });
        expect(selectedEmbed(view.state)).toBeNull();
    });
});

describe("typing, with a card selected", () => {
    /** A keystroke's text as CodeMirror hands it to its input handlers, before applying it itself. */
    function type(view: EditorView, text: string): void {
        const { from, to } = view.state.selection.main;
        const handled = view.state
            .facet(EditorView.inputHandler)
            .some((handler) =>
                handler(view, from, to, text, () => view.state.update({ changes: { from, to, insert: text } }))
            );
        if (!handled) {
            view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
        }
    }

    it("writes on a new line after the card and keeps the card", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        type(view, "x");
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\nx\nBelow`);
        expect(view.state.selection.main.head).toBe(line.to + 2);
        expect(selectedEmbed(view.state)).toBeNull();
    });

    it("writes after a card that is the last line", () => {
        const view = open(`Above\n${EMBED}`);
        selectEmbed(view, view.state.doc.line(2));
        type(view, "y");
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\ny`);
    });

    /**
     * An image pasted into an empty composer: the card is the whole editor, the caret has nowhere but
     * its own line, and the browser sends a keydown and no input at all (2026-10-13).
     */
    it("writes a key after a card that is the whole editor, where no input ever arrives", () => {
        const view = openComposer(EMBED);
        selectEmbed(view, view.state.doc.line(1));
        press(view, "h", 72);
        // The card is let go of, so the next key is the browser's own input on the new line.
        expect(view.state.doc.toString()).toBe(`${EMBED}\nh`);
        expect(selectedEmbed(view.state)).toBeNull();
    });

    it("opens the line for an input method, and leaves shortcuts alone", () => {
        const view = open(EMBED);
        selectEmbed(view, view.state.doc.line(1));
        view.contentDOM.dispatchEvent(
            new KeyboardEvent("keydown", { key: "c", keyCode: 67, ctrlKey: true, bubbles: true, cancelable: true })
        );
        expect(view.state.doc.toString()).toBe(EMBED);
        press(view, "Unidentified", 229);
        expect(view.state.doc.toString()).toBe(`${EMBED}\n`);
        expect(view.state.selection.main.head).toBe(EMBED.length + 1);
    });
});

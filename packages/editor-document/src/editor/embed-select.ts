import {
    EditorSelection,
    type EditorState,
    type Extension,
    type Line,
    MapMode,
    Prec,
    StateEffect,
    StateField,
    type Text,
    type TransactionSpec
} from "@codemirror/state";
import { EditorView, ViewPlugin, keymap, type ViewUpdate } from "@codemirror/view";
import { decodeEmbed } from "@note/editor-model";

/**
 * A block embed is **one object**, and this is the state that says which one is selected (§7.1).
 *
 * The card in the middle of a document is not text, but the line under it is: `!embed[<uuid>]` is
 * fourteen characters plus a uuid. Live preview replaces the whole line with an atomic block widget,
 * so the caret crosses it in one press — and it used to *stop* at either end, which was drawn as a
 * two-pixel line down the side of a card with nothing between them. There is no "before the embed" on
 * that line to type into, so that caret never meant anything.
 *
 * Now the card is selected instead: a ring round it, no caret in sight, arrow keys off it, Backspace
 * to remove it, typing to replace it.
 *
 * ## Why this is a `StateField` and not just the selection
 *
 * Because **no editor selection can stay on that line.** The line is replaced by a block widget, so
 * none of its positions exist in the DOM; CodeMirror syncs the DOM selection to the state, the browser
 * resolves what it was handed to the nearest position it *can* hold — the start of the line after the
 * card — its observer reads that back, and CodeMirror faithfully adopts it (`userEvent: "select"`) a
 * few milliseconds later. Both a range over the line and a caret on it were tried, and both were gone
 * within 100ms. Re-asserting either against the DOM is a livelock: write, collapse, read back, write.
 *
 * So the caret is parked where the browser was going to put it anyway — the start of the line below
 * the card — the drawn cursor is hidden while a card is selected, and *this field* is what remembers
 * which card that is. The field is mapped through every change, so it survives a collaborator's edit
 * and an undo; it is dropped the moment its line stops being an embed, and by any selection the user
 * makes that this file did not make itself.
 */

/** The class on a block embed's wrapper while it is selected, or inside a range. See `style.css`. */
const SELECTED = "cm-note-embed-selected";

/** Selects the embed whose line starts here, or clears the selection with null. */
const setSelected = StateEffect.define<number | null>();

/**
 * Which card is selected: the document position its line starts at, or null.
 *
 * Cleared by any transaction that sets a selection without saying so through {@link setSelected} —
 * a click, a command from the default keymap, the DOM read-back described above. Everything in this
 * file that moves the caret on purpose carries the effect, so "the user went somewhere else" and "we
 * put the caret where we wanted it" cannot be confused.
 */
const selectedEmbedField = StateField.define<number | null>({
    create: () => null,
    update(value, transaction) {
        for (const effect of transaction.effects) {
            if (effect.is(setSelected)) {
                return effect.value;
            }
        }
        if (value === null) {
            return null;
        }
        if (transaction.docChanged) {
            const mapped = transaction.changes.mapPos(value, -1, MapMode.TrackDel);
            // Deleted, or edited into something that is no longer a card: there is nothing to select.
            if (mapped === null || blockEmbedLine(transaction.newDoc, mapped)?.from !== mapped) {
                return null;
            }
            value = mapped;
        }
        return transaction.selection ? null : value;
    }
});

/**
 * The line at `pos`, when that line is one block embed and nothing else.
 *
 * The same test live preview uses to decide a line is a card (`blockEmbed`), phrased against the text
 * instead of the syntax tree, because the callers here have a document and no tree. `decodeEmbed`
 * returns null unless the trimmed line is exactly one embed, so "a paragraph mentioning an embed" and
 * "a line that is an embed" cannot be confused — and a reference (`{mode=link}`) is a badge inside a
 * sentence, never a card, so it is text like the sentence around it.
 */
export function blockEmbedLine(doc: Text, pos: number): Line | null {
    if (pos < 0 || pos > doc.length) {
        return null;
    }
    const line = doc.lineAt(pos);
    const ref = line.length > 0 ? decodeEmbed(line.text) : null;
    return ref && ref.mode !== "link" ? line : null;
}

/** The selected card, if there is one. */
export function selectedEmbed(state: EditorState): Line | null {
    const at = state.field(selectedEmbedField, false);
    return at === null || at === undefined ? null : blockEmbedLine(state.doc, at);
}

/**
 * Where the caret goes while a card is selected: the start of the line after it, or the end of the
 * line before it when the card is last.
 *
 * It is not a detail — it is what stops the browser from having an opinion. Both of those are real
 * text positions that survive a round trip through the DOM, so CodeMirror writes the selection, reads
 * the same thing back, and nothing dispatches over the top of us. The cursor itself is not drawn (see
 * `selectionClass`), so where exactly it rests is invisible; that it rests *somewhere the DOM can
 * hold* is the whole trick.
 */
function park(state: EditorState, line: Line): number {
    if (line.to < state.doc.length) {
        return line.to + 1;
    }
    return line.from > 0 ? line.from - 1 : line.from;
}

/** Selects a card, and takes the keyboard: the next Backspace has to reach the editor, not the page. */
export function selectEmbed(view: EditorView, line: Line): void {
    view.dispatch({
        selection: EditorSelection.cursor(park(view.state, line)),
        effects: setSelected.of(line.from),
        scrollIntoView: true
    });
    view.focus();
}

/**
 * Deleting an embed takes its **line**, not just its text.
 *
 * Replacing the range with nothing would leave the empty line the embed used to fill, so removing a
 * card from between two paragraphs would push them apart instead of closing the gap. One of the two
 * newlines around it goes as well — the one after it normally, the one before it when the embed is
 * the last line and there is no "after".
 */
export function removeEmbed(state: EditorState, line: Line): TransactionSpec {
    const last = line.to === state.doc.length;
    const from = last ? Math.max(0, line.from - 1) : line.from;
    const to = last ? line.to : line.to + 1;
    return {
        changes: { from, to },
        selection: EditorSelection.cursor(from),
        effects: setSelected.of(null),
        scrollIntoView: true
    };
}

/**
 * Lands the caret on a line — or selects that line, when it is another card.
 *
 * Shared with `embed-nav`, which needs the same answer when a container hands the caret back out of
 * itself: two cards on consecutive lines are the case both callers exist for, and neither of them
 * should have to know that "the line below" might be another object rather than somewhere to type.
 */
export function land(view: EditorView, number: number, edge: "start" | "end"): boolean {
    if (number < 1 || number > view.state.doc.lines) {
        return false;
    }
    const target = view.state.doc.line(number);
    const embed = blockEmbedLine(view.state.doc, target.from);
    if (embed) {
        selectEmbed(view, embed);
        return true;
    }
    view.dispatch({
        selection: EditorSelection.cursor(edge === "start" ? target.from : target.to),
        effects: setSelected.of(null),
        scrollIntoView: true
    });
    view.focus();
    return true;
}

/** Off the selected card and onto the text: the far edge of the line above, or the start of the one below. */
function moveOut(view: EditorView, direction: -1 | 1): boolean {
    const line = selectedEmbed(view.state);
    if (!line) {
        return false;
    }
    // Measured from the *card*, not from the caret: the caret is parked below it, so asking where it
    // would go next would step one line too far every time. Consumed even when there is nowhere to
    // go, because the default keymap would move the parked caret and silently drop the selection.
    land(view, line.number + direction, direction === 1 ? "start" : "end");
    return true;
}

/** Backspace and Delete, when a card is what is selected. */
function removeSelected(view: EditorView): boolean {
    const line = selectedEmbed(view.state);
    if (!line || view.state.readOnly) {
        return false;
    }
    view.dispatch(removeEmbed(view.state, line));
    view.focus();
    return true;
}

/**
 * Backspace at the start of the line **after** an embed, and Delete at the end of the line before one.
 *
 * The keystroke selects the card instead of doing anything to the document, and the next one removes
 * it. Deleting on the first press is what the editor did before, and it is a lot of consequence for a
 * key people hold down: a table with a page of content in it disappeared from the document because
 * the caret was one line further left than it looked.
 *
 * ## The blank line in between
 *
 * A line with nothing on it is the exception, and it is the line people are usually standing on: Enter
 * after a card leaves one, and so does dropping a container into a paragraph. There the two-step read
 * as a key that does not work. Backspace has something obvious to do — take this empty row — and
 * selecting the card instead meant the row stayed, the press looked like nothing had happened, and it
 * looked like nothing again on the second press, because by then the card was already selected.
 *
 * So the row goes *and* the card is selected, in one transaction: the key does the thing it plainly
 * meant, and lands on the same offer as everywhere else here — the next press takes the card. The
 * promise that a destructive key never removes a container on its first press is intact, because the
 * first press removed a blank line.
 */
function selectNeighbour(view: EditorView, direction: -1 | 1): boolean {
    const range = view.state.selection.main;
    if (!range.empty || view.state.readOnly || selectedEmbed(view.state)) {
        return false;
    }
    const line = view.state.doc.lineAt(range.head);
    if (direction === -1 ? range.head !== line.from : range.head !== line.to) {
        return false;
    }
    const neighbour = blockEmbedLine(view.state.doc, direction === -1 ? line.from - 1 : line.to + 1);
    if (!neighbour) {
        return false;
    }
    if (line.length === 0) {
        return closeBlankLine(view, line, neighbour, direction);
    }
    selectEmbed(view, neighbour);
    return true;
}

/**
 * Takes the blank line the caret is on, and selects the card it was sitting against.
 *
 * One transaction, so it is one undo: a user who did not mean it gets their empty line back with the
 * card unselected, rather than having to press it twice and wonder which half came back.
 */
function closeBlankLine(view: EditorView, line: Line, neighbour: Line, direction: -1 | 1): boolean {
    // The newline on the side the key points at — the one joining this row to the card. Deleting the
    // other one would close the gap on the far side and move the caret away from what it is about to
    // select.
    const changes = direction === -1 ? { from: line.from - 1, to: line.from } : { from: line.to, to: line.to + 1 };
    const next = view.state.update({ changes, userEvent: "delete" });
    // Forwards, because Delete removes the newline the card's line begins after: its start sits on the
    // deleted range's edge and has to come along with it. (Backspace deletes below the card's line,
    // which does not move.)
    const card = blockEmbedLine(next.state.doc, next.changes.mapPos(neighbour.from, 1));
    if (!card) {
        return false;
    }
    view.dispatch({
        changes,
        selection: EditorSelection.cursor(park(next.state, card)),
        effects: setSelected.of(card.from),
        userEvent: "delete",
        scrollIntoView: true
    });
    view.focus();
    return true;
}

/**
 * Enter, when a card is what is selected: an empty line under it, with the caret on it.
 *
 * Without this the keystroke reached the default keymap, which knows nothing about the selection and
 * acted on the *parked* caret instead — and where that caret is parked depends on where the card is
 * (see {@link park}). Below a card in the middle of a document it split the line underneath, leaving
 * the blank line above the caret rather than under the card; below the **last** card in a document it
 * is parked at the end of the line *before* it, so Enter opened a line above the card. One gesture,
 * two wrong answers, neither of them the one thing "Enter on a selected block" means anywhere in this
 * product: carry on writing after it.
 *
 * The line is always inserted, even when the next one is already empty. That is what Enter does to a
 * paragraph too, and the alternative — reusing the blank line that happens to be there — makes the
 * key do nothing at all half the time, which reads as the card having eaten it.
 */
function openLineAfter(view: EditorView): boolean {
    const line = selectedEmbed(view.state);
    if (!line || view.state.readOnly) {
        return false;
    }
    view.dispatch({
        changes: { from: line.to, insert: "\n" },
        selection: EditorSelection.cursor(line.to + 1),
        effects: setSelected.of(null),
        userEvent: "input",
        scrollIntoView: true
    });
    view.focus();
    return true;
}

/**
 * Typing over a selected card replaces it, the way typing over any selection does.
 *
 * Without this the character would land wherever the caret happens to be parked — on the line below
 * the card — which is a keystroke going somewhere the user was not looking. Replacing is also the one
 * thing that cannot corrupt the embed: its source is a uuid, and half a uuid is a paragraph.
 */
function typeOverEmbed(): Extension {
    return EditorView.inputHandler.of((view, _from, _to, text) => {
        const line = selectedEmbed(view.state);
        if (!line || view.state.readOnly) {
            return false;
        }
        view.dispatch({
            changes: { from: line.from, to: line.to, insert: text },
            selection: EditorSelection.cursor(line.from + text.length),
            effects: setSelected.of(null),
            userEvent: "input.type",
            scrollIntoView: true
        });
        return true;
    });
}

/**
 * **At most one card is selected on the page**, across every editor on it.
 *
 * There used to be one editor to a document and the field above was the whole answer. Since ADR 0072
 * there are many: every table cell is an editor, a document embedded in a cell is another, and a
 * table in *that* is another again — each with its own `selectedEmbedField`, none of which has ever
 * heard of the others. So a card ringed in the page stayed ringed while the caret moved into a cell,
 * and selecting a card in that cell drew a second ring. Reported from a screenshot with three
 * highlights in it, which is what "several documents with no selection sync" looks like.
 *
 * The ring means *this is the object you are acting on*, and there is only one of those. So an editor
 * that takes focus says so, and every other editor drops its ring.
 *
 * ## Why an event on `document`, and why focus
 *
 * **On `document`**, because the editors are in different shadow roots *and different bundles*: a
 * module-level variable in this file is a different variable in the table plugin's copy of it, and a
 * bubbling event only reaches ancestors — the page editor is an ancestor of a cell's, but a cell's is
 * a descendant of the page's, and both directions have to work. A listener on `document` is the one
 * place all of them can meet, and the `detail` is the claiming `contentDOM`, which is identity enough
 * without a registry to keep in step.
 *
 * **Focus rather than blur**, because "nothing has focus" is not "nothing is selected". A card's ⋯
 * button, its resize grip and a confirmation dialog all take focus off the editor, and each of them
 * is a thing being done *to the selected card*: clearing on blur would take the ring away exactly
 * when the menu that acts on it opens. Nobody claims, so nobody clears.
 *
 * Containment is **not** the test, and it is the obvious wrong answer: a cell's editor is inside the
 * page editor's `contentDOM`, so "is the focus still inside me" is true for the page while the caret
 * is in a cell — which is the bug, phrased as a check.
 */
const CLAIM = "note-embed-claim";

function onlySelectionOnThePage(): Extension {
    return [
        // The claim goes out on focus, from CodeMirror's own handler on `contentDOM` — `focus` does
        // not bubble, so this fires for the editor that took it and for no ancestor of it.
        EditorView.domEventHandlers({
            focus: (_event, view) => {
                document.dispatchEvent(new CustomEvent(CLAIM, { detail: view.contentDOM }));
                return false;
            }
        }),
        ViewPlugin.define((view) => {
            const onClaim = (event: Event): void => {
                if ((event as CustomEvent<unknown>).detail === view.contentDOM) {
                    return;
                }
                if (view.state.field(selectedEmbedField) !== null) {
                    view.dispatch({ effects: setSelected.of(null) });
                }
            };
            document.addEventListener(CLAIM, onClaim);
            return {
                destroy(): void {
                    document.removeEventListener(CLAIM, onClaim);
                }
            };
        })
    ];
}

/**
 * Marks the cards the selection covers, so the stylesheet can draw them as selected.
 *
 * A class on the mounted DOM rather than a decoration, because the decoration is a *replacement* and
 * changing it would rebuild the widget — and rebuilding an `EmbedWidget` unmounts the container
 * inside it and mounts it again. Moving the cursor past an embedded table would have torn it down and
 * rebuilt it, CRDT subscription and all, to draw a ring around it.
 *
 * Marked in both hooks on purpose. `update` runs before CodeMirror touches the DOM, which is right
 * for a selection change (the widgets are already there and keep their elements); `docViewUpdate`
 * runs after it, which is what catches a card that has only just been mounted.
 */
const showSelected = ViewPlugin.fromClass(
    class {
        constructor(private readonly view: EditorView) {
            this.mark();
        }

        update(update: ViewUpdate): void {
            // The field is in the list because it can now change **on its own**: another editor takes
            // focus, this one drops its ring (`onlySelectionOnThePage`), and that transaction carries
            // no selection and no change. Without this the state was right and the ring stayed on
            // screen, which is the same bug from one layer further in.
            const claimed = update.startState.field(selectedEmbedField) !== update.state.field(selectedEmbedField);
            if (claimed || update.selectionSet || update.docChanged || update.viewportChanged) {
                this.mark();
            }
        }

        docViewUpdate(): void {
            this.mark();
        }

        mark(): void {
            const state = this.view.state;
            for (const element of this.view.dom.querySelectorAll<HTMLElement>(".cm-note-embed-block")) {
                const selected = covered(state, element, this.view);
                element.classList.toggle(SELECTED, selected);
                // And on the card, which is a shadow host: `:host(.cm-note-embed-selected)` is the
                // only way a stylesheet inside it can know, and the caption in there has to move out
                // from under the ⋯ button for as long as the button is up.
                element.querySelector<HTMLElement>(".cm-note-embed")?.classList.toggle(SELECTED, selected);
            }
        }
    }
);

/**
 * Whether this card is selected, or inside a selection.
 *
 * Two answers in one, and they are the same statement drawn the same way: the card this file has
 * selected, or a range that contains the whole of it. The second is the point — a sweep from a
 * paragraph above to a paragraph below leaves the embed wearing the ring the arrow keys give it,
 * instead of a rectangle of accent colour painted over someone else's plugin.
 */
function covered(state: EditorState, element: HTMLElement, view: EditorView): boolean {
    let line: Line;
    try {
        line = state.doc.lineAt(view.posAtDOM(element));
    } catch {
        // The element is on its way out of the view; it will not be asked again.
        return false;
    }
    if (selectedEmbed(state)?.from === line.from) {
        return true;
    }
    return state.selection.ranges.some((range) => !range.empty && range.from <= line.from && range.to >= line.to);
}

/**
 * The class that hides the drawn caret while a card is selected.
 *
 * The caret is parked on the line below the card, where it would be a text cursor sitting in a
 * paragraph nobody is typing in. The ring on the card is the statement; a second one, in the wrong
 * place, is noise. The selection layer goes with it — a selected card has nothing to shade, and a
 * range running *through* a card keeps both, because those are what say where it began and ended.
 */
function selectionClass(): Extension {
    return EditorView.editorAttributes.compute([selectedEmbedField, "doc"], (state) => {
        const attributes: Record<string, string> = selectedEmbed(state) ? { class: "cm-note-embed-selection" } : {};
        return attributes;
    });
}

export function embedSelection(): Extension {
    return [
        selectedEmbedField,
        showSelected,
        selectionClass(),
        onlySelectionOnThePage(),
        typeOverEmbed(),
        // Above the default keymap, which would otherwise move the parked caret — clearing the
        // selection — or eat the line break above the card.
        Prec.high(
            keymap.of([
                { key: "ArrowLeft", run: (view) => moveOut(view, -1) },
                { key: "ArrowUp", run: (view) => moveOut(view, -1) },
                { key: "ArrowRight", run: (view) => moveOut(view, 1) },
                { key: "ArrowDown", run: (view) => moveOut(view, 1) },
                { key: "Enter", run: (view) => openLineAfter(view) },
                { key: "Backspace", run: (view) => removeSelected(view) || selectNeighbour(view, -1) },
                { key: "Delete", run: (view) => removeSelected(view) || selectNeighbour(view, 1) }
            ])
        )
    ];
}

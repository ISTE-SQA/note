import {
    EditorSelection,
    EditorState,
    Prec,
    type Extension,
    type Line,
    type Text,
    type TransactionSpec
} from "@codemirror/state";
import { EditorView, ViewPlugin, keymap, type ViewUpdate } from "@codemirror/view";
import { decodeEmbed } from "@note/editor-model";

/**
 * A block embed is **one object**, and the selection says so (§7.1).
 *
 * The card in the middle of a document is not text, but the line under it is: `!embed[<uuid>]` is
 * fourteen characters plus a uuid, and every one of them is a position a caret can be at. Live
 * preview replaces the line with an atomic range, so the caret crosses it in a single press — but it
 * still *stops* on it, at `line.from` or `line.to`, which is a caret to the left or the right of a
 * card with nothing between them. It was drawn as tall as the embed until a stylesheet cut it back
 * (see `caretOnBlock`), and it meant nothing either way: there is no "before the embed" on that line
 * to type into.
 *
 * So the caret does not go there any more. Anything that would put an empty cursor on a block
 * embed's line — an arrow key, a click beside the card, a mapped remote edit — is turned into a
 * **selection of the whole line**, which is the state every editor with a node selection has: the
 * embed is highlighted, the arrow keys move off it, and Backspace removes it.
 *
 * Deriving it from the selection rather than storing it in a `StateField` is what makes it survive
 * the rest of the system for free. Undo restores a selection; the CRDT maps one through a remote
 * splice; a collaborator's cursor is a selection in the same document. A field holding "the selected
 * embed" would have to be taught about all three, and would disagree with the document the first
 * time it was not.
 */

/** The class on a block embed's wrapper while the selection covers it. See `style.css`. */
const SELECTED = "cm-note-embed-selected";

/**
 * The line at `pos`, when that line is one block embed and nothing else.
 *
 * The same test live preview uses to decide a line is a card (`blockEmbed`), phrased against the text
 * instead of the syntax tree, because a transaction filter has a document and no tree. `decodeEmbed`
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

/** The embed the selection *is*, when the selection is exactly one embed's line and nothing else. */
export function selectedEmbed(state: EditorState): Line | null {
    const range = state.selection.main;
    if (range.empty || state.selection.ranges.length !== 1) {
        return null;
    }
    const line = blockEmbedLine(state.doc, range.from);
    return line && range.from === line.from && range.to === line.to ? line : null;
}

/** Selects one, and takes the keyboard: the next Backspace has to reach the editor, not the page. */
export function selectEmbed(view: EditorView, line: Line): void {
    view.dispatch({ selection: EditorSelection.range(line.from, line.to), scrollIntoView: true });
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
    return { changes: { from, to }, selection: EditorSelection.cursor(from), scrollIntoView: true };
}

/**
 * The rule that keeps the caret off an embed's line, applied to every transaction rather than to the
 * keymap.
 *
 * A caret gets there in more ways than there are keys: a click in the margin beside the card, a drag
 * that ends on it, `land` after a container hands the caret back, a remote edit that maps a
 * collaborator's cursor onto the line, the paste that created the embed in the first place. Filtering
 * the transaction catches all of them at the one place they have in common, and means nothing else in
 * this file has to remember to check.
 *
 * Non-empty ranges are left alone, which is what makes a sweep of the mouse across a card still a
 * range selection — see `covered`.
 */
function noCaretOnEmbeds(): Extension {
    return EditorState.transactionFilter.of((transaction) => {
        const selection = transaction.newSelection;
        let expanded = false;
        const ranges = selection.ranges.map((range) => {
            if (!range.empty) {
                return range;
            }
            const line = blockEmbedLine(transaction.newDoc, range.head);
            if (!line) {
                return range;
            }
            expanded = true;
            return EditorSelection.range(line.from, line.to);
        });
        if (!expanded) {
            return transaction;
        }
        // As a second spec rather than a rewritten one: the transaction keeps its changes, its
        // effects and its annotations — `userEvent`, the CRDT's own marks — and only the selection
        // that would have landed on the card is replaced.
        //
        // `sequential` is what makes those offsets mean what they say. Combined specs are otherwise
        // read against the document the transaction *started* from and mapped forward through its
        // changes, and these were measured on `newDoc` — so without it, deleting an embed above
        // another one mapped the new selection straight through the deletion and collapsed it to a
        // caret on the card, which is the one state this filter exists to prevent.
        return [transaction, { selection: EditorSelection.create(ranges, selection.mainIndex), sequential: true }];
    });
}

/** Off the selected embed and onto the text: the far edge of the line above, or the start of the one below. */
function moveOut(view: EditorView, direction: -1 | 1): boolean {
    const line = selectedEmbed(view.state);
    if (!line) {
        return false;
    }
    const number = line.number + direction;
    if (number < 1 || number > view.state.doc.lines) {
        // Nowhere to go, and still consumed: falling through to the default keymap would collapse
        // the selection onto the card, which is the state this file exists to make impossible.
        return true;
    }
    const target = view.state.doc.line(number);
    // If that line is another embed the filter turns this cursor into a selection of it, so two cards
    // in a row are two presses and neither of them is a caret.
    view.dispatch({
        selection: EditorSelection.cursor(direction === 1 ? target.from : target.to),
        scrollIntoView: true
    });
    return true;
}

/** Backspace and Delete, when an embed is what is selected. */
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
 */
function selectNeighbour(view: EditorView, direction: -1 | 1): boolean {
    const range = view.state.selection.main;
    if (!range.empty || view.state.readOnly) {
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
    selectEmbed(view, neighbour);
    return true;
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
            if (update.selectionSet || update.docChanged || update.viewportChanged) {
                this.mark();
            }
        }

        docViewUpdate(): void {
            this.mark();
        }

        mark(): void {
            const state = this.view.state;
            for (const element of this.view.dom.querySelectorAll<HTMLElement>(".cm-note-embed-block")) {
                element.classList.toggle(SELECTED, covered(state, element, this.view));
            }
        }
    }
);

/**
 * Whether the selection covers this card — the whole of it, since half of an embed is not a thing to
 * be half-selected.
 *
 * This is also the answer for an ordinary range selection dragged across a card, which is the point:
 * a sweep from a paragraph above to a paragraph below leaves the embed wearing the same ring the
 * arrow keys give it, instead of a rectangle painted over someone else's plugin.
 */
function covered(state: EditorState, element: HTMLElement, view: EditorView): boolean {
    let line: Line;
    try {
        line = state.doc.lineAt(view.posAtDOM(element));
    } catch {
        // The element is on its way out of the view; it will not be asked again.
        return false;
    }
    return state.selection.ranges.some((range) => !range.empty && range.from <= line.from && range.to >= line.to);
}

/**
 * The class that hides the drawn caret and the selection rectangle while an embed is what is selected.
 *
 * `drawSelection` paints a rectangle for the range and a caret at its head, and over a block widget
 * both are wrong: the rectangle is a slab of accent colour across a plugin's own rendering, and the
 * caret is the line down the side of the card that started all this. The ring on the widget says
 * "selected" instead. Only in this exact state — one range, exactly one embed — so a range selection
 * running through a card keeps its rectangles, which are what say where the selection began and ended.
 */
function selectionClass(): Extension {
    return EditorView.editorAttributes.compute(["selection", "doc"], (state) => {
        const attributes: Record<string, string> = selectedEmbed(state) ? { class: "cm-note-embed-selection" } : {};
        return attributes;
    });
}

export function embedSelection(): Extension {
    return [
        noCaretOnEmbeds(),
        showSelected,
        selectionClass(),
        // Above the default keymap, which would otherwise collapse the selection to a caret on the
        // card (the arrows) or replace it with nothing but an empty line (Backspace).
        Prec.high(
            keymap.of([
                { key: "ArrowLeft", run: (view) => moveOut(view, -1) },
                { key: "ArrowUp", run: (view) => moveOut(view, -1) },
                { key: "ArrowRight", run: (view) => moveOut(view, 1) },
                { key: "ArrowDown", run: (view) => moveOut(view, 1) },
                { key: "Backspace", run: (view) => removeSelected(view) || selectNeighbour(view, -1) },
                { key: "Delete", run: (view) => removeSelected(view) || selectNeighbour(view, 1) }
            ])
        )
    ];
}

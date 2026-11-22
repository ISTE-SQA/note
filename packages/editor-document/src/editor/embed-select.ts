import {
    EditorSelection,
    type EditorState,
    type Extension,
    type Line,
    MapMode,
    Prec,
    type SelectionRange,
    StateEffect,
    StateField,
    type Text,
    type Transaction,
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
 *
 * ## Unless there is nowhere to park
 *
 * A page that is **one card and nothing else** has no line below it and none above it either, which
 * is what a container dropped into an empty page leaves (ADR 0084: what is dropped into an empty
 * editor fills it and leaves no blank line behind). The trick above has nothing to work with there,
 * and what it degraded to was the thing it exists to prevent: the ring gone, and a two-pixel caret
 * drawn at the corner of the card, moving from one edge of it to the other on an arrow key. Reported
 * 2026-08-28.
 *
 * So the caret is parked on the card's own line in that case, and {@link cardUnder} reads a caret
 * there as *this card is selected* — which is also the honest reading of a click beside or below a
 * card anywhere else. The round trip through the DOM then comes back to the same card instead of to
 * nothing, and there is no livelock, because nothing is re-asserted: the field simply agrees with
 * wherever the browser put it.
 *
 * ## The invariant, rather than a list of callers
 *
 * All of the above is what this file *does* with a caret. What it cannot do is get every other file
 * to avoid leaving one on a card's line, and the ways to do that by accident have no end: a block
 * drag is one `changes` with no selection at all, so the document moves out from under a caret that
 * never went anywhere; a deletion puts the caret at the start of the line it took, which is another
 * card when the next line is one; a collaborator, an undo and a paste can each do the same. Two of
 * those were reported on 2026-08-29 as "a weird cursor" — the bar down the side of a card.
 *
 * So it is stated once, as a rule over every transaction, in two halves that need each other:
 *
 * - {@link caretPutOnACard} — a caret a transaction has left on a card's line **means that card**,
 *   so the ring is drawn and the cursor layer is hidden. A state field can decide that.
 * - {@link parkedCaret} — and the caret itself is then moved to where {@link park} says, which a
 *   state field cannot do, and without which the browser's read-back drops the ring a moment later.
 *
 * Neither asks who dispatched the selection. Anything that puts a caret next to a card gets the same
 * answer, including code written after this paragraph.
 */

/** The class on a block embed's wrapper while it is selected, or inside a range. See `style.css`. */
const SELECTED = "cm-note-embed-selected";

/** Selects the embed whose line starts here, or clears the selection with null. */
const setSelected = StateEffect.define<number | null>();

/**
 * **A caret that comes to rest on a card's line is that card, selected.**
 *
 * There is nowhere on that line to type — the whole of it is one atomic widget — so a caret there is
 * not a place, it is an object being pointed at. Everything in this file avoids putting one there
 * ({@link park}), and two things put one there anyway:
 *
 * - **A click beside or below a card.** `posAtCoords` answers with a position on the card's line,
 *   because that is the line at those coordinates, and CodeMirror dispatches a plain selection.
 * - **A page that is nothing but a card**, where {@link park} has nowhere else to go: no line after
 *   it to park on and none before it either. The DOM cannot hold the caret, the browser resolves it
 *   to whatever it can, and the read-back arrives here as a selection this file did not make.
 *
 * Both used to clear the selection and draw the text caret at the card's edge — a two-pixel bar at
 * the top-left or top-right corner, which is what "the cursor behaves weirdly" was (reported
 * 2026-08-28, of a page holding one embed and no line after it). Reading the caret as the card makes
 * the two cases the one thing they look like, and it cannot fight anything: no other caret can rest
 * on a card's line for any other reason.
 */
function cardUnder(doc: Text, range: SelectionRange): number | null {
    return range.empty ? (blockEmbedLine(doc, range.head)?.from ?? null) : null;
}

/**
 * Which card is selected: the document position its line starts at, or null.
 *
 * Set by {@link setSelected}, and otherwise by where a selection lands: a caret on a card's line is
 * that card (above), and a selection anywhere else lets go of whatever was held. Everything in this
 * file that moves the caret on purpose carries the effect, so "the user went somewhere else" and "we
 * put the caret where we wanted it" cannot be confused.
 *
 * Two rules, and the order is the point. {@link held} is what the transaction *says*: an effect, an
 * edit, a selection the user made. {@link caretPutOnACard} is the invariant underneath it, and it
 * only ever speaks when the first rule has come up with nothing — nothing may leave a caret on a
 * card's line with no card selected, whatever it thought it was doing.
 */
const selectedEmbedField = StateField.define<number | null>({
    // Nothing is selected until somebody selects something. A page whose first line is a card has its
    // caret at position 0 before anybody has touched it, and coming up with a ring already drawn would
    // be the editor answering a question nobody asked.
    create: () => null,
    update: (value, transaction) => held(value, transaction) ?? caretPutOnACard(transaction)
});

/**
 * What the transaction **says** is selected: an effect it carries, the card it left held, or the one
 * the selection landed on.
 */
function held(value: number | null, transaction: Transaction): number | null {
    for (const effect of transaction.effects) {
        if (effect.is(setSelected)) {
            return effect.value;
        }
    }
    // Mapped first, so everything below is talking about the document as it now is.
    if (value !== null && transaction.docChanged) {
        const mapped = transaction.changes.mapPos(value, -1, MapMode.TrackDel);
        // Deleted, or edited into something that is no longer a card: there is nothing to select.
        value = mapped !== null && blockEmbedLine(transaction.newDoc, mapped)?.from === mapped ? mapped : null;
    }
    if (!transaction.selection) {
        return value;
    }
    // **An edit lets go of the card**, and what to make of a caret it has left standing on one is
    // {@link caretPutOnACard}'s business rather than this rule's — see there for the line somebody is
    // still typing, which is the case this rule was written for.
    if (transaction.docChanged) {
        return null;
    }
    const landed = cardUnder(transaction.newDoc, transaction.newSelection.main);
    if (landed === null) {
        return null;
    }
    /**
     * A **pointer** says which card, and anything else keeps the one already held.
     *
     * The distinction is only visible in a document of two cards and no text between them, where
     * the parked caret is on the *neighbour's* line because that is the nearest line there is
     * (see {@link park}). A read-back that resolves to it must not hand the ring to the card next
     * door — while a click really aimed at that card is exactly that instruction.
     */
    return transaction.isUserEvent("select.pointer") ? landed : (value ?? landed);
}

/**
 * The card a transaction has **left a caret on**, having selected nothing: the invariant, applied to
 * every transaction rather than trusted to whatever dispatched it.
 *
 * A caret on a card's line is not a place. The line is one atomic block widget, so there is no
 * position on it for a cursor to be drawn at, and what the browser draws instead is a two-pixel bar
 * the height of the entire card, down its left edge. Reported twice on 2026-08-29, and the two
 * reports are the same bug arriving from two directions:
 *
 * - **A card dragged onto the line the caret was already on.** The move is `moveLines`, which carries
 *   no selection at all — it is one `changes` and nothing else, so the caret keeps the offset it had
 *   and the *document* changes under it, from the start of a paragraph into the inside of a card.
 * - **A card deleted from in front of another.** {@link removeEmbed} puts the caret where the line it
 *   took used to start, which is a perfectly good position unless the next line is another card.
 *
 * Neither can be fixed where it happened without every caller that moves a caret near a card having
 * to know the rule, and the two above are only the ones somebody noticed: a collaborator's edit, a
 * plugin, an undo and a paste can all land in the same place. So it is enforced here, once, where a
 * caret coming to rest is already this field's subject — and the reading it enforces is the honest
 * one, the same as for a click beside a card: the caret is on that card because that card is what is
 * being pointed at. Selecting it draws the ring and hides the cursor layer, so the bar is gone.
 *
 * The caret is then moved off the line by {@link parkedCaret}, which is the half of this a state
 * field cannot do.
 */
function caretPutOnACard(transaction: Transaction): number | null {
    // A transaction that neither moved the caret nor changed the ground under it has not *put* it
    // anywhere — whatever it is on, it was already on. This is what lets an editor that has lost the
    // focus drop its ring (`onlySelectionOnThePage`) while its caret is parked on a card's own line:
    // the effect clears the field, and nothing here takes it back.
    if (!transaction.docChanged && !transaction.selection) {
        return null;
    }
    /**
     * **Somebody typing the source of an embed by hand stays where they are.**
     *
     * Typing `!embed[` into a page auto-closes the bracket, so the line is a *complete* embed the
     * moment the last character of the uuid is typed — with the caret still inside it, on a line
     * whose source the person is plainly still writing. Reading that as "this card is selected"
     * made the next keystroke a `typeOverEmbed` that replaced the whole line with it: typing an
     * embed by hand left a line reading `]`, and `e2e/files.spec.ts` lost its document to it.
     *
     * Typing is the only gesture that can be in the middle of writing one of these — a drop, a
     * deletion, a paste and a remote change all arrive with the line already whole — so it is the
     * only one this steps aside for. A card becomes an object again the moment the caret leaves the
     * line and comes back.
     */
    if (transaction.isUserEvent("input.type")) {
        return null;
    }
    // An edit that set no selection cannot have *put* the caret on a card it was already on: a
    // collaborator typing three paragraphs away is not a reason to hand the ring back to an editor
    // that deliberately let go of it.
    if (
        !transaction.selection &&
        cardUnder(transaction.startState.doc, transaction.startState.selection.main) !== null
    ) {
        return null;
    }
    return cardUnder(transaction.newDoc, transaction.newSelection.main);
}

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

/**
 * The card a **revealed range** names, when the range is one card's line and nothing else.
 *
 * A search hit or a captured open (ADR 0028) arrives here as a range of the markdown, and for a block
 * of the page that is a container — a table, an embedded document — the range it resolves to is the
 * `!embed[…]` line. Selecting that as *text* is the one thing this file exists to say cannot be done:
 * the line is an atomic widget, so the range is drawn for a frame as a ring round the card with a
 * two-pixel caret at its top corner, the DOM refuses to hold it, and what is left a moment later is a
 * caret parked on the line underneath the card with nothing to say for itself. Reported 2026-08-28 of
 * a search hit on a table: "the cursor is not allowed there, and it makes no sense".
 *
 * So a reveal that lands on a card selects the card, like every other way of arriving at one.
 */
export function cardInRange(state: EditorState, from: number, to: number): Line | null {
    const line = blockEmbedLine(state.doc, from);
    return line && to <= line.to ? line : null;
}

/** The selected card, if there is one. */
export function selectedEmbed(state: EditorState): Line | null {
    const at = state.field(selectedEmbedField, false);
    return at === null || at === undefined ? null : blockEmbedLine(state.doc, at);
}

/**
 * Where the caret goes while a card is selected: the start of the line after it, the end of the line
 * before it when the card is last, and the card's own line when neither of those is text.
 *
 * It is not a detail — it is what stops the browser from having an opinion. A line of text is a real
 * position that survives a round trip through the DOM, so CodeMirror writes the selection, reads the
 * same thing back, and nothing dispatches over the top of us. The cursor itself is not drawn (see
 * `selectionClass`), so where exactly it rests is invisible; that it rests *somewhere the DOM can
 * hold* is the whole trick.
 */
function park(state: EditorState, line: Line): number {
    // A neighbour that is itself a card is no better than this line: its positions are inside a block
    // widget too, so the DOM cannot hold them either. Below first, above second, and when neither is
    // somewhere the caret can be, the card's own line — which the field reads as *this* card being
    // selected, so the round trip through the DOM comes back to where it started rather than to
    // nothing at all. A page that is one card and nothing else is that case, and it is the only one
    // in which the caret has never had anywhere to be.
    const below = line.to < state.doc.length ? state.doc.line(line.number + 1) : null;
    if (below && !blockEmbedLine(state.doc, below.from)) {
        return below.from;
    }
    const above = line.from > 0 ? state.doc.line(line.number - 1) : null;
    if (above && !blockEmbedLine(state.doc, above.from)) {
        return above.to;
    }
    return line.from;
}

/**
 * **While a card is selected, the caret sits where {@link park} says** — checked after every update,
 * rather than trusted to whoever selected the card.
 *
 * This is the other half of {@link caretPutOnACard}, and it exists because a `StateField` can decide
 * what a selection *means* and cannot move it. The field's half is enough to stop the bar being drawn
 * — a selected card hides the cursor layer — but the caret is still an offset CodeMirror has to write
 * into the DOM, on a line that has none: the browser resolves it to the nearest position it can hold,
 * its observer reads that back a few milliseconds later, and that read-back is a plain selection this
 * file did not make, which lets go of the card. Left alone, a card dropped onto the caret's line
 * comes up ringed and loses the ring on its own a moment later.
 *
 * So the caret is moved to the parked position, carrying the effect that keeps the card selected —
 * the same transaction {@link selectEmbed} dispatches, arrived at from the other direction.
 *
 * It cannot loop. The parked position is a line of **ordinary text**, which survives the round trip
 * through the DOM, so the second pass finds nothing to do; and where there is no such line — a page
 * that is one card — {@link park} answers with the card's own line, and this leaves the caret exactly
 * where it is. That case is the livelock the note at the top of this file describes, and the rule for
 * it is unchanged: agree with wherever the browser put the caret, and re-assert nothing.
 */
const parkedCaret = ViewPlugin.fromClass(
    class {
        private queued = false;
        private gone = false;

        constructor(private readonly view: EditorView) {}

        update(update: ViewUpdate): void {
            const claimed = update.startState.field(selectedEmbedField) !== update.state.field(selectedEmbedField);
            if (!update.docChanged && !update.selectionSet && !claimed) {
                return;
            }
            if (this.queued || this.stray() === null) {
                return;
            }
            this.queued = true;
            // Not from inside the update: CodeMirror is in the middle of one, and a transaction
            // dispatched here would be built on a state it is in the act of replacing. Asked again
            // when the microtask runs, because by then it may have been answered by something else.
            queueMicrotask(() => {
                this.queued = false;
                const at = this.gone ? null : this.stray();
                if (at !== null) {
                    this.view.dispatch({
                        selection: EditorSelection.cursor(at.to),
                        effects: setSelected.of(at.card)
                    });
                }
            });
        }

        destroy(): void {
            this.gone = true;
        }

        /** Where the caret should be, when it is somewhere it cannot be. */
        private stray(): { to: number; card: number } | null {
            const state = this.view.state;
            const card = selectedEmbed(state);
            const head = state.selection.main;
            if (!card || !head.empty || !blockEmbedLine(state.doc, head.head)) {
                return null;
            }
            const to = park(state, card);
            // `park` gives up on a card's own line, and moving the caret from one position on such a
            // line to another is precisely the write-collapse-read-back livelock.
            return blockEmbedLine(state.doc, to) || to === head.head ? null : { to, card: card.from };
        }
    }
);

/**
 * Selects a card, and takes the keyboard: the next Backspace has to reach the editor, not the page.
 *
 * Except when `focus` is false — a finger selecting a card (see {@link touchSelectsFirst}), where
 * taking the keyboard means the on-screen one sliding up over half the page to delete something
 * nobody asked to delete.
 */
export function selectEmbed(view: EditorView, line: Line, options: { focus?: boolean } = {}): void {
    // Scrolled to the **card's top**, not to the caret: the caret is parked off the card — usually on
    // the line *under* it — and bringing that into view scrolled a card taller than the screen until
    // its top, and the ⋯ that had just been pressed, were gone above the edge.
    view.dispatch({
        selection: EditorSelection.cursor(park(view.state, line)),
        effects: [
            setSelected.of(line.from),
            // The card's whole line, **backwards**: CodeMirror takes the side to favour from the range's
            // direction, so for a card taller than the screen "nearest" keeps its top in view instead
            // of scrolling on to show its bottom edge. A forward range or a cursor favours the bottom.
            ...(options.focus !== false
                ? [EditorView.scrollIntoView(EditorSelection.range(line.to, line.from), { y: "nearest", yMargin: 16 })]
                : [])
        ]
    });
    if (options.focus !== false) {
        view.focus();
    }
}

/**
 * **On a touch screen, the first tap on a card selects it; only a tap on a selected card reaches it.**
 *
 * With a mouse the difference between "I am pointing at this card" and "I am using what is in it" is
 * where the click lands — the caption strip and the grip are the card's, the content is the embedded
 * container's. A finger has no hover to show which is which and much less aim, and a document on a
 * phone is scrolled by dragging across whatever is under the thumb: every tap on a table edited a
 * cell, every tap on a caption opened the container in a tab, and every card was a trap for a page
 * that was only being read.
 *
 * So a touch on a card that is not the selected one is held back from the card — captured on the
 * editor before the embedded container's own listeners, which sit in a shadow root below it — and
 * the tap that follows selects it instead. A touch that turns into a scroll never becomes a tap, so
 * scrolling past cards is untouched. Once the card is selected, touches go through as they always did.
 */
function touchSelectsFirst(): Extension {
    return ViewPlugin.fromClass(
        class {
            /** The card a touch landed on and is being kept from, until its tap arrives or it scrolls. */
            held: Line | null = null;

            constructor(readonly view: EditorView) {
                view.dom.addEventListener("pointerdown", this.down, true);
                view.dom.addEventListener("touchstart", this.hide, true);
                view.dom.addEventListener("mousedown", this.hide, true);
                view.dom.addEventListener("click", this.click, true);
            }

            cardAt(target: EventTarget | null): Line | null {
                const block = target instanceof Element ? target.closest(".cm-note-embed-block") : null;
                if (!block || !this.view.dom.contains(block)) {
                    return null;
                }
                let pos: number;
                try {
                    pos = this.view.posAtDOM(block);
                } catch {
                    return null;
                }
                return blockEmbedLine(this.view.state.doc, pos);
            }

            down = (event: PointerEvent): void => {
                this.held = null;
                if (event.pointerType !== "touch") {
                    return;
                }
                const card = this.cardAt(event.target);
                if (!card || selectedEmbed(this.view.state)?.from === card.from) {
                    return;
                }
                this.held = card;
                // Kept from the card's content, and from the mouse events a touch is followed by. Not
                // from the browser: the page still scrolls under this finger.
                event.stopPropagation();
                event.preventDefault();
            };

            hide = (event: Event): void => {
                if (this.held) {
                    event.stopPropagation();
                }
            };

            click = (event: MouseEvent): void => {
                const card = this.held;
                this.held = null;
                if (!card || this.cardAt(event.target)?.from !== card.from) {
                    return;
                }
                event.stopPropagation();
                event.preventDefault();
                // The ring and the size grips are only drawn while the focus is in this editor
                // (`focusIsInside`), and the text is not where it should be: that is the keyboard.
                // The card itself is in the editor and types nothing, so it takes the focus instead.
                const block =
                    event.target instanceof Element ? event.target.closest<HTMLElement>(".cm-note-embed-block") : null;
                if (block) {
                    if (!block.hasAttribute("tabindex")) {
                        block.tabIndex = -1;
                    }
                    block.focus({ preventScroll: true });
                }
                // After the focus, so the ring is drawn by the transaction that selects the card.
                selectEmbed(this.view, card, { focus: false });
            };

            destroy(): void {
                this.view.dom.removeEventListener("pointerdown", this.down, true);
                this.view.dom.removeEventListener("touchstart", this.hide, true);
                this.view.dom.removeEventListener("mousedown", this.hide, true);
                this.view.dom.removeEventListener("click", this.click, true);
            }
        }
    );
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
    landAt(view, edge === "start" ? target.from : target.to);
    return true;
}

/**
 * The same landing, at an offset rather than at an edge of a line.
 *
 * The caller that needs it is the margin (`margin-click.ts`): a click level with the *third visual
 * row* of a wrapped paragraph means that row, and a line number would have thrown that away and gone
 * to the top of the paragraph. Everything else about arriving is unchanged — a card is selected
 * rather than typed into, and any card that was selected is let go of.
 */
export function landAt(view: EditorView, pos: number): void {
    const embed = blockEmbedLine(view.state.doc, pos);
    if (embed) {
        selectEmbed(view, embed);
        return;
    }
    view.dispatch({
        selection: EditorSelection.cursor(pos),
        effects: setSelected.of(null),
        scrollIntoView: true
    });
    view.focus();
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
 * **Typing with a card selected writes after it**, on a line of its own — what Enter and then the
 * keystroke would have done ({@link openLineAfter}), in one.
 *
 * Without this the character would land wherever the caret happens to be parked — on the line below
 * the card, or at the end of the paragraph above it — which is a keystroke going somewhere the user
 * was not looking, and it can never go *into* the card: its source is a uuid, and half a uuid is a
 * paragraph. It used to replace the card, the way typing over a selected word does; but a card is an
 * object somebody put on the page, and a picture vanishing because a key was pressed after clicking it
 * is not what anybody meant by starting to write (2026-10-02).
 */
function typeOverEmbed(): Extension {
    const typeAfter = (view: EditorView, text: string): boolean => {
        const line = selectedEmbed(view.state);
        if (!line || view.state.readOnly) {
            return false;
        }
        view.dispatch({
            changes: { from: line.to, insert: `\n${text}` },
            selection: EditorSelection.cursor(line.to + 1 + text.length),
            effects: setSelected.of(null),
            userEvent: "input.type",
            scrollIntoView: true
        });
        return true;
    };
    return [
        EditorView.inputHandler.of((view, _from, _to, text) => typeAfter(view, text)),
        /**
         * **And from the key itself**, because the input may never come.
         *
         * A card that is the whole of the editor — an image pasted into an empty composer, which ADR
         * 0084 lets fill it — leaves the caret parked on the card's own line ({@link park}), and that
         * line is one atomic widget: the browser holds no text selection at all, so a keystroke fires
         * `keydown` and nothing after it, no `beforeinput`, no DOM change for the handler above to
         * read. What was typed simply vanished (reported 2026-10-13, measured with
         * `.measure/paste-type.mjs`: five keys, five keydowns, an unchanged document).
         *
         * So a key that writes a character is written from here, after the card. A key an input
         * method is composing with (`Process`, or Android's `Unidentified` with keyCode 229) carries
         * no character yet: the line is opened instead, and the caret put on it, so the composition
         * has somewhere to land. A shortcut — Ctrl or ⌘ without AltGr — is left alone.
         */
        EditorView.domEventHandlers({
            keydown(event, view) {
                if (!selectedEmbed(view.state) || view.state.readOnly || event.isComposing || event.metaKey) {
                    return false;
                }
                if (event.ctrlKey && !event.altKey) {
                    return false;
                }
                if (event.key === "Process" || event.key === "Unidentified" || event.keyCode === 229) {
                    openLineAfter(view);
                    return false;
                }
                // One character — `Enter`, `ArrowUp` and `Backspace` are names, and have handlers of their own.
                if ([...event.key].length !== 1) {
                    return false;
                }
                if (!typeAfter(view, event.key)) {
                    return false;
                }
                event.preventDefault();
                return true;
            }
        })
    ];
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

/**
 * **Taking the focus with the caret on a card's line selects that card.**
 *
 * The one way onto that line no transaction reports: an editor nobody has touched has its caret at
 * position 0, which is *in front of* the card when the text starts with one — and focusing it (tabbing
 * in, a chat composer focused when its room opens) moves nothing, so {@link caretPutOnACard} is never
 * asked. What was drawn was the caret before the first embed, which is not a place (reported
 * 2026-09-16). The field was deliberately left empty until somebody selects something; taking the
 * focus is that somebody.
 */
function selectCardUnderCaret(view: EditorView): void {
    const state = view.state;
    const head = state.selection.main;
    if (!head.empty || state.field(selectedEmbedField, false) !== null) {
        return;
    }
    const card = blockEmbedLine(state.doc, head.head);
    if (card) {
        view.dispatch({ selection: EditorSelection.cursor(park(state, card)), effects: setSelected.of(card.from) });
    }
}

function onlySelectionOnThePage(): Extension {
    return [
        // The claim goes out on focus, from CodeMirror's own handler on `contentDOM` — `focus` does
        // not bubble, so this fires for the editor that took it and for no ancestor of it.
        EditorView.domEventHandlers({
            focus: (_event, view) => {
                document.dispatchEvent(new CustomEvent(CLAIM, { detail: view.contentDOM }));
                selectCardUnderCaret(view);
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
            // And on focus, because the ring is a statement about *this* editor's selection and
            // {@link covered} now says so. `focusChanged` is the only update a blur produces: the
            // state is untouched, the widgets are untouched, and without this the class stays on.
            if (claimed || update.focusChanged || update.selectionSet || update.docChanged || update.viewportChanged) {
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
        return focusIsInside(view);
    }
    return state.selection.ranges.some((range) => !range.empty && range.from <= line.from && range.to >= line.to);
}

/**
 * Whether the focus is in **this editor** — the condition on the ring above, and the whole of a report
 * from 2026-09-04: a chat composer holding one embedded message and nothing else, sitting there with a
 * blue ring round the card while the caret was somewhere else entirely.
 *
 * The card really was selected, and that is not the same thing as it being worth drawing. A composer
 * that holds a card and no line to type on has nowhere to park the caret (see {@link cardUnder}), so
 * the field is set the moment anything resolves a position onto that line — and it is released only
 * when *another editor* claims the focus ({@link onlySelectionOnThePage}). Clicking on the sidebar, a
 * tab, or the page around the box claims nothing, so the ring stayed up for the rest of the session.
 *
 * Asked of the marking rather than of the field, deliberately: what the ring says is "the selection is
 * here", and an editor nobody is in has no selection to show — but Backspace and a keystroke still act
 * on the card the moment the focus comes back, which is what the field is for and what a `blur` that
 * cleared it would have thrown away. The ⋯ button on the card and a container mounted inside it are
 * both *in* the editor, so using either keeps the ring.
 *
 * `getRootNode().activeElement` rather than `document.activeElement`: this editor is usually inside a
 * plugin's shadow root, and from in there `document.activeElement` is the outermost host — an ancestor
 * of the editor, never a descendant, so the question would answer "no" for an editor being typed in.
 */
function focusIsInside(view: EditorView): boolean {
    const root = view.dom.getRootNode() as Document | ShadowRoot;
    const active = root.activeElement;
    return active !== null && view.dom.contains(active);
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

/**
 * Block embeds as single selectable objects: the selected-card state, its ring, the parked caret, and
 * the rules that keep one selection on the page. See the module comment.
 */
export function embedSelection(): Extension {
    return [
        selectedEmbedField,
        showSelected,
        parkedCaret,
        selectionClass(),
        onlySelectionOnThePage(),
        touchSelectsFirst(),
        typeOverEmbed(),
        // Above the default keymap, which would otherwise move the parked caret — clearing the
        // selection — or eat the line break above the card.
        Prec.high(
            keymap.of([
                { key: "ArrowLeft", run: (view) => moveOut(view, -1) },
                { key: "ArrowUp", run: (view) => moveOut(view, -1) },
                { key: "ArrowRight", run: (view) => moveOut(view, 1) },
                { key: "ArrowDown", run: (view) => moveOut(view, 1) },
                // `shift` as well as `run`, and it is not a nicety: the *only* keystroke that reaches
                // a selected card and is not handled here goes to whatever else has bound it, which
                // acts on the **parked** caret — a position chosen so the DOM can hold it, not one
                // anybody is looking at. A composer binds Shift-Enter to `insertNewlineAndIndent`
                // (`submit.ts`) and the default keymap binds it too, so in a box holding one card the
                // new line arrived *above* it, and below the last card of a page it landed at the end
                // of the paragraph before. Reported 2026-09-04, of a chat message and of a page.
                { key: "Enter", run: (view) => openLineAfter(view), shift: (view) => openLineAfter(view) },
                { key: "Backspace", run: (view) => removeSelected(view) || selectNeighbour(view, -1) },
                { key: "Delete", run: (view) => removeSelected(view) || selectNeighbour(view, 1) }
            ])
        )
    ];
}

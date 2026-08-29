import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";

/**
 * The line that says where a **block** is about to land, and the one rule for working out which line
 * that is.
 *
 * Two things drop blocks into a document and they used to disagree about how it looks. `block-drag.ts`
 * — a section picked up by its grip and reordered in the page — has always drawn a rule between two
 * blocks, which is what the gesture means. A **container** arriving from anywhere else (the sidebar, a
 * card in another editor, a cell of a table on the same page) drew CodeMirror's **text caret**: a thin
 * bar between two characters, offered in the middle of a word, promising an insertion that cannot
 * happen. Reported on 2026-08-27 as "it shows a cursor at arbitrary insert positions like for text,
 * not the blue lines in between where it would actually be inserted".
 *
 * The caret was not lying about the old behaviour, which is the part worth keeping in mind: an embed
 * really was written at the exact character under the pointer, splitting the line it landed in. Both
 * halves are fixed together — the promise and the thing promised — because fixing either alone leaves
 * the editor telling a different lie.
 *
 * A **reference** (shift) is still a caret, and correctly: it is a word, it goes in the sentence, and
 * a rule between two blocks would be the wrong promise for it.
 */

/** Where the block would land: a line number, `doc.lines + 1` for "after everything", or null. */
const setBlockDropLine = StateEffect.define<number | null>();

/**
 * The line under the pointer, in the sense a block drop means: above the line it is in if the pointer
 * is in that line's top half, below it otherwise.
 *
 * The **imprecise** `posAtCoords` — `false` as the second argument — because this is asked for
 * pointers in the margin either side of the text and below the last line, where the precise form
 * answers null and the indicator would blink out exactly where a drop still works. Its answer for a
 * point under the last line is the end of the document, which is where somebody pointing there means.
 */
export function insertionLineAt(view: EditorView, event: { clientX: number; clientY: number }): number | null {
    // **By height, not by position.** Which two blocks a block lands between is a question about the
    // pointer's y and nothing else, and `posAtCoords` — even the imprecise form, which is meant never
    // to answer null — does answer null for a point level with a **card**: the line there is replaced
    // by a widget, so there is no text to estimate a column in. Every such point is in the margin
    // beside a card, which is where the answer was `null`, the rule was taken down, and a container
    // held out there promised nothing at all. Reported 2026-08-29 as "there should be the blue line".
    const y = event.clientY - view.documentTop;
    const block = view.lineBlockAtHeight(y);
    const line = view.state.doc.lineAt(block.from);
    // **An empty line is one gap, not two.** Above it and below it are the same place — the same
    // character position, the same result — so offering both draws two rules for one outcome and asks
    // a question with one answer. It is most obvious in an empty table cell, which is nothing *but* an
    // empty line: the pointer crossing its middle flipped the rule from one edge to the other and
    // neither meant anything different (reported 2026-08-27).
    if (line.text.trim() === "") {
        return line.number;
    }
    return y < (block.top + block.bottom) / 2 ? line.number : line.number + 1;
}

/** Where that line number puts the text: the start of the line, or the end of the document. */
export function insertionPosFor(state: EditorState, line: number): number {
    return line > state.doc.lines ? state.doc.length : state.doc.line(line).from;
}

/** The mark itself — the same two classes the grip drag draws, so one gesture cannot look like two. */
function decorationsFor(state: EditorState, line: number | null): DecorationSet {
    if (line === null) {
        return Decoration.none;
    }
    const atEnd = line > state.doc.lines;
    const target = state.doc.line(atEnd ? state.doc.lines : line);
    return Decoration.set(
        Decoration.line({ class: atEnd ? "cm-note-block-drop-after" : "cm-note-block-drop-before" }).range(target.from)
    );
}

/**
 * Holds the line, and draws it.
 *
 * Cleared by any document change: a drag cannot survive an edit, and a line number held across one
 * would point at whatever had moved into its place.
 */
const dropLineField = StateField.define<{ line: number | null; decorations: DecorationSet }>({
    create: () => ({ line: null, decorations: Decoration.none }),
    update(value, transaction) {
        if (transaction.docChanged) {
            return { line: null, decorations: Decoration.none };
        }
        let line = value.line;
        for (const effect of transaction.effects) {
            if (effect.is(setBlockDropLine)) {
                line = effect.value;
            }
        }
        return line === value.line ? value : { line, decorations: decorationsFor(transaction.state, line) };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations)
});

/** Shows the line, or takes it away. Cheap to call on every `dragover`: a repeat is a no-op. */
export function showBlockDropLine(view: EditorView, line: number | null): void {
    // Registered before it is drawn, and on every call rather than only on a change: what the
    // register is about is *this* `dragover` — see {@link theOnlyRule}.
    if (line === null) {
        ruleGone(view);
    } else {
        theOnlyRule(view, () => showBlockDropLine(view, null));
    }
    if ((view.state.field(dropLineField, false)?.line ?? null) === line) {
        return;
    }
    view.dispatch({ effects: setBlockDropLine.of(line) });
}

/**
 * The one rule on screen, and who takes it down.
 *
 * A page is many editors now — every cell of a table is a document (ADR 0072), an embedded page is
 * another — and one drag crosses them freely. Each draws its own promise and each is supposed to take
 * its own down: `dragleave` for a container arriving from elsewhere, the next `dragover` for a block
 * moving within its page. Neither notice arrives at the boundaries that matter.
 *
 * - **`dragleave` never comes when the pointer leaves over a card.** The card is a widget whose
 *   `ignoreEvent()` is true, and CodeMirror drops every event that walked out of one
 *   (`eventBelongsToEditor`) — so an editor whose last word was said over an embed keeps that word.
 * - **`dragend` fires on the element the drag started from, and nowhere else.** Every *other* editor
 *   that drew a rule during the gesture still has it when the gesture is over.
 *
 * Measured on 2026-08-28, crawling a card out of the cell it was in and around the page it is on:
 * three rules at once — the cell it left, the cell under the pointer, and the page around them — and
 * two of them still there after Escape. Reported the same day as "sometimes lots of these insertion
 * positions can exist at once, in particular when dragging something in a table".
 *
 * So the promise is registered here as well as drawn there, and one invariant covers every case a
 * per-editor notice misses: **at most one rule exists, and only while somebody is claiming it for the
 * pointer where it is now.** Drawing one takes down whichever was up; a `dragover` that reaches
 * `document` unclaimed takes down the last one, which is what a pointer resting on the sidebar, the
 * shell's chrome or a plugin's own drop target means; and the end of the gesture clears whatever is
 * left. All three are read from `document`, because that is the one place every drag event goes.
 */
interface RuleOnScreen {
    /**
     * Whichever promise this is — **not** the editor it is drawn in.
     *
     * One editor has two of them: a container arriving from elsewhere (this file's field) and a block
     * of this page on its way to a new position (`block-drag.ts`), and `block-rule.ts` draws whichever
     * is set. Keyed by the view, the second one to speak overwrote the first's registration and then
     * cancelled it on the way out — which is how a cell kept a rule for a whole gesture after it had
     * cleared the only promise it knew it had. Measured 2026-08-28.
     */
    owner: object;
    /** Puts it away — a different call for each half, since a block drag keeps the drag it retracts. */
    take: () => void;
}

let onScreen: RuleOnScreen | null = null;
/** The `dragover` a rule was claimed on, so the listener below can tell "still promised" from "stale". */
let claimedOn: Event | null = null;
/**
 * The event being dispatched, for {@link theOnlyRule} to stamp a claim with.
 *
 * Read from the listener below rather than passed through every caller: the claim is made four
 * handlers deep, in two files, by code that has the event but no reason to care which one it is.
 */
let currentEvent: Event | null = null;
/** The listeners are installed once and never removed: they outlive every editor that wants them. */
let watching = false;

function putAway(rule: RuleOnScreen | null): void {
    try {
        rule?.take();
    } catch {
        // The view went away mid-drag — a cell re-rendered by an edit, a pane closed. Its rule went
        // with it, which is the outcome this was asking for.
    }
}

/** Registers the rule being drawn now, and takes down the one it replaces. */
export function theOnlyRule(owner: object, take: () => void): void {
    claimedOn = currentEvent;
    if (onScreen && onScreen.owner !== owner) {
        const previous = onScreen;
        onScreen = null;
        putAway(previous);
    }
    onScreen = { owner, take };
    watchTheGesture();
}

/** Forgets a rule its owner has taken down itself, so nothing tries to take it down twice. */
export function ruleGone(owner: object): void {
    if (onScreen?.owner === owner) {
        onScreen = null;
    }
}

function watchTheGesture(): void {
    if (watching || typeof document === "undefined") {
        return;
    }
    watching = true;
    const over = (): void => {
        const rule = onScreen;
        onScreen = null;
        claimedOn = null;
        putAway(rule);
    };
    // Capture, so `currentEvent` is set before any editor's handler runs.
    document.addEventListener("dragover", (event) => (currentEvent = event), true);
    // Bubble, which for `document` is after every other listener has had its say. Nobody claimed this
    // pointer position, so nobody is promising anything for it.
    document.addEventListener("dragover", (event) => {
        currentEvent = null;
        if (claimedOn !== event) {
            over();
        }
    });
    // `dragend` always arrives, at the source. `drop` in the bubble phase as well, for a drag that
    // began outside the window and has no source here to end at — after the target's own handler,
    // which reads the line it promised before this takes it away.
    document.addEventListener("dragend", over, true);
    document.addEventListener("drop", over);
}

/** The line currently promised, so a drop can land exactly where the rule was drawn. */
export function blockDropLineOf(view: EditorView): number | null {
    return blockDropTarget(view.state);
}

/** The same question of a state, for the view plugin that draws the rule on a card (`block-rule.ts`). */
export function blockDropTarget(state: EditorState): number | null {
    return state.field(dropLineField, false)?.line ?? null;
}

/**
 * The field, and the class that silences the text caret while the rule is up.
 *
 * CodeMirror's `dropCursor` draws on any `dragover` whose default is prevented — it asks nothing about
 * what is being dragged — so without this the caret and the rule are on screen together, saying two
 * different things about one drop. Hidden in CSS rather than by dropping the extension, because the
 * same editor still wants the caret a moment later for text and for a shift-held reference.
 */
export function blockDropLine(): Extension {
    return [
        dropLineField,
        EditorView.editorAttributes.compute([dropLineField], (state): Record<string, string> =>
            state.field(dropLineField).line === null ? {} : { class: "cm-note-block-dropping" }
        )
    ];
}

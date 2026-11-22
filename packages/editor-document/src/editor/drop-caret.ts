import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from "@codemirror/view";
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { blockEmbedLine } from "./embed-select.js";

/**
 * The caret that says where a drop will land, and it is **this package's** rather than CodeMirror's.
 *
 * `dropCursor()` does the same job and was what this editor used. It asks `posAtCoords(…, true)` — the
 * *precise* form — which answers `null` for a point on a line with no text under it. A line with no
 * text under it is the whole of an empty box, so the promise disappeared exactly where somebody was
 * most likely to be making it: dragging a container into the agent's composer to ask about it. The
 * caret appeared on the four pixels of padding above the line, on the way in, and went out again the
 * moment the pointer was properly inside the field. Reported 2026-08-29:
 *
 * > when dropping of a container on the agent chatbox, it has the annoying bug that the cursor is
 * > shown when I enter the text field, but no longer when I move in there — documents had this in the
 * > past, too
 *
 * Measured the same day on an empty composer: `posAtCoords(…, true)` `null` at every x across the
 * line, `posAtCoords(…, false)` `0` at every one of them.
 *
 * The imprecise form never answers null — past the end of the text it estimates a column from the
 * character width — and it is already what every drop in this package *inserts* at (`text-drag.ts`,
 * `insertionLineAt`, `containers.ts`). So the caret and the drop now answer one question with one
 * call, which is the other half of this: before, the two could disagree, and the caret was the one
 * that went quiet about it.
 *
 * Everything else is CodeMirror's design, including the class name — `.cm-dropCursor` is what the
 * base theme and `style.css` both paint, and what `cm-note-block-dropping` hides while a block rule
 * is promising something else about the same drop (ADR 0012).
 */
const setDropCaret = StateEffect.define<number | null>();

/** Where the caret is; `null` while nothing is over this editor. */
const dropCaretPos = StateField.define<number | null>({
    create: () => null,
    update(pos, tr) {
        // Mapped through the document's own changes, so a caret held while something else edits the
        // text — a collaborator, an async insert — stays where it was pointing.
        let next = pos === null ? null : tr.changes.mapPos(pos);
        for (const effect of tr.effects) {
            if (effect.is(setDropCaret)) {
                next = effect.value;
            }
        }
        return next;
    }
});

/**
 * Where a drop at this point would land.
 *
 * The one call every drop in the product should be making, and never `null`: an answer of "nowhere"
 * for a pointer that is plainly over the text is not one a drop handler can do anything useful with,
 * and the two that tried fell back to *the cursor's* position — which is to say they put the thing
 * somewhere the person had not pointed at, and did it silently.
 */
export function dropPointAt(view: EditorView, event: { clientX: number; clientY: number }): number {
    const at = view.posAtCoords({ x: event.clientX, y: event.clientY }, false) ?? view.state.selection.main.head;
    return besideACard(view, at, event.clientY) ?? at;
}

/**
 * The nearest position **outside** the card, for a point that resolved onto one — and null for a
 * point that did not, which is nearly every point.
 *
 * A card is a page-high object drawn for one line of source, so `posAtCoords` answers with a position
 * *inside* `!embed[<uuid>]{mode=embed}` for anything aimed anywhere on it — the room to the right of a
 * narrow table, the strip beside it, the middle of the card. Two things then went wrong with one
 * cause. The caret drawn there is as tall as the position it points at, which is the whole card: a
 * two-pixel bar down its left edge, reported 2026-08-29 as "I would not call this fixed". And a drop
 * taken there splices text into the middle of a uuid, which is the card silently becoming a paragraph
 * of markup — the hazard `placeEmbed` has a guard of its own for.
 *
 * Both stop being possible if the *point* is never inside a card. Above the middle of it means before
 * it and below means after it, which is what a person dragging something at a card means and what the
 * block rule (ADR 0012) has always promised for the same gesture.
 */
function besideACard(view: EditorView, pos: number, clientY: number): number | null {
    const line = blockEmbedLine(view.state.doc, pos);
    if (!line) {
        return null;
    }
    const block = view.lineBlockAt(line.from);
    // In the editor's own coordinates: `lineBlockAt` measures from the top of the document and the
    // pointer is in the window, and the space above the text is not small.
    const below = clientY - view.documentTop > (block.top + block.bottom) / 2;
    // The **edge** of the card rather than the line beyond it. A position between two blocks belongs
    // to both, and whoever inserts there is the one that knows whether a newline goes with it
    // (`placeEmbed` does, and so does `textLanding`); walking on to the next line of prose would send
    // a drop aimed between two cards past the second of them.
    const edge = below ? line.to : line.from;
    return edge === pos ? null : edge;
}

/**
 * Draws the caret for a point, from a handler whose events the editor never sees.
 *
 * The margins either side of the text and the space around a card are `.cm-scroller` rather than
 * `.cm-content`, so CodeMirror discards a `dragover` there before any observer runs — and those are
 * exactly the places `marginDrop` and `marginText` exist to accept a drop in. Both call this, so what
 * is promised out there is what is promised over the text.
 */
export function showDropCaret(view: EditorView, event: { clientX: number; clientY: number }): void {
    moveCaret(view, dropPointAt(view, event));
}

/** The drag has gone somewhere else: the promise comes down. */
export function hideDropCaret(view: EditorView): void {
    moveCaret(view, null);
}

function moveCaret(view: EditorView, pos: number | null): void {
    if (view.state.field(dropCaretPos, false) !== pos) {
        view.dispatch({ effects: setDropCaret.of(pos) });
    }
}

/** The bar itself, measured and placed the way CodeMirror places its own. */
class DropCaret implements PluginValue {
    private caret: HTMLElement | null = null;
    private readonly measure = {
        read: (): Placement | null => this.placement(),
        write: (at: Placement | null): void => this.place(at)
    };

    constructor(private readonly view: EditorView) {}

    update(update: ViewUpdate): void {
        const pos = update.state.field(dropCaretPos);
        if (pos === null) {
            this.caret?.remove();
            this.caret = null;
            return;
        }
        if (!this.caret) {
            this.caret = this.view.scrollDOM.appendChild(document.createElement("div"));
            this.caret.className = "cm-dropCursor";
        }
        // `geometryChanged` as well as the position: the pointer standing still while the box grows a
        // line is the same question asked again.
        if (update.startState.field(dropCaretPos) !== pos || update.docChanged || update.geometryChanged) {
            this.view.requestMeasure(this.measure);
        }
    }

    destroy(): void {
        this.caret?.remove();
    }

    /** Read: where the position is, in the scroller's own coordinates. */
    private placement(): Placement | null {
        const pos = this.view.state.field(dropCaretPos);
        const rect = pos === null ? null : this.view.coordsAtPos(pos);
        if (!rect || pos === null) {
            return null;
        }
        const outer = this.view.scrollDOM.getBoundingClientRect();
        const bar = this.bar(pos, rect);
        return {
            left: bar.left - outer.left + this.view.scrollDOM.scrollLeft * this.view.scaleX,
            top: bar.top - outer.top + this.view.scrollDOM.scrollTop * this.view.scaleY,
            height: bar.height
        };
    }

    /**
     * How tall the bar is, which is **a line** even where the position it points at is a page.
     *
     * A position on a card's line measures as the whole card, because the card is what is drawn
     * there — so the caret was a two-pixel line down the entire left edge of an embedded document,
     * reported on 2026-08-29 with a screenshot of one. {@link besideACard} keeps the position out of
     * the middle of a card, and this keeps its two edges honest as well: a promise between two blocks
     * looks like every other promise between two blocks, at the top or the bottom of the card
     * depending which edge of it is being pointed at.
     */
    private bar(pos: number, rect: { left: number; top: number; bottom: number }): Bar {
        const line = blockEmbedLine(this.view.state.doc, pos);
        const full = rect.bottom - rect.top;
        if (!line || full <= this.view.defaultLineHeight) {
            return { left: rect.left, top: rect.top, height: full };
        }
        const height = this.view.defaultLineHeight;
        const after = pos === line.to;
        // Down the same edge either way. The *end* of a card's line measures at the far right of the
        // card, because that is where the line ends on screen, and a bar in the bottom-right corner
        // is not where anybody reads "it goes here" — the top-left and the bottom-left are.
        const start = after ? this.view.coordsAtPos(line.from) : null;
        return { left: start?.left ?? rect.left, top: after ? rect.bottom - height : rect.top, height };
    }

    /** Write: and there it is. Off the side of the world when the position cannot be measured. */
    private place(at: Placement | null): void {
        if (!this.caret) {
            return;
        }
        const { scaleX, scaleY } = this.view;
        if (!at) {
            this.caret.style.left = "-100000px";
            return;
        }
        this.caret.style.left = `${at.left / scaleX}px`;
        this.caret.style.top = `${at.top / scaleY}px`;
        this.caret.style.height = `${at.height / scaleY}px`;
    }
}

interface Bar {
    left: number;
    top: number;
    height: number;
}

interface Placement {
    left: number;
    top: number;
    height: number;
}

/**
 * Observers, not handlers: what the caret says is never a reason for anybody else not to be told
 * about the drag. Whether the drop is taken at all is decided in `containers.ts`, `text-drag.ts` and
 * the plugins, and this draws for all of them.
 */
const follow = EditorView.domEventObservers({
    dragover(event, view) {
        showDropCaret(view, event);
    },
    dragleave(event, view) {
        // Only when the pointer has really gone. `dragleave` fires for every hop between the elements
        // inside the content as well — CodeMirror's own version clears on those and redraws on the
        // `dragover` that follows, which is a caret that blinks all the way down a page.
        const going = event.relatedTarget;
        if (!(going instanceof Node) || !view.contentDOM.contains(going)) {
            hideDropCaret(view);
        }
    },
    dragend(_event, view) {
        hideDropCaret(view);
    },
    drop(_event, view) {
        hideDropCaret(view);
    }
});

/**
 * **The drag is over, wherever it ended** — and where it ended is very often somewhere this editor is
 * never told about.
 *
 * `follow` above is a set of `domEventObservers`, which CodeMirror runs only for events it considers
 * its own: `eventBelongsToEditor` walks up from the target and drops anything that came out of a
 * widget that ignores events. A card is exactly that (`EmbedWidget.ignoreEvent`), so a drag released
 * *on* a card — or on another editor, or on the shell's pane, or cancelled with Escape while the
 * pointer stood over one — fires a `drop` and a `dragend` that this editor never hears. The bar was
 * then left on screen with the drag long over: 2026-08-29, a container dropped near a card, and a
 * two-pixel line down that card's side for the rest of the session.
 *
 * A drag can only end once, so the end is arbitrated where every drag can be seen. Capture, because a
 * handler in a shadow root may stop the event before it bubbles this far, and taking a caret down
 * cannot affect what anybody else does with the drop — the landing is read from the pointer, not
 * from here.
 */
function endsAnywhere(): Extension {
    return ViewPlugin.define((view) => {
        const clear = (): void => hideDropCaret(view);
        window.addEventListener("drop", clear, true);
        window.addEventListener("dragend", clear, true);
        return {
            destroy(): void {
                window.removeEventListener("drop", clear, true);
                window.removeEventListener("dragend", clear, true);
            }
        };
    });
}

/**
 * This package's replacement for CodeMirror's `dropCursor()`: a drop caret that also shows on lines with
 * no text under the pointer. See the module comment.
 */
export function dropCaret(): Extension {
    return [dropCaretPos, ViewPlugin.define((view) => new DropCaret(view)), follow, endsAnywhere()];
}

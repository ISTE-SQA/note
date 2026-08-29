import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from "@codemirror/view";
import { StateEffect, StateField, type Extension } from "@codemirror/state";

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
 * is promising something else about the same drop (ADR 0081).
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
    return view.posAtCoords({ x: event.clientX, y: event.clientY }, false) ?? view.state.selection.main.head;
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
        if (!rect) {
            return null;
        }
        const outer = this.view.scrollDOM.getBoundingClientRect();
        return {
            left: rect.left - outer.left + this.view.scrollDOM.scrollLeft * this.view.scaleX,
            top: rect.top - outer.top + this.view.scrollDOM.scrollTop * this.view.scaleY,
            height: rect.bottom - rect.top
        };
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

export function dropCaret(): Extension {
    return [dropCaretPos, ViewPlugin.define((view) => new DropCaret(view)), follow];
}

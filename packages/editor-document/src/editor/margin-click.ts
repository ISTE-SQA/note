import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { blockEmbedLine, landAt } from "./embed-select.js";

/**
 * **The strip either side of the text is the page**, so a press there lands on the line beside it.
 *
 * This editor gives its content a measure (`max-width: min(--note-measure, 100% - 3rem)`,
 * `style.css`) so prose stays readable, and CodeMirror registers its handlers on that element. In a
 * pane wider than the measure what is left down each side is visibly the document and reaches nothing
 * — the same hole `marginDrop` fills for a drag (`containers.ts`), reported again on 2026-08-28 for
 * the pointer:
 *
 * - **To the left, nothing happened at all.** Not for text either: the caret stayed where it was, and
 *   the editor quietly lost focus.
 * - **To the right, a text line worked and a card did not.** Chrome resolves a press past the end of a
 *   line to that line's end, which is the right answer for a paragraph and impossible for an embed:
 *   the whole line is one atomic widget, so the nearest position the DOM can hold is the line *after*
 *   the card, and clicking level with a table put the caret underneath it.
 *
 * A table is where both of those hurt most, because a table is as wide as its columns
 * (`embedSize: "natural"`) and a wide one leaves no space beside it *inside* the measure — so the
 * space beside a table is the margin, always, and neither half of `widgets.ts`'s `selectOnClick` can
 * ever see it. Selecting the whole grid had no gesture at all.
 *
 * ## Two answers, because the margin covers two kinds of line
 *
 * **A card is selected**, which is what a press beside one means everywhere else in this editor —
 * `selectOnClick` for the room inside the measure, ↑/↓ for the keyboard — and what makes the next
 * Backspace take the table rather than a letter of the paragraph under it.
 *
 * **A text line takes the press itself.** Not by dispatching a selection, but by handing CodeMirror
 * the same event with its x pulled to the edge of the content: that way one press is one press, and
 * everything the editor already does with it — a drag that selects, a double-click that takes a word,
 * a triple-click that takes the line, Shift to extend — follows from the same place it does anywhere
 * else, rather than being reimplemented here badly. A dispatched caret was the first version of this
 * and it silently took drag-select away from the right-hand margin, where the browser had been
 * providing it all along.
 *
 * The forwarded press cannot come back round: it is dispatched *on* the content, and everything below
 * stands back from a press that landed there.
 */
export function marginClick(): Extension {
    return ViewPlugin.define((view) => {
        const onMouseDown = (event: MouseEvent): void => {
            // The primary button only. Middle is paste on X11 and right is the context menu, and
            // neither is this editor's to reinterpret.
            if (event.defaultPrevented || event.button !== 0) {
                return;
            }
            const target = event.target;
            // Anything the editor can already hear about, including every press inside a card — a
            // shadow root retargets to its host, which is in the content like any other element.
            // This is also what stops the forwarded event below from arriving back here.
            if (target instanceof Node && view.contentDOM.contains(target)) {
                return;
            }
            const box = view.contentDOM.getBoundingClientRect();
            const side = event.clientX < box.left ? -1 : event.clientX > box.right ? 1 : 0;
            if (side === 0) {
                return;
            }
            // A pixel inside the content rather than on its edge: `posAtCoords` answers about a point,
            // and a point exactly on the boundary belongs to whichever side rounding puts it.
            const x = side < 0 ? box.left + 1 : box.right - 1;
            // The imprecise form, which never answers null: the whole question here is "the line level
            // with this press", and the y is the only part of the press that is inside the text at all.
            const pos = view.posAtCoords({ x, y: event.clientY }, false);
            const card = blockEmbedLine(view.state.doc, pos);
            event.preventDefault();
            if (card) {
                landAt(view, card.from);
                return;
            }
            view.focus();
            view.contentDOM.dispatchEvent(
                new MouseEvent("mousedown", {
                    bubbles: true,
                    cancelable: true,
                    composed: true,
                    view: event.view,
                    detail: event.detail,
                    clientX: x,
                    clientY: event.clientY,
                    screenX: event.screenX,
                    screenY: event.screenY,
                    button: event.button,
                    buttons: event.buttons,
                    ctrlKey: event.ctrlKey,
                    shiftKey: event.shiftKey,
                    altKey: event.altKey,
                    metaKey: event.metaKey
                })
            );
        };

        const dom = view.scrollDOM;
        dom.addEventListener("mousedown", onMouseDown);
        return {
            destroy(): void {
                dom.removeEventListener("mousedown", onMouseDown);
            }
        };
    });
}

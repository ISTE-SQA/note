import { syntaxTree } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";

/**
 * Ticking a checkbox.
 *
 * The rendered checkbox is a widget standing in for `[ ]` in the source, so clicking it cannot toggle
 * a piece of view state — there is none. It edits the document, exactly as typing an `x` between the
 * brackets would, which is what makes the change sync, undo and persist like every other edit.
 *
 * ## A finger ticks on the way up, and the tap never happens
 *
 * A box is inside the editor's text, and on Android a tap anywhere inside a focused text asks for the
 * keyboard: Chrome turns the touch into a tap and, once the page has handled it, shows the keyboard for
 * whatever editable has the focus. So ticking an item on a list somebody had been writing — keyboard
 * put away to read it back — brought the keyboard up over the list (reported 2026-10-05). Cancelling the
 * `mousedown` does not reach that: it is the tap that asks, after the page is done with it.
 *
 * So a finger is answered at `touchend`, and the `touchend` is cancelled — which is the one thing that
 * stops Chrome making a tap of it at all: no `mousedown`, no `click`, no focus moved, no keyboard asked
 * for. Whatever the keyboard was doing it goes on doing — down stays down, and up stays up for somebody
 * ticking a box in the middle of writing. A touch that moved, or was held, is a scroll or a long press
 * and is left to the browser; once a scroll has begun the `touchend` is not cancelable anyway.
 */
export function toggleTask(): Extension {
    return [
        EditorView.domEventHandlers({
            mousedown(event, view) {
                const target = event.target;
                if (!isTask(target) || !toggle(view, target)) {
                    return false;
                }
                event.preventDefault();
                return true;
            }
        }),
        fingerTicks
    ];
}

/** How far a finger may drift, and how long it may stay, and still be a tap on the box. */
const TAP_SLOP_PX = 10;
const TAP_MS = 500;

const fingerTicks = ViewPlugin.define((view) => {
    let press: { box: HTMLInputElement; x: number; y: number; at: number } | undefined;

    const start = (event: TouchEvent): void => {
        const touch = event.touches.length === 1 ? event.touches[0] : undefined;
        press =
            touch && isTask(event.target)
                ? { box: event.target, x: touch.clientX, y: touch.clientY, at: event.timeStamp }
                : undefined;
    };
    const end = (event: TouchEvent): void => {
        const pressed = press;
        press = undefined;
        const touch = event.changedTouches[0];
        if (
            !pressed ||
            !touch ||
            !event.cancelable ||
            event.touches.length > 0 ||
            event.timeStamp - pressed.at > TAP_MS ||
            Math.hypot(touch.clientX - pressed.x, touch.clientY - pressed.y) > TAP_SLOP_PX ||
            !pressed.box.isConnected
        ) {
            return;
        }
        if (toggle(view, pressed.box)) {
            event.preventDefault();
        }
    };
    const cancel = (): void => {
        press = undefined;
    };

    const dom = view.contentDOM;
    dom.addEventListener("touchstart", start, { passive: true });
    dom.addEventListener("touchend", end, { passive: false });
    dom.addEventListener("touchcancel", cancel);
    return {
        destroy(): void {
            dom.removeEventListener("touchstart", start);
            dom.removeEventListener("touchend", end);
            dom.removeEventListener("touchcancel", cancel);
        }
    };
});

function isTask(target: EventTarget | null): target is HTMLInputElement {
    return target instanceof HTMLInputElement && target.classList.contains("cm-note-task");
}

/** Flips the marker on the box's line. False when the box no longer stands for one. */
function toggle(view: EditorView, box: HTMLInputElement): boolean {
    // `posAtDOM` lands on the widget's replaced range, not inside a real node, so the marker
    // is looked up by walking the line rather than by resolving the position.
    const range = findMarkerOnLine(view, view.posAtDOM(box));
    if (!range) {
        return false;
    }
    const current = view.state.doc.sliceString(range.from, range.to);
    view.dispatch({
        changes: { from: range.from, to: range.to, insert: current.includes(" ") ? "[x]" : "[ ]" }
    });
    return true;
}

function findMarkerOnLine(view: EditorView, pos: number): { from: number; to: number } | null {
    const line = view.state.doc.lineAt(pos);
    let found: { from: number; to: number } | null = null;
    syntaxTree(view.state).iterate({
        from: line.from,
        to: line.to,
        enter: (node) => {
            if (node.name === "TaskMarker" && !found) {
                found = { from: node.from, to: node.to };
            }
        }
    });
    return found;
}

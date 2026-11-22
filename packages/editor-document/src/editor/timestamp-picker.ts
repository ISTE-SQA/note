import type { EditorView } from "@codemirror/view";
import { timestampMarkup, type TimestampFormat } from "@note/editor-model";
import { mountWithPortal } from "@note/ui/lib/mount";
import { closeMenu } from "./menu.js";
import TimestampPicker from "./TimestampPicker.vue";

export { FORMAT_ORDER, nextQuarter, readMoment } from "./timestamp-moment.js";

/**
 * Opens the timestamp picker (`TimestampPicker.vue`) at the caret, from `/time` and from a click on a
 * pill.
 *
 * It replaced a menu of seven rows — the moment `/time` was followed by, in each format — which was
 * fine for somebody who already knew what to type and useless to anybody who did not (reported
 * 2026-09-21). The picker is Vue because its day and time are the calendar's own fields
 * (`@note/ui/date-time`); the rest of the editor stays CodeMirror and plain DOM.
 *
 * **Mounted as an app of its own** (`mountWithPortal`): a CodeMirror command has no component tree to
 * render into, and the month and the time list must portal into the plugin's root, not `body`.
 */

export interface TimestampPickerOptions {
    /** The moment to start on; the next quarter hour when absent. */
    time?: number;
    format?: TimestampFormat;
    /** What the words field starts with — what was typed after `/time`. */
    query?: string;
    /** Whether this replaces a timestamp that is there, which changes the button and the caret. */
    editing?: boolean;
    /** For tests. */
    now?: Date;
}

let open: { unmount: () => void; holder: HTMLElement } | undefined;

/** Unmounts the open timestamp picker and removes its holder. Safe when none is open. */
export function closeTimestampPicker(): void {
    const current = open;
    open = undefined;
    current?.unmount();
    current?.holder.remove();
}

/**
 * Opens the picker at `from`, and on Insert replaces `from`–`to` with the markup.
 *
 * A new timestamp is followed by a space and leaves the caret after it, to go on typing. A changed one
 * is replaced exactly and leaves the caret where it was, so the paragraph it is in is not put under
 * edit and turned back into markup.
 */
export function openTimestampPicker(
    view: EditorView,
    from: number,
    to: number,
    options: TimestampPickerOptions = {}
): void {
    closeTimestampPicker();
    closeMenu();

    const caret = view.coordsAtPos(from);
    const frame = view.contentDOM.getBoundingClientRect();
    const at = caret
        ? { x: caret.left, y: caret.top, height: caret.bottom - caret.top }
        : { x: frame.left, y: frame.top, height: 0 };

    const holder = document.createElement("div");
    holder.className = "cm-note-timepicker-holder";
    const target = view.dom.closest<HTMLElement>(".note-plugin-root") ?? view.dom;
    target.appendChild(holder);

    const done = (): void => {
        closeTimestampPicker();
        view.focus();
    };
    const pick = (time: number, format: TimestampFormat): void => {
        const markup = timestampMarkup(time, format);
        const text = options.editing ? markup : `${markup} `;
        done();
        view.dispatch({
            changes: { from, to, insert: text },
            ...(options.editing ? {} : { selection: { anchor: from + text.length }, scrollIntoView: true }),
            userEvent: "input.timestamp"
        });
    };

    const unmount = mountWithPortal(TimestampPicker, { ...options, at, onPick: pick, onClose: done }, holder, target);
    open = { unmount, holder };
}

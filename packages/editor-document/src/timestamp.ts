import { formatTimestamp, relativeRefreshMs, type TimestampFormat } from "@note/editor-model";

/**
 * A `<t:…>` on screen: the words, the exact moment on hover, and — for `R` — words that keep up.
 *
 * Shared by live preview's widget and the read-only renderer, so a timestamp in a document and the
 * same one in a chat message are one element drawn one way. A `<time>`, as gazzodown draws it, and
 * hovered the way `@note/ui`'s `RelativeTime` is — the full local date and time in `data-tip`, the
 * shell's one tooltip (ADR 0018), rather than the browser's `title`.
 */
export function drawTimestamp(element: HTMLElement, time: number, format: TimestampFormat): void {
    element.className = "note-timestamp";
    element.setAttribute("datetime", new Date(time).toISOString());
    element.dataset.tip = new Date(time).toLocaleString();
    element.textContent = formatTimestamp(time, format);
    if (format === "R") {
        keepRelative(element, time);
    }
}

/**
 * Every relative timestamp on screen, and when each next needs its words redone.
 *
 * One timer for all of them rather than one each — a long chat can hold dozens — which sleeps until
 * the soonest is due, at the cadence gazzodown uses (`relativeRefreshMs`). An element that has left
 * the document is dropped on the next pass; nothing has to remember to unregister it, which is what
 * makes this usable from a CodeMirror widget, whose DOM is thrown away without notice.
 */
const relative = new Map<HTMLElement, { time: number; due: number }>();
let timer: ReturnType<typeof setTimeout> | undefined;

function keepRelative(element: HTMLElement, time: number): void {
    relative.set(element, { time, due: Date.now() + relativeRefreshMs(time) });
    schedule();
}

function schedule(): void {
    if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
    }
    if (relative.size === 0) {
        return;
    }
    let soonest = Infinity;
    for (const entry of relative.values()) {
        soonest = Math.min(soonest, entry.due);
    }
    timer = setTimeout(tick, Math.max(0, soonest - Date.now()));
}

function tick(): void {
    timer = undefined;
    const now = Date.now();
    for (const [element, entry] of relative) {
        // Not yet connected is not gone: a widget is built before CodeMirror puts it in the page.
        // Only an element that was drawn and has since left is dropped.
        if (!element.isConnected) {
            if (entry.due <= now) {
                relative.delete(element);
            }
            continue;
        }
        if (entry.due <= now) {
            const words = formatTimestamp(entry.time, "R", now);
            if (element.textContent !== words) {
                element.textContent = words;
            }
            entry.due = now + relativeRefreshMs(entry.time, now);
        }
    }
    schedule();
}

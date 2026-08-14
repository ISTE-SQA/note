import { EditorSelection, Prec, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ViewPlugin, keymap } from "@codemirror/view";
import { decodeEmbed } from "@note/editor-model";
import { EMBED_ENTRY_ATTRIBUTE, EMBED_EXIT_EVENT, type EmbedEdge, type EmbedExitDetail } from "@note/plugin-api";

/**
 * Arrow keys walk **into** an embedded container, and back out of it (§7.1).
 *
 * A block embed replaces its whole line, and a replaced line is one atomic step — so ↓ used to jump
 * clean over an embedded table as if it were a horizontal rule. It is not a rule: it is a grid full
 * of text, and the line above it is where you are when you want to be in its first cell.
 *
 * Both directions go through the DOM contract in `@note/plugin-api`: the container marks its first
 * and last caret stop, and announces when the caret leaves. A container that marks nothing is stepped
 * over exactly as before, so this is an improvement where it is implemented and nothing where it is
 * not.
 */

/** Which line an arrow key is about to reach, or null when the movement stays on this one. */
function nextLine(view: EditorView, direction: -1 | 1): { from: number; text: string } | null {
    const { state } = view;
    const range = state.selection.main;
    if (!range.empty) {
        return null;
    }
    const line = state.doc.lineAt(range.head);
    // Only when the arrow key is actually about to leave this line: inside a wrapped paragraph ↓
    // moves within it, and stealing that would make an embed impossible to type past.
    //
    // Asking CodeMirror where the motion lands is what makes that test right. The document line's
    // edges look like the same question and are not: a caret in the middle of a *short* line is
    // already on that line's last visual row, so ↓ leaves the line from every column, not only from
    // `line.to`. Testing the offset instead meant an embed was entered only when the caret happened
    // to sit at the end of the line above — which is where a click almost never puts it, and where
    // walking down from a longer line above puts it only by accident of the goal column. Clicking
    // above a heading and pressing ↓ therefore stepped clean over the tables under it, while
    // arriving at the same heading from below entered them, which is what "it works one way but not
    // the other" turned out to be.
    const landing = view.moveVertically(range, direction === 1);
    if (landing.head >= line.from && landing.head <= line.to) {
        return null;
    }
    const number = line.number + direction;
    if (number < 1 || number > state.doc.lines) {
        return null;
    }
    const target = state.doc.line(number);
    return { from: target.from, text: target.text };
}

/** The mount point of the embed on that line, if the line is one embed and nothing else. */
function embedHostAt(view: EditorView, text: string): HTMLElement | null {
    const ref = decodeEmbed(text);
    if (!ref || ref.mode !== "embed") {
        return null;
    }
    return view.dom.querySelector<HTMLElement>(`[data-note-embed="${CSS.escape(ref.containerId)}"]`);
}

/**
 * The first element inside an embed that has said it will take the caret.
 *
 * The search descends through shadow roots because that is where an embedded container lives: the
 * shell mounts it in one of its own, and the plugin inside mounts in another. `querySelector` sees
 * neither, and the alternative — asking the shell to reach in — would put the editor's navigation
 * inside the shell's plugin loader.
 *
 * Exported because the drag grip aims at the same element: "where this container's content begins"
 * is the answer to both "where does ↓ put the caret" and "which row is the grip beside", and a
 * container that has already declared it for one should not have to declare it twice.
 */
export function findEntry(root: ParentNode, edge: EmbedEdge): HTMLElement | null {
    const direct = root.querySelector<HTMLElement>(`[${EMBED_ENTRY_ATTRIBUTE}="${edge}"]`);
    if (direct) {
        return direct;
    }
    for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) {
            const deeper = findEntry(element.shadowRoot, edge);
            if (deeper) {
                return deeper;
            }
        }
    }
    return null;
}

const FOCUSABLE = "textarea, input, select, button, [contenteditable], [tabindex]";

/** Focuses the marked stop, or the first focusable thing in it. Returns whether anything took focus. */
function focusEntry(host: HTMLElement, edge: EmbedEdge): boolean {
    const entry = findEntry(host.shadowRoot ?? host, edge);
    if (!entry) {
        return false;
    }
    const target = entry.matches(FOCUSABLE) ? entry : entry.querySelector<HTMLElement>(FOCUSABLE);
    if (!target) {
        return false;
    }
    target.focus();
    // At the far end of the text for an entry from below, so that ↑ into a cell lands where ↑ within
    // one would: on its last line.
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
        const at = edge === "end" ? target.value.length : 0;
        target.setSelectionRange?.(at, at);
    }
    return true;
}

function enter(view: EditorView, direction: -1 | 1): boolean {
    const line = nextLine(view, direction);
    if (!line) {
        return false;
    }
    const host = embedHostAt(view, line.text);
    return host ? focusEntry(host, direction === 1 ? "start" : "end") : false;
}

/**
 * Lands the caret on a line, or *inside* it when that line is another block embed.
 *
 * Two embedded tables on consecutive lines are the case this exists for. Leaving the first one
 * downwards put the caret at the start of the line below — which is the second table's line, a line
 * replaced by a block widget and therefore not a place a caret can be. It looked like it worked, and
 * the next ↓ then failed `nextLine`'s edge test (the caret was at `line.from`, never `line.to`), so
 * the default keymap moved on and the second table was stepped over without ever being entered.
 *
 * Chaining the entry here makes the two cases one: the caret goes where the arrow key would have put
 * it, unless something at that position is willing to take it instead.
 */
function land(view: EditorView, number: number, edge: EmbedEdge): boolean {
    if (number < 1 || number > view.state.doc.lines) {
        return false;
    }
    const line = view.state.doc.line(number);
    const host = embedHostAt(view, line.text);
    if (host && focusEntry(host, edge)) {
        return true;
    }
    view.dispatch({
        selection: EditorSelection.cursor(edge === "start" ? line.from : line.to),
        scrollIntoView: true
    });
    view.focus();
    return true;
}

/**
 * The way back: the container says the caret left one of its edges, and the caret reappears in the
 * text just past the embed it left.
 *
 * Listened for on the editor's own element, where the event arrives after crossing both shadow roots.
 * The embed is found by matching the event's path against the mount points on screen rather than by
 * remembering which widget is which — widgets are rebuilt on every keystroke, and the container that
 * fired this may have been mounted by one that no longer exists.
 */
function exitPlugin(): Extension {
    return ViewPlugin.define((view) => {
        const onExit = (event: Event): void => {
            const detail = (event as CustomEvent<EmbedExitDetail>).detail;
            const host = event
                .composedPath()
                .find(
                    (node): node is HTMLElement => node instanceof HTMLElement && node.hasAttribute("data-note-embed")
                );
            if (!host || !detail) {
                return;
            }
            const pos = view.posAtDOM(host);
            const line = view.state.doc.lineAt(pos);
            // Out of the top edge goes to the line above, entered at its end; out of the bottom, to
            // the line below, entered at its start. Both are where the arrow key would have reached
            // if the embed had been a paragraph — and `land` follows through into whatever is there.
            const up = detail.edge === "start";
            if (land(view, line.number + (up ? -1 : 1), up ? "end" : "start")) {
                event.preventDefault();
            }
        };
        view.dom.addEventListener(EMBED_EXIT_EVENT, onExit);
        return {
            destroy: () => view.dom.removeEventListener(EMBED_EXIT_EVENT, onExit)
        };
    });
}

export function embedNavigation(): Extension {
    return [
        // Above the default keymap, which would otherwise move the caret past the embed first.
        Prec.high(
            keymap.of([
                { key: "ArrowDown", run: (view) => enter(view, 1) },
                { key: "ArrowUp", run: (view) => enter(view, -1) }
            ])
        ),
        exitPlugin()
    ];
}

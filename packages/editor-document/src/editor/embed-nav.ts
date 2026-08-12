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
    // Only from the edge of the current line: inside a wrapped paragraph, ↓ moves within it, and
    // stealing that would make an embed impossible to type past.
    if (direction === 1 && range.head !== line.to) {
        return null;
    }
    if (direction === -1 && range.head !== line.from) {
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
 */
function findEntry(root: ParentNode, edge: EmbedEdge): HTMLElement | null {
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
            // Out of the top edge puts the caret at the end of the line above; out of the bottom, at
            // the start of the line below. Both are the position the arrow key would have reached if
            // the embed had been a paragraph.
            const target =
                detail.edge === "start"
                    ? line.number > 1
                        ? view.state.doc.line(line.number - 1).to
                        : null
                    : line.number < view.state.doc.lines
                      ? view.state.doc.line(line.number + 1).from
                      : null;
            if (target === null) {
                return;
            }
            event.preventDefault();
            view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true });
            view.focus();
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

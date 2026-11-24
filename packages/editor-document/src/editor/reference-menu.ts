import { syntaxTree } from "@codemirror/language";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { decodeEmbed, encodeEmbed } from "@note/editor-model";
import { containerIdOfLink } from "../container-link.js";
import { cardAtCaret } from "./embed-placement.js";
import { removeEmbed } from "./embed-select.js";
import { openMenu, type MenuItem } from "./menu.js";
import { touchedLast } from "./touch.js";

/**
 * The right-click menu on a **reference** — the badge a container is drawn as inside a sentence:
 * turn it into an embed, or remove it.
 *
 * A block embed has its ⋯ button, whose menu turns it into a reference (`embed-menu.ts`); the way back
 * had no gesture at all, because a badge is a word in a line and has no corner to put a button in.
 * The right-click is where a word's commands are, and the editor's own right-click menu never sees a
 * press on a widget — CodeMirror keeps a widget's events away from the editor (`ignoreEvent`) — so
 * the badge listens for itself.
 *
 * Both items read the source again when they run, as the ⋯ menu's do: the menu was open while the
 * document could have changed under it.
 */

/** A reference's source: `!embed[…]{mode=link}`, or a markdown link to a container drawn as one. */
interface FoundReference {
    from: number;
    to: number;
    containerId: string;
}

/** The reference whose widget starts at `pos`, or null if the source there is no longer one. */
function referenceAt(state: EditorState, pos: number): FoundReference | null {
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
        if (node.from !== pos) {
            continue;
        }
        if (node.name === "Embed") {
            const ref = decodeEmbed(state.sliceDoc(node.from, node.to));
            return ref?.mode === "link" ? { from: node.from, to: node.to, containerId: ref.containerId } : null;
        }
        if (node.name === "Link") {
            const url = node.getChild("URL");
            const containerId = url ? containerIdOfLink(state.sliceDoc(url.from, url.to)) : undefined;
            return containerId ? { from: node.from, to: node.to, containerId } : null;
        }
    }
    return null;
}

/** The reference's range, widened by one space when it sits between two, so no double space is left. */
function withSpace(state: EditorState, found: FoundReference): { from: number; to: number } {
    const before = state.sliceDoc(found.from - 1, found.from);
    const after = state.sliceDoc(found.to, found.to + 1);
    return before === " " && after === " " ? { from: found.from, to: found.to + 1 } : found;
}

/** Whether the reference is all there is on its line. */
function aloneOnLine(state: EditorState, found: FoundReference): boolean {
    return state.doc.lineAt(found.from).text.trim() === state.sliceDoc(found.from, found.to).trim();
}

/**
 * The reference made a card: in place when it has its line to itself, and otherwise on the line after
 * the sentence it was in — the rule every card made from inside a sentence follows (`cardAtCaret`),
 * which keeps the paragraph whole rather than cutting it in two at the badge.
 */
function referenceToEmbed(state: EditorState, found: FoundReference): TransactionSpec {
    const insert = encodeEmbed({ containerId: found.containerId, mode: "embed" });
    if (aloneOnLine(state, found)) {
        const line = state.doc.lineAt(found.from);
        return { changes: { from: line.from, to: line.to, insert }, selection: { anchor: line.from + insert.length } };
    }
    const range = withSpace(state, found);
    return cardAtCaret(state, range.from, range.to, insert);
}

/** The reference taken out: its line when it had one to itself, and otherwise itself and one space. */
function removeReference(state: EditorState, found: FoundReference): TransactionSpec {
    if (aloneOnLine(state, found)) {
        return removeEmbed(state, state.doc.lineAt(found.from));
    }
    const range = withSpace(state, found);
    return { changes: range, selection: { anchor: range.from } };
}

/** One item, which finds its reference again when chosen and does nothing if it is gone. */
function item(
    view: EditorView,
    host: HTMLElement,
    label: string,
    icon: MenuItem["icon"],
    edit: typeof referenceToEmbed
): MenuItem {
    return {
        label,
        icon,
        disabled: view.state.readOnly,
        run: () => {
            const found = referenceFor(view, host);
            if (found && !view.state.readOnly) {
                view.dispatch({ ...edit(view.state, found), userEvent: "input.embed-mode", scrollIntoView: true });
                view.focus();
            }
        }
    };
}

/** The reference the badge in `host` stands for, asked of the current view. */
function referenceFor(view: EditorView, host: HTMLElement): FoundReference | null {
    try {
        return referenceAt(view.state, view.posAtDOM(host));
    } catch {
        // The badge is on its way out of the view.
        return null;
    }
}

/**
 * Gives the reference badge in `host` its right-click menu. A press from a finger is left to the
 * system, as the editor's own right-click menu leaves it (`context-menu.ts`).
 */
export function attachReferenceMenu(view: EditorView, host: HTMLElement): void {
    host.addEventListener("contextmenu", (event) => {
        if ((event as PointerEvent).pointerType === "touch" || touchedLast(view) || !referenceFor(view, host)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        openMenu(view.dom, event.clientX, event.clientY, [
            item(view, host, "Turn into an embed", "panel-top", referenceToEmbed),
            item(view, host, "Remove", "trash", removeReference)
        ]);
    });
}

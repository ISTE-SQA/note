import { Prec, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ViewPlugin, keymap } from "@codemirror/view";
import { blockEmbedLine, land, selectEmbed, selectedEmbed } from "./embed-select.js";
import { decodeEmbed } from "@note/editor-model";
import { EMBED_ENTRY_ATTRIBUTE, EMBED_EXIT_EVENT, type EmbedEdge, type EmbedExitDetail } from "@note/plugin-api";

/**
 * Arrow keys walk **onto** an embedded container, Enter walks into it, and it hands the caret back
 * when the caret leaves it (§7.1).
 *
 * A block embed replaces its whole line, and a replaced line is one atomic step — so ↓ used to jump
 * clean over an embedded table as if it were a horizontal rule. It is not a rule: it is a grid full
 * of text, and the line above it is where you are when you want to be in its first cell.
 *
 * ## The arrow key stops on the card; Enter goes inside it
 *
 * ↓ used to put the caret straight into the first cell, which is one keystroke fewer and wrong for
 * every other kind of container. A table has somewhere for a caret to be; a PDF, an image and a
 * calendar do not, so walking down a document either landed you in someone else's text field or
 * skipped the card entirely, with no way to tell which from the outside. Now the arrow key **selects**
 * the embed (`embed-select.ts`), which is a thing every card can be, and Enter enters the ones that
 * have an inside. The keystroke that removes it is then Backspace, on a selection you can see.
 *
 * Entering and leaving both go through the DOM contract in `@note/plugin-api`: the container marks
 * its first and last caret stop, and announces when the caret leaves. A container that marks nothing
 * simply cannot be entered, and stays selected.
 */

/**
 * Which line an arrow key is about to reach, or null when the movement stays on this one.
 *
 * Exported because the divider asks the same question (`rule-nav.ts`): "is the thing ↓ is about to
 * cross something the caret has to be told to stop on". The answer is fiddlier than it looks — see
 * below — and one wrong copy of it is a construct that can be walked onto from one side only.
 */
export function nextLine(view: EditorView, direction: -1 | 1): { from: number; to: number; text: string } | null {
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
    return { from: target.from, to: target.to, text: target.text };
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
    return findMarked(root, `[${EMBED_ENTRY_ATTRIBUTE}="${edge}"]`);
}

/**
 * The first element in this tree matching the selector, **through shadow roots**.
 *
 * The descent is the whole point, and it is why this exists rather than a `querySelector` at the call
 * site: everything a container marks for its host is two shadow roots down, one the shell opened and
 * one the plugin did. Shared with the extent marker (`EMBED_EXTENT_ATTRIBUTE`), which the embed's ⋯
 * button and its selection ring are both drawn against.
 */
export function findMarked(root: ParentNode, selector: string): HTMLElement | null {
    const direct = root.querySelector<HTMLElement>(selector);
    if (direct) {
        return direct;
    }
    for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) {
            const deeper = findMarked(element.shadowRoot, selector);
            if (deeper) {
                return deeper;
            }
        }
    }
    return null;
}

/**
 * Every element in this tree matching the selector, **through shadow roots**.
 *
 * The plural exists because some of what a container marks is a *region* rather than an element: a
 * table's grid of cells is the table minus the strip of grips above it and the column of grips beside
 * it, and there is no single element that is only that. Marking its two opposite corners and taking
 * the union says it exactly, without the plugin restructuring its markup around the host's chrome.
 */
export function findAllMarked(root: ParentNode, selector: string): HTMLElement[] {
    const found = [...root.querySelectorAll<HTMLElement>(selector)];
    for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) {
            found.push(...findAllMarked(element.shadowRoot, selector));
        }
    }
    return found;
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

/** ↑/↓ onto the card: it becomes the selection, and the caret stays out of a line it cannot be on. */
function step(view: EditorView, direction: -1 | 1): boolean {
    const line = nextLine(view, direction);
    if (!line) {
        return false;
    }
    const embed = blockEmbedLine(view.state.doc, line.from);
    if (!embed) {
        return false;
    }
    selectEmbed(view, embed);
    return true;
}

/**
 * Enter, on a selected embed: the caret goes inside it, at the first stop the container declared.
 *
 * Consumed either way, including by a container with no inside. The default binding would replace the
 * selection — which is the whole embed — with a line break, so an unhandled Enter is not "nothing
 * happens", it is the card silently disappearing.
 */
function enter(view: EditorView): boolean {
    const line = selectedEmbed(view.state);
    if (!line) {
        return false;
    }
    const host = embedHostAt(view, line.text);
    if (host) {
        focusEntry(host, "start");
    }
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

/** ↑/↓ stop on a block embed instead of jumping it, and Enter goes into it. See the module comment. */
export function embedNavigation(): Extension {
    return [
        // Above the default keymap, which would otherwise move the caret past the embed first.
        Prec.high(
            keymap.of([
                { key: "ArrowDown", run: (view) => step(view, 1) },
                { key: "ArrowUp", run: (view) => step(view, -1) },
                { key: "Enter", run: enter }
            ])
        ),
        exitPlugin()
    ];
}

import type { EditorState, Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { blockDragTarget } from "./block-drag.js";
import { blockDropTarget } from "./block-drop.js";

/**
 * The rule that says where a block would land, drawn on a **card**, because a line decoration cannot
 * be.
 *
 * A block embed's line is *replaced* by a widget (`Decoration.replace({ block: true })`), so there is
 * no `.cm-line` element for a line decoration's class to land on: `block-drop.ts` and `block-drag.ts`
 * both mark the line they are promising, the effect is dispatched, `cm-note-block-dropping` goes on
 * the editor — and nothing appears on screen. Between two cards, which is exactly where a table and
 * the embed above it live, *every* rule is on a line like that, so the whole gesture looked
 * impossible. Reported on 2026-08-28 as not being able to drag an embed in between; measured the same
 * day as a promise made (`dropping` 1) with no mark drawn anywhere on the page.
 *
 * The class goes on the **wrapper**, which owns the vertical space as padding, so the rule lands in
 * the air between two blocks exactly as it does between two paragraphs. The classes are the ones the
 * lines use, so one gesture cannot look like two.
 *
 * The same instrument `embed-select.ts` uses for the selection ring, and for the same reason: the
 * widget's DOM is CodeMirror's, decorations do not reach inside it, and a view plugin that marks the
 * elements it finds is how a document says something about a card it did not draw.
 *
 * It reads **both** promises, because they are one rule to the person making the gesture: a container
 * arriving from the sidebar or another page (`block-drop.ts`), and a block of this page on its way to
 * a new position (`block-drag.ts`).
 */
function promisedLine(state: EditorState): number | null {
    return blockDropTarget(state) ?? blockDragTarget(state);
}

const showRuleOnCards = ViewPlugin.fromClass(
    class {
        constructor(private readonly view: EditorView) {
            this.mark();
        }

        update(update: ViewUpdate): void {
            if (
                promisedLine(update.startState) !== promisedLine(update.state) ||
                update.docChanged ||
                update.viewportChanged
            ) {
                this.mark();
            }
        }

        /** A card mounted or re-drawn while the rule is up — a viewport that scrolled mid-drag. */
        docViewUpdate(): void {
            this.mark();
        }

        mark(): void {
            const state = this.view.state;
            const line = promisedLine(state);
            for (const element of this.view.dom.querySelectorAll<HTMLElement>(".cm-note-embed-block")) {
                let where: "before" | "after" | null = null;
                if (line !== null) {
                    try {
                        const number = state.doc.lineAt(this.view.posAtDOM(element)).number;
                        // Past the end of the document is drawn *under* the last block, which is the
                        // convention both fields already follow for the last line of text.
                        const atEnd = line > state.doc.lines && number === state.doc.lines;
                        where = line === number ? "before" : atEnd ? "after" : null;
                    } catch {
                        // On its way out of the view; it will be asked again when it is not.
                    }
                }
                element.classList.toggle("cm-note-block-drop-before", where === "before");
                element.classList.toggle("cm-note-block-drop-after", where === "after");
            }
        }
    }
);

/** Installed by both halves; one `ViewPlugin` value, so asking twice costs nothing. */
export function blockRuleOnCards(): Extension {
    return showRuleOnCards;
}

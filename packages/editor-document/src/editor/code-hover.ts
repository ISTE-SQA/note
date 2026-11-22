import { syntaxTree } from "@codemirror/language";
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/**
 * Which fenced block the pointer is in, so its header can react.
 *
 * The header — the language, and the copy button that replaces it — lives on the block's opening
 * line, but it has to appear when the pointer is anywhere in the block, which is a set of sibling
 * lines *after* that one. CSS cannot express "style the earlier sibling", and there is no wrapper
 * element to hang `:hover` on: a fenced block is a run of `.cm-line` divs and nothing else, because
 * making it one block widget would cost it live syntax highlighting, selection across its edges,
 * search hits and remote cursors inside it.
 *
 * So the hovered block is tracked here and published as a line decoration. It is state about the
 * pointer rather than about the document, which is why it is deliberately kept out of live preview.
 */

const setHovered = StateEffect.define<number | null>();

interface HoverValue {
    /** Start offset of the block's opening line, or null. */
    open: number | null;
    decorations: DecorationSet;
}

const hoverField = StateField.define<HoverValue>({
    create: () => ({ open: null, decorations: Decoration.none }),
    update(value, transaction) {
        for (const effect of transaction.effects) {
            if (effect.is(setHovered)) {
                return {
                    open: effect.value,
                    decorations:
                        effect.value == null
                            ? Decoration.none
                            : Decoration.set([Decoration.line({ class: "cm-note-code-hovered" }).range(effect.value)])
                };
            }
        }
        // Offsets do not survive an edit, and the pointer has not moved to tell us a new one.
        return transaction.docChanged ? { open: null, decorations: Decoration.none } : value;
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations)
});

/** The line start of the fenced block containing `pos`, or null when there is no fenced block. */
function fencedBlockAt(state: EditorState, pos: number): number | null {
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
        if (node.name === "FencedCode") {
            return state.doc.lineAt(node.from).from;
        }
    }
    return null;
}

/**
 * Tracks which fenced block the pointer is in and marks its lines, so the header on the opening line can
 * show while the pointer is anywhere in the block.
 */
export function codeHover(): Extension {
    return [
        hoverField,
        ViewPlugin.define((view) => {
            let lastLine: Element | null = null;

            const update = (open: number | null): void => {
                if (view.state.field(hoverField, false)?.open !== open) {
                    view.dispatch({ effects: setHovered.of(open) });
                }
            };

            const onMove = (event: MouseEvent): void => {
                // `mousemove` fires continuously; the block can only change when the line under the
                // pointer does, so the syntax-tree walk is skipped for everything else.
                const line = (event.target as HTMLElement | null)?.closest?.(".cm-line") ?? null;
                if (line === lastLine) {
                    return;
                }
                lastLine = line;
                if (!line || !line.classList.contains("cm-note-codeblock")) {
                    update(null);
                    return;
                }
                update(fencedBlockAt(view.state, view.posAtDOM(line)));
            };

            const onLeave = (): void => {
                lastLine = null;
                update(null);
            };

            const dom = view.scrollDOM;
            dom.addEventListener("mousemove", onMove);
            dom.addEventListener("mouseleave", onLeave);

            return {
                destroy() {
                    dom.removeEventListener("mousemove", onMove);
                    dom.removeEventListener("mouseleave", onLeave);
                }
            };
        })
    ];
}

import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/**
 * A list item that wraps continues under its *text*, not under its bullet — the hanging indent every
 * rendered list has and a CodeMirror line does not.
 *
 * A line here is one block box, so its second row starts at the box's left edge: under the `•`, or
 * under the nesting spaces of an indented item. The fix is the old typographic one — pad the line by
 * the width of its prefix and pull the first row back by the same amount with a negative
 * `text-indent` — and the only hard part is the width. It is not a number of characters: the prefix is
 * a bullet widget, or a checkbox, or `12.` in a proportional face, or the raw `  - [ ] ` source while
 * the line is being edited. So it is **measured**: the distance from the start of the line to the
 * start of the item's text, as drawn. Applying the indent does not move either end of that distance
 * on the first row, so the measurement is stable once taken, and a second pass finds nothing to change.
 *
 * The width reaches the line as `--cm-note-hang` (see `style.css`) rather than as a padding written
 * inline, so that a list inside a quote keeps the quote's own padding under it.
 */

/** Where the text of each list line on screen starts: line start → offset of the text. */
function listLines(view: EditorView): Map<number, number> {
    const { state } = view;
    const lines = new Map<number, number>();
    const tree = syntaxTree(state);
    for (const { from, to } of view.visibleRanges) {
        tree.iterate({
            from,
            to,
            enter: (node) => {
                if (node.name === "FencedCode" || node.name === "CodeBlock") {
                    return false;
                }
                if (node.name !== "ListMark") {
                    return;
                }
                const line = state.doc.lineAt(node.from);
                lines.set(line.from, textStart(state, node.node.nextSibling, node.to, line.to));
                return;
            }
        });
    }
    return lines;
}

/** Past the mark, the space after it, and a task's `[ ]` and the space after that. */
function textStart(state: EditorState, next: SyntaxNode | null, from: number, end: number): number {
    let pos = skipSpaces(state, from, end);
    const marker = next?.name === "Task" ? next.firstChild : null;
    if (marker?.name === "TaskMarker") {
        pos = skipSpaces(state, marker.to, end);
    }
    return pos;
}

function skipSpaces(state: EditorState, from: number, end: number): number {
    const text = state.sliceDoc(from, end);
    const spaces = /^[ \t]*/.exec(text)?.[0].length ?? 0;
    return from + spaces;
}

class ListHang {
    decorations: DecorationSet = Decoration.none;
    /** The measured width of each list line's prefix, in pixels, keyed by the line's start. */
    private widths = new Map<number, number>();
    private pending = false;

    constructor(private readonly view: EditorView) {
        this.measure();
    }

    update(update: ViewUpdate): void {
        if (update.docChanged) {
            // Carried across the edit rather than dropped, so a keystroke in a list does not flatten
            // every item for the frame it takes to measure them again.
            const mapped = new Map<number, number>();
            for (const [from, width] of this.widths) {
                const at = update.changes.mapPos(from, 1);
                if (update.state.doc.lineAt(at).from === at) {
                    mapped.set(at, width);
                }
            }
            this.widths = mapped;
            this.decorations = this.build();
        }
        if (update.docChanged || update.viewportChanged || update.geometryChanged || update.selectionSet) {
            this.measure();
        }
    }

    private build(): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        const doc = this.view.state.doc;
        for (const from of [...this.widths.keys()].sort((a, b) => a - b)) {
            const width = this.widths.get(from) ?? 0;
            if (width > 0 && from <= doc.length) {
                builder.add(
                    from,
                    from,
                    Decoration.line({
                        class: "cm-note-list-hang",
                        attributes: { style: `--cm-note-hang: ${width.toFixed(1)}px` }
                    })
                );
            }
        }
        return builder.finish();
    }

    private measure(): void {
        this.view.requestMeasure({
            key: this,
            read: (view) => {
                const widths = new Map<number, number>();
                for (const [from, text] of listLines(view)) {
                    const start = view.coordsAtPos(from, 1);
                    const end = view.coordsAtPos(text, 1);
                    // Not on the same row is a prefix that already wrapped — a window narrower than a
                    // bullet — and there is no indent that helps that. Overlap rather than equal tops:
                    // a checkbox sits `vertical-align: middle`, and its box starts a few pixels lower.
                    if (start && end && end.top < start.bottom && start.top < end.bottom) {
                        widths.set(from, Math.max(0, end.left - start.left));
                    }
                }
                return widths;
            },
            write: (widths) => {
                if (sameWidths(widths, this.widths)) {
                    return;
                }
                this.widths = widths;
                this.decorations = this.build();
                // A plugin's decorations are only read on an update, and this is the middle of one's
                // measure phase — which may not dispatch. So the new set goes out on the next tick.
                if (!this.pending) {
                    this.pending = true;
                    queueMicrotask(() => {
                        this.pending = false;
                        this.view.dispatch({});
                    });
                }
            }
        });
    }
}

function sameWidths(a: Map<number, number>, b: Map<number, number>): boolean {
    if (a.size !== b.size) {
        return false;
    }
    for (const [from, width] of a) {
        const other = b.get(from);
        if (other === undefined || Math.abs(other - width) > 0.5) {
            return false;
        }
    }
    return true;
}

/** A hanging indent for wrapped list items, measured from each line's drawn prefix. See the module comment. */
export function listHang(): Extension {
    return ViewPlugin.fromClass(ListHang, { decorations: (plugin) => plugin.decorations });
}

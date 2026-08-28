import type { Extension } from "@codemirror/state";
import {
    Decoration,
    EditorView,
    RectangleMarker,
    ViewPlugin,
    layer,
    type DecorationSet,
    type ViewUpdate
} from "@codemirror/view";

/**
 * What a selection looks like in this editor: the same height as the line it is on.
 *
 * CodeMirror draws its selection rectangles from `coordsAtPos`, which returns **caret** coordinates —
 * the font's ascent and descent, and nothing to do with the line box. At the 1.6 line height this
 * editor uses that is a 16px band on a 21.8px line, so a selected word sits in a stripe visibly
 * shorter than the current-line highlight beside it. It is not a stylesheet problem: the rectangles
 * carry their height in a `style` attribute, and raising the line height to 3 leaves them at 16px
 * (measured, because the alternative was believing it).
 *
 * So the rectangles are drawn here instead, in a layer of our own, with the horizontal extent taken
 * from the same `coordsAtPos` and the **vertical extent taken from the line block**. CodeMirror's own
 * layer stays — it is where the cursor comes from — with its rectangles hidden, which is the one part
 * of `drawSelection` that cannot be turned off separately.
 *
 * What is *not* re-implemented is anything about which text is selected: this reads the selection and
 * the geometry, and that is all it does.
 */

/** Where a marker's coordinates are measured from: the scroller's own, unscrolled, origin. */
function origin(view: EditorView): { left: number; top: number } {
    const rect = view.scrollDOM.getBoundingClientRect();
    return {
        left: rect.left - view.scrollDOM.scrollLeft * view.scaleX,
        top: rect.top - view.scrollDOM.scrollTop * view.scaleY
    };
}

function markers(view: EditorView): RectangleMarker[] {
    const base = origin(view);
    const content = view.contentDOM.getBoundingClientRect();
    const found: RectangleMarker[] = [];
    for (const range of view.state.selection.ranges) {
        if (range.empty || range.to <= view.viewport.from || range.from >= view.viewport.to) {
            continue;
        }
        let pos = Math.max(range.from, view.viewport.from);
        const last = Math.min(range.to, view.viewport.to);
        for (;;) {
            const line = view.state.doc.lineAt(pos);
            const block = view.lineBlockAt(line.from);
            const start = view.coordsAtPos(Math.max(range.from, line.from), 1);
            const end = view.coordsAtPos(Math.min(range.to, line.to), -1);
            if (start && end) {
                // A range that carries on past this line takes the rest of the line with it, which is
                // what makes a multi-line selection look like one shape rather than like its lines.
                const right = range.to > line.to ? content.right : end.right;
                found.push(
                    new RectangleMarker(
                        "cm-selectionBackground",
                        start.left - base.left,
                        block.top + view.documentTop - base.top,
                        // An empty line inside a selection still shows that it is in it.
                        Math.max(right - start.left, 6),
                        block.height
                    )
                );
            }
            pos = line.to + 1;
            if (pos > last) {
                break;
            }
        }
    }
    return found;
}

/**
 * Our rectangles, and CodeMirror's out of the way.
 *
 * The layer carries **one** class and not two: `layer()` installs it with `classList.add`, which
 * rejects a string with a space in it — the plugin crashes on mount and the editor loses its layers
 * entirely. So this cannot also be `cm-selectionLayer`, which is the parent `selectionTheme`'s
 * selector needs, and the colour is restated below against the same token. What is repeated is
 * `--accent`, not the decision about what colour a selection is.
 *
 * Hiding CodeMirror's own rectangles is then a rule that names *its* layer and cannot match ours.
 */
const selectionLayer = layer({
    above: false,
    class: "hylimo-selection",
    update: (update: ViewUpdate) =>
        update.docChanged || update.selectionSet || update.viewportChanged || update.geometryChanged,
    markers
});

const selectionColour = EditorView.theme({
    ".cm-selectionLayer .cm-selectionBackground": { display: "none" },
    ".hylimo-selection .cm-selectionBackground": { background: "var(--muted, #ececef)" },
    "&.cm-focused .hylimo-selection .cm-selectionBackground": { background: "var(--accent, #d4d4d8)" }
});

/**
 * The current line, highlighted only while there is no selection.
 *
 * CodeMirror's `highlightActiveLine` marks the line of every range head whether the range is empty or
 * not, so selecting a word left two highlights arguing about where you are — a band across the line
 * and a stripe inside it. A selection says where the caret is by itself.
 */
const activeLineDeco = Decoration.line({ class: "cm-activeLine" });

function activeLines(view: EditorView): DecorationSet {
    if (view.state.selection.ranges.some((range) => !range.empty)) {
        return Decoration.none;
    }
    const deco = [];
    let last = -1;
    for (const range of view.state.selection.ranges) {
        const line = view.lineBlockAt(range.head);
        if (line.from > last) {
            deco.push(activeLineDeco.range(line.from));
            last = line.from;
        }
    }
    return Decoration.set(deco);
}

const activeLine = ViewPlugin.fromClass(
    class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
            this.decorations = activeLines(view);
        }

        update(update: ViewUpdate): void {
            if (update.docChanged || update.selectionSet) {
                this.decorations = activeLines(update.view);
            }
        }
    },
    { decorations: (plugin) => plugin.decorations }
);

/**
 * The other occurrences of what is selected.
 *
 * A mark decoration is an inline box, so its background is the height of the *text* for the same
 * reason the selection rectangles were — and a padding is the fix inline boxes have, since it paints
 * outside the box without taking part in layout. `0.21em` is half the leading at this line height,
 * which puts the two highlights on the same two lines.
 */
const matchTheme = EditorView.theme({
    ".cm-selectionMatch": {
        // Quieter than the selection itself, which is the point of it: these are the *other* places
        // the word appears, and the one you are on has to stay the loudest thing on screen. Neutral
        // rather than tinted, and no outline, because `--accent` is itself a light fill — anything
        // with an edge on it read as the louder of the two.
        background: "color-mix(in oklch, var(--muted-foreground, #71717a) 14%, transparent)",
        paddingBlock: "0.21em",
        borderRadius: "2px"
    }
});

/** How this editor draws a selection, the line the caret is on, and the matches for what is selected. */
export function selectionLayers(): Extension {
    return [selectionLayer, selectionColour, activeLine, matchTheme];
}

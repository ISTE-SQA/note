import { codeFolding, foldGutter, foldService } from "@codemirror/language";
import type { Extension, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/**
 * Folding a block of SyncScript, by its braces.
 *
 * CodeMirror folds from the **syntax tree**, and a `StreamLanguage` has none worth the name: the
 * whole point of a stream parser is that it produces tokens rather than structure, so `foldNodeProp`
 * has nothing to hang on. The language's own grammar is Monarch's (`lib/monarch.ts`), which is a
 * tokenizer for the same reason.
 *
 * So the range is found by reading the text. That is cheap and exact here because SyncScript's blocks
 * are braces and nothing else — a function body, a class's members, a `layout` block — and a fold
 * service is asked about *one line at a time*, only for lines that are actually on screen.
 *
 * What it must not do is count a brace that is not one. `"{"` in a string and `// }` in a comment are
 * both real SyncScript, and a folder that trusted them would fold to the wrong line or refuse to fold
 * at all. {@link scan} is therefore a small state machine over the same four states the grammar has,
 * which is the least that can be correct.
 */

type State = "code" | "string" | "line-comment" | "block-comment";

/** Where the block opened on `line` ends, or `null` if it does not open one. */
export function blockEnd(doc: Text, from: number, to: number): { from: number; to: number } | null {
    const opened = openerOn(doc, from, to);
    if (opened === null) {
        return null;
    }
    const closed = closerAfter(doc, opened.at + 1, opened.state);
    if (closed === null || closed <= opened.at + 1) {
        return null;
    }
    // From just after the brace to just before its partner: the two braces stay visible, so a folded
    // block still reads as a block rather than as a line that lost its ending.
    return { from: opened.at + 1, to: closed };
}

/**
 * The last unclosed `{` on this line, and the lexical state the line ended in.
 *
 * *Last* rather than first: `foo(bar { baz {` opens two, and the one a click on this line should fold
 * is the innermost — which is also the one whose partner is furthest away.
 */
function openerOn(doc: Text, from: number, to: number): { at: number; state: State } | null {
    let state = stateAt(doc, from);
    let depth = 0;
    let last: number | null = null;
    const line = doc.sliceString(from, to);
    for (let index = 0; index < line.length; index += 1) {
        const next = scan(line, index, state);
        if (next.state === "code" && state === "code") {
            if (line[index] === "{") {
                depth += 1;
                last = from + index;
            } else if (line[index] === "}") {
                depth -= 1;
                if (depth < 0) {
                    // Closes a block that started above; nothing on this line to fold.
                    depth = 0;
                    last = null;
                }
            }
        }
        state = next.state;
        index += next.skip;
    }
    if (state === "line-comment") {
        state = "code";
    }
    return depth > 0 && last !== null ? { at: last, state } : null;
}

/** The position of the `}` that closes the brace at `from`, given the state the line ended in. */
function closerAfter(doc: Text, from: number, startState: State): number | null {
    let state = startState;
    let depth = 1;
    const text = doc.sliceString(from, doc.length);
    for (let index = 0; index < text.length; index += 1) {
        const next = scan(text, index, state);
        if (next.state === "code" && state === "code") {
            if (text[index] === "{") {
                depth += 1;
            } else if (text[index] === "}") {
                depth -= 1;
                if (depth === 0) {
                    return from + index;
                }
            }
        }
        state = next.state;
        index += next.skip;
    }
    return null;
}

/**
 * One character of the lexer: the state after it, and how many further characters it consumed.
 *
 * Deliberately not the Monarch grammar. This has to run over a whole document to find one brace, and
 * running the real tokenizer would mean re-tokenising everything below the cursor on every fold
 * lookup. The four states below are the only ones in which a brace means something other than a
 * brace, which is all this question needs.
 */
function scan(text: string, index: number, state: State): { state: State; skip: number } {
    const char = text[index];
    if (state === "string") {
        if (char === "\\") {
            return { state, skip: 1 };
        }
        return { state: char === '"' ? "code" : state, skip: 0 };
    }
    if (state === "line-comment") {
        return { state: char === "\n" ? "code" : state, skip: 0 };
    }
    if (state === "block-comment") {
        return char === "*" && text[index + 1] === "/" ? { state: "code", skip: 1 } : { state, skip: 0 };
    }
    if (char === '"') {
        return { state: "string", skip: 0 };
    }
    if (char === "/" && text[index + 1] === "/") {
        return { state: "line-comment", skip: 1 };
    }
    if (char === "/" && text[index + 1] === "*") {
        return { state: "block-comment", skip: 1 };
    }
    return { state: "code", skip: 0 };
}

/**
 * The lexical state at the start of a line, by reading from the top.
 *
 * A block comment or a string can begin above the line being asked about — `/*` on line 3 makes the
 * `{` on line 4 punctuation in a comment — and a fold service is handed a line with no context. The
 * document is a diagram's source, which is tens of lines rather than thousands, so reading from the
 * beginning is cheaper than keeping a parse of it.
 */
function stateAt(doc: Text, position: number): State {
    let state: State = "code";
    const text = doc.sliceString(0, position);
    for (let index = 0; index < text.length; index += 1) {
        const next = scan(text, index, state);
        state = next.state;
        index += next.skip;
    }
    return state === "line-comment" ? "code" : state;
}

/**
 * The arrow in the gutter, drawn rather than typed.
 *
 * CodeMirror's own markers are the characters `⌄` and `›` in a span, and a character sits on
 * the text baseline — which in a gutter cell as tall as the line puts the open one along the bottom
 * of it, a third of a line below the arrow it is supposed to line up with. Nothing about that is
 * fixable with alignment: a glyph's ink is wherever its designer put it inside the em box.
 *
 * So the marker is lucide's `chevron-down` and `chevron-right`, the same two paths the sidebar's own
 * disclosure arrow is, built here rather than imported because this package does not depend on the
 * shell's icon set and a `d` attribute is the whole of what is needed. Being a *box* rather than a
 * glyph, it centres in the cell the way a box does.
 */
const SVG = "http://www.w3.org/2000/svg";

function markerDOM(open: boolean): HTMLElement {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", open ? "m6 9 6 6 6-6" : "m9 18 6-6-6-6");
    svg.append(path);
    const marker = document.createElement("span");
    marker.className = "cm-hyl-fold";
    marker.setAttribute("aria-hidden", "true");
    marker.append(svg);
    return marker;
}

/**
 * What a folded block is drawn as, and the arrows in the gutter.
 *
 * A theme rather than a stylesheet for the usual reason: `.cm-foldPlaceholder` comes with
 * `#eee` on `#ddd` from the base theme, which is a light-grey chip in the middle of a dark editor.
 *
 * The gutter cell is a **column as wide as the arrow needs plus room to miss**, in the manner of
 * VS Code: the target is the whole height of the line and a comfortable 1.15rem across, rather than
 * the width of one character, so folding a block is a click and not an aim.
 */
const foldTheme = EditorView.theme({
    ".cm-foldPlaceholder": {
        background: "var(--muted, #eee)",
        color: "var(--muted-foreground, #888)",
        border: "1px solid var(--border, #ddd)",
        borderRadius: "0.25rem",
        padding: "0 0.35rem",
        margin: "0 0.15rem"
    },
    ".cm-foldGutter .cm-gutterElement": {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        inlineSize: "1.15rem",
        padding: "0",
        color: "var(--muted-foreground, #888)",
        opacity: 0.55,
        cursor: "pointer",
        transition: "opacity 120ms"
    },
    ".cm-foldGutter .cm-gutterElement:hover": {
        opacity: 1
    },
    // The span the base theme would give `padding: 0 1px`, which off-centres a box the way it never
    // did a glyph.
    ".cm-hyl-fold": {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "0"
    },
    ".cm-hyl-fold svg": {
        inlineSize: "0.9rem",
        blockSize: "0.9rem"
    }
});

/**
 * Folding for SyncScript: every brace block, and nothing else.
 *
 * The whole of it — the state field that hides the text, the gutter that offers to, and the service
 * that says how far a block reaches — because a caller that had to remember three of these could
 * remember two and get a gutter whose arrows fold nothing.
 */
export function syncScriptFolding(): Extension {
    return [
        codeFolding(),
        foldGutter({ markerDOM }),
        foldService.of((state, from, to) => blockEnd(state.doc, from, to)),
        foldTheme
    ];
}

import { syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, type Extension, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { FRAGMENT_MIME, createFragment, findMarkdownTables, fragmentFlavours, readFragment } from "@note/editor-model";

/**
 * Copy/paste fidelity, which `Note.md` §7.1 makes a first-class requirement and `PLAN.md` calls the
 * thing most likely to be quietly broken later.
 *
 * Storing markdown source (ADR 0001) turns most of this into arithmetic on offsets: the canonical
 * `application/x-note-fragment` payload is the selected substring, `text/plain` is the same substring
 * unmodified, and `text/html` is that substring rendered — so a paste back into Note is byte-exact
 * and a paste into anything else is as good as our HTML renderer.
 *
 * The direction that needs real work is inbound, and it lives in `@note/editor-model`: `readFragment`
 * prefers our own flavour, falls back to converting `text/html`, and only then takes `text/plain`.
 */
export function clipboard(): Extension {
    return EditorView.domEventHandlers({
        copy(event, view) {
            return writeSelection(event, view, false);
        },
        cut(event, view) {
            return writeSelection(event, view, true);
        },
        paste(event, view) {
            const data = event.clipboardData;
            if (!data) {
                return false;
            }
            const flavours: Record<string, string> = {};
            for (const type of [FRAGMENT_MIME, "text/html", "text/plain"]) {
                const value = data.getData(type);
                if (value) {
                    flavours[type] = value;
                }
            }
            const source = readFragment(flavours);
            if (source === null) {
                return false;
            }
            event.preventDefault();
            view.dispatch(
                pasteSource(view.state, source),
                // A paste is one undo step even though it may be a page of text.
                { scrollIntoView: true }
            );
            return true;
        }
    });
}

/**
 * The selection replaced by pasted markdown, which stays inside the quote it was pasted into.
 *
 * A blockquote is a prefix on every line rather than a range with two ends, so text inserted verbatim
 * is quoted only as far as its first line: the second paragraph of a pasted reply landed under the
 * `>` rather than beside it, and the rest of the line the caret was in fell out of the quote as well.
 * Every line after the first is given the markers the caret's own line has before it — `> > ` two
 * quotes deep — and a blank line gets them without the trailing space, which is what keeps two pasted
 * paragraphs one quote instead of two.
 *
 * Asked of the syntax tree as well as of the line, because `> ` at the start of a line inside a fenced
 * block is somebody's shell prompt, and prefixing a pasted script with it would be vandalism.
 *
 * The one thing that cannot go inside is a table: `table-import.ts` turns pipes into a table container
 * only at the top level (`tables.ts`), so a quoted table would stay a block of pipes for good. It is
 * set between the quote and its continuation, a blank line either side, and becomes a table there.
 *
 * Line endings are made `\n` first, because the caret is placed by the length of what is inserted
 * and CodeMirror counts a `\r\n` as one character. A clipboard filled on Windows has them on every
 * line, so a page pasted into an empty document put the caret one character past the end per line,
 * and the transaction was refused with "Selection points outside of document". Inside a quote it
 * never showed, because re-quoting splits and rejoins the lines anyway.
 */
export function pasteSource(state: EditorState, pasted: string): TransactionSpec {
    const source = pasted.replace(/\r\n?/g, "\n");
    return state.changeByRange((range) => {
        const line = state.doc.lineAt(range.to);
        const rest = state.doc.sliceString(range.to, line.to).trim() !== "";
        const insert = requote(source, quotePrefix(state, range.from), rest);
        return {
            changes: { from: range.from, to: range.to, insert },
            range: EditorSelection.cursor(range.from + insert.length)
        };
    });
}

/** The quote markers in front of `pos` on its line, as `> > `, or `""` when it is not in a quote. */
function quotePrefix(state: EditorState, pos: number): string {
    const line = state.doc.lineAt(pos);
    const markers = /^(?:[ \t]{0,3}>[ \t]?)+/.exec(line.text.slice(0, pos - line.from));
    if (!markers) {
        return "";
    }
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent) {
        if (node.name === "Blockquote") {
            return "> ".repeat(markers[0].split(">").length - 1);
        }
    }
    return "";
}

/**
 * `source` with every line after the first quoted by `prefix`, bar the rows of a table.
 *
 * `rest` says the caret's line goes on after the paste, and that text is back in the quote even when
 * the paste ended in a table.
 */
function requote(source: string, prefix: string, rest: boolean): string {
    if (prefix === "") {
        return source;
    }
    const tables = findMarkdownTables(source);
    const bare = prefix.trimEnd();
    const out: string[] = [];
    let from = 0;
    let wasTable = false;
    for (const [index, line] of source.split("\n").entries()) {
        const table = tables.some((found) => from >= found.from && from <= found.to);
        from += line.length + 1;
        if (table) {
            if (!wasTable) {
                // Out of the quote: a blank line, and a second one when the table starts at the caret,
                // because the first line of a paste joins the line the caret is on. A blank line pasted
                // in front of the table is that line already, not an empty line of quote above it.
                if (out.at(-1) === bare) {
                    out.pop();
                }
                out.push(...(index === 0 ? ["", ""] : [""]));
            }
            out.push(line);
        } else {
            if (wasTable) {
                out.push("");
                if (line === "") {
                    wasTable = table;
                    continue;
                }
            }
            out.push(index === 0 ? line : line === "" ? bare : prefix + line);
        }
        wasTable = table;
    }
    if (wasTable && rest) {
        out.push("", prefix);
    }
    return out.join("\n");
}

function writeSelection(event: ClipboardEvent, view: EditorView, cut: boolean): boolean {
    const data = event.clipboardData;
    const { state } = view;
    if (!data || state.selection.main.empty) {
        return false;
    }

    // Multiple selection ranges join with newlines, which is what CodeMirror's own clipboard does and
    // what the markdown means when the ranges were whole lines.
    const source = state.selection.ranges
        .filter((range) => !range.empty)
        .map((range) => state.doc.sliceString(range.from, range.to))
        .join("\n");

    const flavours = fragmentFlavours(createFragment(source));
    for (const [type, value] of Object.entries(flavours)) {
        data.setData(type, value);
    }
    event.preventDefault();

    if (cut) {
        view.dispatch(state.replaceSelection(""));
    }
    return true;
}

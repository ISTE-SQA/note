import { ChangeSet, EditorSelection, type ChangeSpec, type EditorState, type TransactionSpec } from "@codemirror/state";

/**
 * What a line *is* — a heading, a list item, a quote — set from a button rather than by typing its
 * marker, for the phone's keyboard toolbar (`keyboard-tools.ts`).
 *
 * The slash commands insert a marker at the caret, which is right for a command typed at the start of
 * an empty line and wrong for a button pressed in the middle of a sentence: `- ` would land inside it.
 * A button means "make this line a list item", so it works on the whole line, replaces whatever marker
 * the line already has, and takes it off again when the line already is that.
 */
export type LineBlock = "h1" | "h2" | "h3" | "bullet" | "ordered" | "task" | "quote";

/** Indentation, then at most one marker. A quote holding a list is two, and only the outer one is read. */
const MARKER = /^(\s*)(#{1,6} |> ?|[-*+] \[[ xX]\] |[-*+] |\d{1,9}[.)] )?/;

function markerFor(block: LineBlock, index: number): string {
    switch (block) {
        case "h1":
            return "# ";
        case "h2":
            return "## ";
        case "h3":
            return "### ";
        case "bullet":
            return "- ";
        case "ordered":
            return `${index + 1}. `;
        case "task":
            return "- [ ] ";
        case "quote":
            return "> ";
    }
}

/** Which block a line's marker makes it, if any of the ones a button can set. */
export function lineBlockOf(text: string): LineBlock | undefined {
    const marker = MARKER.exec(text)?.[2];
    if (!marker) {
        return undefined;
    }
    if (marker === "# ") return "h1";
    if (marker === "## ") return "h2";
    if (marker === "### ") return "h3";
    if (marker.startsWith(">")) return "quote";
    if (/^[-*+] \[/.test(marker)) return "task";
    if (/^[-*+] /.test(marker)) return "bullet";
    if (/^\d/.test(marker)) return "ordered";
    return undefined;
}

/** The block of the line the caret is on — what the toolbar lights. */
export function caretBlock(state: EditorState): LineBlock | undefined {
    return lineBlockOf(state.doc.lineAt(state.selection.main.head).text);
}

/**
 * The edit that makes every line the selection touches `block`, or plain text if they all already are.
 *
 * A heading has no indentation in markdown, so turning an indented list item into one drops it; every
 * other block keeps the line's indentation, so a nested item stays nested when it changes kind.
 */
export function toggleLineBlock(state: EditorState, block: LineBlock): TransactionSpec {
    const range = state.selection.main;
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    const lines = [];
    for (let number = first; number <= last; number += 1) {
        lines.push(state.doc.line(number));
    }
    const off = lines.every((line) => lineBlockOf(line.text) === block);
    const edits = lines.map((line, index) => {
        const [, indent = "", marker = ""] = MARKER.exec(line.text)!;
        const heading = block === "h1" || block === "h2" || block === "h3";
        const keep = heading ? "" : indent;
        const insert = off ? indent : keep + markerFor(block, index);
        return { from: line.from, to: line.from + indent.length + marker.length, insert };
    });
    const set = ChangeSet.of(edits satisfies ChangeSpec[], state.doc.length, state.lineBreak);
    // A caret in what is replaced — the start of a line, which on an empty line is the only place it
    // can be, or inside the old marker — goes after the new marker. Left to the transaction it was
    // mapped backwards, stayed in front of the new `- `, and the next letter typed landed before the dash.
    const map = (pos: number): number => {
        const edit = edits.find((candidate) => pos >= candidate.from && pos <= candidate.to);
        return edit ? set.mapPos(edit.from, -1) + edit.insert.length : set.mapPos(pos, 1);
    };
    const selection = EditorSelection.create(
        state.selection.ranges.map((range) => EditorSelection.range(map(range.anchor), map(range.head))),
        state.selection.mainIndex
    );
    return { changes: set, selection, userEvent: "input.format.block", scrollIntoView: true };
}

/**
 * A fenced block: around the selected lines when there are any, or an empty one with the caret inside.
 */
export function insertCodeBlock(state: EditorState): TransactionSpec {
    const range = state.selection.main;
    if (range.empty) {
        const line = state.doc.lineAt(range.head);
        const before = line.length > 0 ? "\n" : "";
        const at = line.length > 0 ? line.to : line.from;
        const open = `${before}\`\`\`\n`;
        return {
            changes: { from: at, to: line.length > 0 ? at : line.to, insert: `${open}\n\`\`\`` },
            selection: { anchor: at + open.length },
            userEvent: "input.format.block",
            scrollIntoView: true
        };
    }
    const from = state.doc.lineAt(range.from);
    const to = state.doc.lineAt(range.to);
    return {
        changes: [
            { from: from.from, insert: "```\n" },
            { from: to.to, insert: "\n```" }
        ],
        userEvent: "input.format.block",
        scrollIntoView: true
    };
}

/** A divider on a line of its own, under the caret's line, with the caret on the line after it. */
export function insertDivider(state: EditorState): TransactionSpec {
    const line = state.doc.lineAt(state.selection.main.head);
    if (line.length === 0) {
        return {
            changes: { from: line.from, insert: "---\n" },
            selection: { anchor: line.from + 4 },
            userEvent: "input.format.block",
            scrollIntoView: true
        };
    }
    const insert = "\n\n---\n";
    return {
        changes: { from: line.to, insert },
        selection: { anchor: line.to + insert.length },
        userEvent: "input.format.block",
        scrollIntoView: true
    };
}

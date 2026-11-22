/**
 * The one block the platform's markdown has no node for.
 *
 * A table is a container type in Note (`table@1`), and pipe syntax is the *import* format that turns
 * into one when it is pasted into a document (`dialect.ts`, `table-import.ts`). A mirrored wiki page
 * is neither: it is read-only, nothing may create containers inside it on the reader's behalf, and the
 * comparison table on the page still has to look like a table. So the mirror writes pipe rows
 * (`service/markdown.ts`) and this reads them back for the one renderer that needs to draw them.
 *
 * Deliberately strict — the header row, a delimiter row with a matching cell count, and every line of
 * the paragraph a row — because a paragraph that merely contains a `|` must stay a paragraph. It is
 * the same test the document plugin's importer applies, for the same reason.
 */

export type CellAlign = "left" | "center" | "right";

export interface PipeTable {
    /** Empty when the table opened with data: the wiki table it came from had no header row. */
    header: string[];
    align: (CellAlign | undefined)[];
    rows: string[][];
}

/** Splits on the pipes that are not escaped, and unescapes the ones that were. */
function cells(line: string): string[] {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    const out: string[] = [];
    let current = "";
    for (let index = 0; index < trimmed.length; index += 1) {
        const character = trimmed[index];
        if (character === "\\" && trimmed[index + 1] === "|") {
            current += "|";
            index += 1;
        } else if (character === "|") {
            out.push(current.trim());
            current = "";
        } else {
            current += character;
        }
    }
    out.push(current.trim());
    return out;
}

function alignOf(cell: string): CellAlign | undefined {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) {
        return "center";
    }
    return right ? "right" : left ? "left" : undefined;
}

/** A markdown pipe table — a header, a delimiter row and body rows — or undefined when the text is not one. */
export function pipeTable(source: string): PipeTable | undefined {
    const lines = source.split("\n").filter((line) => line.trim().length > 0);
    if (lines.length < 2 || !lines.every((line) => line.includes("|"))) {
        return undefined;
    }
    const header = cells(lines[0]);
    const delimiters = cells(lines[1]);
    if (delimiters.length !== header.length || !delimiters.every((cell) => /^:?-{1,}:?$/.test(cell))) {
        return undefined;
    }
    return {
        // An empty header row is how the mirror writes a wiki table that opened with data (§7.8), and
        // drawing it would put a blank band across the top of the table.
        header: header.every((cell) => cell === "") ? [] : header,
        align: delimiters.map(alignOf),
        rows: lines.slice(2).map(cells)
    };
}

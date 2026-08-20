import type { Span } from "./ast.js";

/**
 * GFM pipe syntax — the one reader of it in the product (`dialect.ts`).
 *
 * A table is a container type (`table@1`), so `| a | b |` is not a table in this dialect: it is an
 * *import format*, and nothing parses it into the AST. That leaves two jobs, and they are the same
 * scan:
 *
 * - **Convert it**, where the text is a document somebody may edit. `table-import.ts` in the document
 *   plugin builds a real container from the cells and replaces the pipes with an embed.
 * - **Draw it**, where the text is markdown from an author who *cannot* make a container — the
 *   agent's answer, above all (§8.1). Its reply is written by a model and stored as text, so there is
 *   nothing to convert it into and nobody to do the converting; without this it renders as one long
 *   paragraph of pipes, which is what a table looks like when a product has forgotten to support one.
 *
 * They were two scanners for a day and that was already one too many: the pair disagreeing about what
 * counts as a table means a reply that renders as a grid and imports as prose, or the reverse.
 *
 * The rules are deliberately strict — a header row, a delimiter row that agrees with it about the
 * column count, both at the top level — because a paragraph that merely contains a `|` must stay a
 * paragraph. Everything here is line-based: markdown's table *is* lines, and the delimiter row is the
 * only thing that makes one.
 */

/** How a column's cells are aligned, from `:---`, `:--:`, `---:`. Null where the delimiter says nothing. */
export type ColumnAlign = "left" | "center" | "right" | null;

export interface MarkdownTable extends Span {
    /** The source, exactly as it was found, so a caller can check it has not moved. */
    source: string;
    /** The header cells. Always present: a table without one is not recognised. */
    header: string[];
    /** The body, one array per row. Empty for a header-only table, which is still a table. */
    rows: string[][];
    align: ColumnAlign[];
}

/**
 * A row of a table, as opposed to a line that happens to contain a pipe: at the top level (a quoted
 * or list-indented table converts into an embed in a place the embed cannot live), and with a pipe
 * in it. GFM's three-space tolerance is honoured because a pasted table often has one.
 */
function isRow(text: string): boolean {
    return /^ {0,3}\S/.test(text) && !text.startsWith(">") && text.includes("|");
}

/**
 * `| --- | :--: |`, and it must contain a pipe.
 *
 * Without that last condition `Title` over `-----` — a setext heading, which the dialect does have —
 * would read as a one-column table and be swallowed.
 */
function isDelimiter(text: string): boolean {
    return text.includes("|") && /^ {0,3}[\s:|-]*-[\s:|-]*$/.test(text);
}

/**
 * The cells of one row, unescaped.
 *
 * This is the only place a pipe is ever special, and it is the last: after this the text is either in
 * a cell of a container or in a `<td>`, and `|` is a character like any other in both.
 */
export function splitTableRow(line: string): string[] {
    const cells: string[] = [];
    let current = "";
    let index = line.startsWith("|") ? 1 : 0;
    for (; index < line.length; index++) {
        const char = line[index];
        if (char === "\\" && line[index + 1] === "|") {
            current += "|";
            index++;
        } else if (char === "|") {
            cells.push(current.trim());
            current = "";
        } else {
            current += char;
        }
    }
    if (current.trim() !== "" || cells.length === 0) {
        cells.push(current.trim());
    }
    return cells;
}

function alignOf(cell: string): ColumnAlign {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) {
        return "center";
    }
    return left ? "left" : right ? "right" : null;
}

interface Line extends Span {
    text: string;
}

/** The source as lines with their offsets, which is what every position below is measured in. */
function linesOf(source: string): Line[] {
    const lines: Line[] = [];
    let from = 0;
    for (const text of source.split("\n")) {
        lines.push({ from, to: from + text.length, text });
        from += text.length + 1;
    }
    return lines;
}

/**
 * Fenced code is not markdown. A `| --- |` in a code sample is the sample, not a table.
 *
 * Tracked by counting fences rather than by asking the parser, so that this file stays free of
 * CodeMirror and can be used by a renderer that has no editor in it. A caller that *does* have a
 * syntax tree — the importer, which runs inside one — passes its own ranges as `skip` instead, and
 * they are honoured on top of these.
 */
function fencedLines(lines: Line[]): Set<number> {
    const inside = new Set<number>();
    let fence: string | undefined;
    lines.forEach((line, index) => {
        const match = /^ {0,3}(`{3,}|~{3,})/.exec(line.text);
        if (fence === undefined) {
            if (match) {
                fence = match[1]![0];
                inside.add(index);
            }
            return;
        }
        inside.add(index);
        if (match && match[1]![0] === fence) {
            fence = undefined;
        }
    });
    return inside;
}

export interface FindTableOptions {
    /** Ranges the caller has already decided are not prose — fenced code, as the importer sees it. */
    skip?: readonly Span[];
}

/**
 * Every table in the source, in order, non-overlapping.
 *
 * A table ends at the first line that is not a row, which is how GFM ends one and also how a person
 * writing prose under a table expects it to end.
 */
export function findMarkdownTables(source: string, options: FindTableOptions = {}): MarkdownTable[] {
    const lines = linesOf(source);
    const fenced = fencedLines(lines);
    const tables: MarkdownTable[] = [];

    for (let index = 0; index + 1 < lines.length; index++) {
        const header = lines[index]!;
        const delimiter = lines[index + 1]!;
        if (fenced.has(index) || !isRow(header.text) || isDelimiter(header.text) || !isDelimiter(delimiter.text)) {
            continue;
        }
        const headerCells = splitTableRow(header.text);
        const delimiterCells = splitTableRow(delimiter.text);
        // GFM's own rule, and the one that keeps prose out: the delimiter says how many columns
        // there are, and a header that disagrees is not a table header.
        if (headerCells.length !== delimiterCells.length) {
            continue;
        }
        if (options.skip?.some((range) => header.from >= range.from && header.from <= range.to)) {
            continue;
        }

        let last = index + 1;
        const rows: string[][] = [];
        for (let next = index + 2; next < lines.length; next++) {
            const line = lines[next]!;
            if (!isRow(line.text)) {
                break;
            }
            rows.push(splitTableRow(line.text));
            last = next;
        }

        tables.push({
            from: header.from,
            to: lines[last]!.to,
            source: source.slice(header.from, lines[last]!.to),
            header: headerCells,
            rows,
            align: delimiterCells.map(alignOf)
        });
        // Past the whole table: its rows cannot open another one.
        index = last;
    }

    return tables;
}

/**
 * The table's cells as the importer wants them — header first, the delimiter row dropped, ragged rows
 * left ragged, because a row with a cell missing is a row with a cell missing and the grid should say
 * so rather than invent one.
 */
export function tableCells(table: MarkdownTable): string[][] {
    return [table.header, ...table.rows];
}

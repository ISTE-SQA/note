import { findMarkdownTables, tableCells } from "@note/editor-model";

/**
 * The rectangle a paste into a cell spreads across, when the pasted text is a markdown table and
 * nothing else — or null, and the paste is the cell editor's like any other.
 *
 * Header first and the delimiter row dropped, which is what `tableCells` gives the page's importer
 * too: the two places a markdown table arrives agree on what is in it. Only a whole table, because a
 * paragraph that happens to contain one is text for the cell, which is a document and can hold it.
 */
export function pastedGrid(text: string): string[][] | null {
    const source = text.replace(/\r\n?/g, "\n").trim();
    const tables = findMarkdownTables(source);
    const table = tables.length === 1 ? tables[0]! : undefined;
    return table && table.source.trim() === source ? tableCells(table) : null;
}

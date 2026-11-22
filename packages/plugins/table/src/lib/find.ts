import { snippetAround } from "@note/ui/lib/snippet";
import { cellKey, type Grid } from "./model.js";
import type { ContainerContext, ContainerSearchHit, ContainerSearchRequest } from "@note/plugin-api";

/**
 * Finding inside one table (ADR 0059).
 *
 * The same half of `Ctrl+F` the document answers, in the shape a grid has: the platform's index holds
 * one `search_document` row per container, so left to itself the panel answers a search inside a
 * table with *the table*, once, when what somebody pressing `Ctrl+F` in a table wants is **which
 * cell**.
 *
 * A table is the type where that gap is widest. A document at least shows its matches on screen once
 * you know they are there; a table can be forty rows of numbers where the one that says `Pending` is
 * below the fold, and "this table matched" is a sentence that helps nobody.
 */

/** Where a hit is, in the grid. Handed back to `reveal` untouched. */
export interface CellRange {
    /** Indices into the rendered grid, header row included — the same numbers `data-cell` carries. */
    row: number;
    column: number;
    /** The match inside that cell's text, so the reveal can select the words rather than the cell. */
    from: number;
    to: number;
}

/** Whether a locator names a range of text in one cell. */
export function isCellRange(locator: unknown): locator is CellRange {
    const range = locator as CellRange | undefined;
    return (
        typeof range?.row === "number" &&
        typeof range.column === "number" &&
        typeof range.from === "number" &&
        typeof range.to === "number"
    );
}

/** A cell's text: the text blocks in order, which today is one and is written not to assume it. */
function textOf(grid: Grid, row: string, column: string): string {
    return (grid.cells[cellKey(row, column)] ?? [])
        .filter((block) => block.kind === "text")
        .map((block) => block.text)
        .join("\n");
}

/**
 * What to call the row in the result list.
 *
 * The cell's **address**, not an ordinal, because that is what a reader needs in order to know where
 * they are being sent — and where a table has a header row, the column's own heading says it far
 * better than a number does: “Owner · row 4” is a place in a table somebody wrote, and “row 4,
 * column 3” is a place in a grid.
 */
function addressOf(grid: Grid, row: number, column: number): string {
    if (grid.headerRow && row === 0) {
        return "Column heading";
    }
    const heading = grid.headerRow ? textOf(grid, grid.rows[0]!.id, grid.columns[column]!.id).trim() : "";
    const line = heading.split("\n")[0]?.trim() ?? "";
    return line ? `${line} · row ${row}` : `Row ${row + 1}, column ${column + 1}`;
}

/**
 * Every occurrence of `query` in the grid, cell by cell, in reading order.
 *
 * Plain case-insensitive substring matching, for the reason the document's find gives: inside one
 * container a person expects to type literal characters and find those characters, including the ones
 * that are operators everywhere else in the product.
 */
export function* findInGrid(
    grid: Grid,
    query: string,
    container: { id: string; type: string; icon?: string | null }
): Generator<ContainerSearchHit> {
    const needle = query.toLowerCase();
    if (needle === "") {
        return;
    }
    for (const [row, rowMeta] of grid.rows.entries()) {
        for (const [column, columnMeta] of grid.columns.entries()) {
            const text = textOf(grid, rowMeta.id, columnMeta.id);
            const haystack = text.toLowerCase();
            let at = haystack.indexOf(needle);
            while (at !== -1) {
                const to = at + needle.length;
                yield {
                    // Row, column and offset: stable while the query stands, and distinct for two
                    // matches in one cell — a list keyed by the cell would collapse them into one row.
                    id: `${container.id}#${row}-${column}#${at}`,
                    containerId: container.id,
                    type: container.type,
                    title: addressOf(grid, row, column),
                    icon: container.icon ?? null,
                    snippet: snippetAround(text, at, to),
                    locator: { row, column, from: at, to } satisfies CellRange
                };
                // `to`, not `at + 1`: overlapping matches of one word are one match to a reader.
                at = haystack.indexOf(needle, to);
            }
        }
    }
}

/** The provider, given something that can read the grid as it stands. */
export async function* searchTable(
    ctx: ContainerContext,
    request: ContainerSearchRequest,
    readGridNow: () => Promise<Grid>
): AsyncGenerator<ContainerSearchHit> {
    const grid = await readGridNow();
    if (request.signal.aborted) {
        return;
    }
    yield* findInGrid(grid, request.query, {
        id: ctx.containerId,
        type: ctx.container.value.type,
        icon: ctx.container.value.icon
    });
}

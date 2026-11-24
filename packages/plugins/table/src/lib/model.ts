import { LoroMap, LoroMovableList, LoroText } from "loro-crdt";
import type { LoroDoc } from "loro-crdt";

/**
 * The `table@1` CRDT schema, and every operation that mutates it.
 *
 * ## Why a table is not markdown
 *
 * A GFM table is a line of text with `|` between the cells, which makes the cell separator part of
 * the content. Everything follows from that one mistake: a cell cannot contain a pipe without an
 * escape, cannot contain a newline at all, and cannot contain anything that is not text. Widening a
 * column means rewriting every row. Two people editing different cells of the same row are editing
 * the same line and conflict.
 *
 * Here the structure *is* structure. A cell is a container, not a span of a line, so a pipe is a
 * pipe, a newline is a newline, and nothing anywhere needs escaping.
 *
 * ## The shape
 *
 * ```
 * columns : MovableList<Map{ id, align, width?, birth? }>
 * rows    : MovableList<Map{ id, birth? }>
 * cells   : Map<"<rowId>/<columnId>", MovableList<Block>>
 * meta    : Map{ headerRow }
 *
 * Block   : Map{ id, kind: "text", text: Text }
 * ```
 *
 * Cells are keyed by *row and column id* rather than stored as a list of lists, and that is the load
 * bearing decision. Two people inserting a column at the same time both add one, and every existing
 * cell still names the column it belongs to; with nested lists their inserts would interleave and
 * shift half the grid sideways. It also means an empty cell costs nothing — a missing key *is* the
 * empty cell — and that deleting a column cannot leave rows of different lengths behind.
 *
 * A cell holds a *list of blocks* rather than a string. There is one kind of block and it is text —
 * a cell is ordinary written content, not a place to hang another container off — but the list is
 * what makes the text a `LoroText` of its own, so two people typing in the same cell merge per
 * character the way they do in a document. Earlier versions could put an `embed` block here; a cell
 * that still has one shows its text and ignores the rest.
 *
 * `loro-crdt` is imported for real here rather than as a type. The classes are needed to *construct*
 * nested containers, and ADR 0004 has the build rewrite the specifier to the shell's single WASM
 * instance, which is the same thing it does for Vue.
 */

export type CellAlign = "left" | "center" | "right";

interface ColumnMeta {
    id: string;
    align?: CellAlign;
    /**
     * The share of the grid this column takes, as a percentage of all of them.
     *
     * A **proportion**, not a size, and that is the whole of the design: a table is as wide as it is
     * for reasons of its own — the content, the box it was embedded in, a width somebody dragged onto
     * that box — and how the columns divide that width is a separate question with a separate answer.
     * Stated as percentages the two never fight: narrowing the table narrows every column by the same
     * fraction and the layout the person arranged survives it.
     *
     * Either every column has one or none do (`rebalance`). A table where two columns had been given a
     * share and the rest were still sizing themselves to their text would be a table whose columns
     * changed width as it was typed into, which is exactly the thing being escaped from.
     */
    width?: number;
    /** Which whole-grid write made this column, when one did — see {@link settleBirths}. */
    birth?: string;
}

interface RowMeta {
    id: string;
    /** Which whole-grid write made this row, when one did — see {@link settleBirths}. */
    birth?: string;
}

export interface CellBlock {
    id: string;
    kind: "text";
    text: string;
}

export interface Grid {
    columns: ColumnMeta[];
    rows: RowMeta[];
    /** Keyed `"<rowId>/<columnId>"`. A missing key is an empty cell. */
    cells: Record<string, CellBlock[]>;
    headerRow: boolean;
}

const COLUMNS = "columns";
const ROWS = "rows";
const CELLS = "cells";
const META = "meta";

/**
 * The two kinds of whole-grid write a row or column can be born of. A fill is somebody's content and a
 * scaffold is the blank grid a view draws into an empty table, so a fill wins over a scaffold — and the
 * prefixes are chosen so that, as strings, it also sorts first.
 */
const FILL = "fill:";
const SCAFFOLD = "scaffold:";

/** The key a cell's text is stored under in the cell map: its row and its column. */
export function cellKey(rowId: string, columnId: string): string {
    return `${rowId}/${columnId}`;
}

/**
 * Eight hex characters, for a column or a row.
 *
 * `crypto` and nothing imported, because **this file runs in the service as well as in the browser**
 * — `service/main.ts` imports `clearGrid` and `fillFromCells` from it — and the service image carries
 * `@note/protocol`, `@note/editor-model` and the two SDK packages and nothing else. A helper reached
 * for from here builds and tests perfectly in the workspace and leaves an image whose service cannot
 * start, which is the one failure nothing in this repository would have noticed.
 */
function newId(): string {
    return crypto.randomUUID().slice(0, 8);
}

function columnList(doc: LoroDoc): LoroMovableList {
    return doc.getMovableList(COLUMNS);
}

function rowList(doc: LoroDoc): LoroMovableList {
    return doc.getMovableList(ROWS);
}

function cellMap(doc: LoroDoc): LoroMap {
    return doc.getMap(CELLS);
}

/**
 * The whole grid as plain data.
 *
 * `toJSON` resolves nested containers recursively, so one call is the entire read path — which is
 * what makes the view a pure function of the document rather than a second copy of it that has to be
 * kept in step.
 */
export function readGrid(doc: LoroDoc): Grid {
    const json = doc.toJSON() as {
        columns?: ColumnMeta[];
        rows?: RowMeta[];
        cells?: Record<string, CellBlock[]>;
        meta?: { headerRow?: boolean };
    };
    return {
        columns: json.columns ?? [],
        rows: json.rows ?? [],
        cells: json.cells ?? {},
        headerRow: json.meta?.headerRow !== false
    };
}

/** Whether the table has no columns and no rows — a document nobody has drawn a grid in yet. */
export function isEmpty(doc: LoroDoc): boolean {
    return columnList(doc).length === 0 && rowList(doc).length === 0;
}

// --- structure ---------------------------------------------------------------------------------

function insertColumn(doc: LoroDoc, index: number, birth?: string): string {
    const id = newId();
    const column = columnList(doc).insertContainer(index, new LoroMap());
    column.set("id", id);
    if (birth !== undefined) {
        column.set("birth", birth);
    }
    return id;
}

function insertRow(doc: LoroDoc, index: number, birth?: string): string {
    const id = newId();
    const row = rowList(doc).insertContainer(index, new LoroMap());
    row.set("id", id);
    if (birth !== undefined) {
        row.set("birth", birth);
    }
    return id;
}

/** A blank grid. Called once, when a table container is created. */
export function initialise(
    doc: LoroDoc,
    size: { rows: number; columns: number } = { rows: 3, columns: 3 },
    origin?: string
): void {
    if (!isEmpty(doc)) {
        return;
    }
    const birth = `${SCAFFOLD}${newId()}`;
    for (let index = 0; index < size.columns; index++) {
        insertColumn(doc, index, birth);
    }
    for (let index = 0; index < size.rows; index++) {
        insertRow(doc, index, birth);
    }
    doc.getMap(META).set("headerRow", true);
    doc.commit(origin === undefined ? undefined : { origin });
}

/**
 * Inserts an empty column, at the end unless an index is given, rebalances the widths, and commits.
 * Answers with the new column's id.
 */
export function addColumn(doc: LoroDoc, index?: number): string {
    const id = insertColumn(doc, index ?? columnList(doc).length);
    rebalance(doc);
    doc.commit();
    return id;
}

/** Inserts an empty row, at the end unless an index is given, and commits. Answers with its id. */
export function addRow(doc: LoroDoc, index?: number): string {
    const id = insertRow(doc, index ?? rowList(doc).length);
    doc.commit();
    return id;
}

/** Removes a column and every cell in it, and commits. An id that is not there does nothing. */
export function removeColumn(doc: LoroDoc, columnId: string): void {
    const columns = columnList(doc);
    const index = (columns.toJSON() as ColumnMeta[]).findIndex((column) => column.id === columnId);
    if (index < 0) {
        return;
    }
    columns.delete(index, 1);
    // The cells go with it. Leaving them would be a slow leak of orphaned text that nothing can ever
    // show again, and would resurrect itself if a column id were ever reused.
    for (const row of rowList(doc).toJSON() as RowMeta[]) {
        cellMap(doc).delete(cellKey(row.id, columnId));
    }
    rebalance(doc);
    doc.commit();
}

/** Removes a row and every cell in it, and commits. An id that is not there does nothing. */
export function removeRow(doc: LoroDoc, rowId: string): void {
    const rows = rowList(doc);
    const index = (rows.toJSON() as RowMeta[]).findIndex((row) => row.id === rowId);
    if (index < 0) {
        return;
    }
    rows.delete(index, 1);
    for (const column of columnList(doc).toJSON() as ColumnMeta[]) {
        cellMap(doc).delete(cellKey(rowId, column.id));
    }
    doc.commit();
}

/** Moves a row from one index to another, and commits when it moved. */
export function moveRow(doc: LoroDoc, from: number, to: number): void {
    if (from !== to) {
        rowList(doc).move(from, to);
        doc.commit();
    }
}

/** Moves a column from one index to another, and commits when it moved. */
export function moveColumn(doc: LoroDoc, from: number, to: number): void {
    if (from !== to) {
        columnList(doc).move(from, to);
        doc.commit();
    }
}

/** Sets how a column's cells are aligned, and commits. An id that is not there does nothing. */
export function setAlign(doc: LoroDoc, columnId: string, align: CellAlign): void {
    const columns = columnList(doc);
    const index = (columns.toJSON() as ColumnMeta[]).findIndex((column) => column.id === columnId);
    const column = index < 0 ? null : columns.get(index);
    if (column instanceof LoroMap) {
        column.set("align", align);
        doc.commit();
    }
}

/** Says whether the first row is a header, and commits. */
export function setHeaderRow(doc: LoroDoc, headerRow: boolean): void {
    doc.getMap(META).set("headerRow", headerRow);
    doc.commit();
}

// --- column widths -----------------------------------------------------------------------------

/** Under this a column is a sliver with nothing legible in it, and the handle that made it unreachable. */
export const MIN_COLUMN_SHARE = 4;

function columnMapsOf(doc: LoroDoc): { meta: ColumnMeta; map: LoroMap }[] {
    const columns = columnList(doc);
    const metas = columns.toJSON() as ColumnMeta[];
    const out: { meta: ColumnMeta; map: LoroMap }[] = [];
    for (let index = 0; index < columns.length; index++) {
        const map = columns.get(index);
        const meta = metas[index];
        if (map instanceof LoroMap && meta) {
            out.push({ meta, map });
        }
    }
    return out;
}

/** Two decimals: enough that ten columns still add up, few enough to compare and to read in a diff. */
function share(value: number): number {
    return Math.round(value * 100) / 100;
}

/**
 * Writes the columns' shares, normalised so they add up to a hundred.
 *
 * Normalising here rather than trusting the caller is what makes the invariant hold under
 * concurrency: two people dragging two different boundaries produce two sets of numbers, the CRDT
 * takes one field from each, and the sum is then whatever it happens to be. Percentages that do not
 * add up are not wrong by much — every column is off by the same factor — but a table that drifts a
 * little wider on every edit is a table that eventually looks broken. Anything that reads them
 * divides by the total anyway; this keeps the stored numbers honest.
 */
export function setColumnWidths(doc: LoroDoc, widths: Record<string, number>): void {
    if (writeColumnWidths(doc, widths)) {
        doc.commit();
    }
}

/**
 * {@link setColumnWidths} without the commit, for a caller whose own commit it is part of. False when
 * there was nothing to divide.
 */
function writeColumnWidths(doc: LoroDoc, widths: Record<string, number>): boolean {
    const columns = columnMapsOf(doc);
    const raw = columns.map(({ meta }) => Math.max(MIN_COLUMN_SHARE, widths[meta.id] ?? meta.width ?? 0));
    const total = raw.reduce((sum, value) => sum + value, 0);
    if (total <= 0) {
        return false;
    }
    columns.forEach(({ map }, index) => map.set("width", share((raw[index]! / total) * 100)));
    return true;
}

/** Back to columns that size themselves to what is in them. */
export function clearColumnWidths(doc: LoroDoc): void {
    for (const { map } of columnMapsOf(doc)) {
        map.delete("width");
    }
    doc.commit();
}

/**
 * Keeps "every column has a share, or none do" true across an insert or a delete.
 *
 * A new column in a table whose widths were arranged arrives with none, and a deleted one leaves its
 * share behind as a gap — in both cases the remaining numbers no longer describe the grid. The new
 * column is given an even share and everything is scaled back to a hundred, which reads as "the others
 * each gave up a little", and is the only redistribution that does not privilege one of them.
 */
function rebalance(doc: LoroDoc): void {
    const columns = columnMapsOf(doc);
    if (columns.length === 0 || !columns.some(({ meta }) => meta.width !== undefined)) {
        return;
    }
    const even = 100 / columns.length;
    writeColumnWidths(doc, Object.fromEntries(columns.map(({ meta }) => [meta.id, meta.width ?? even])));
}

// --- cell content ------------------------------------------------------------------------------

function blocksOf(doc: LoroDoc, rowId: string, columnId: string): LoroMovableList {
    return cellMap(doc).getOrCreateContainer(cellKey(rowId, columnId), new LoroMovableList());
}

function appendBlock(blocks: LoroMovableList): LoroMap {
    const block = blocks.pushContainer(new LoroMap());
    block.set("id", newId());
    block.set("kind", "text");
    return block;
}

/**
 * The cell's text container: the block with this id, or — when the caller has none, which is every
 * caller that did not already read the cell — the first text block there is.
 *
 * Falling back to *append* instead would give a cell a second text field every time something wrote
 * to it without naming a block, and only the first would ever be shown again.
 */
function textBlockAt(blocks: LoroMovableList, blockId: string | null): LoroText | null {
    for (let index = 0; index < blocks.length; index++) {
        const block = blocks.get(index);
        if (!(block instanceof LoroMap)) {
            continue;
        }
        const matches = blockId === null ? block.get("kind") === "text" : block.get("id") === blockId;
        if (matches) {
            const text = block.get("text");
            return text instanceof LoroText ? text : null;
        }
    }
    return null;
}

/**
 * The cell's own `LoroText`, made if it is not there yet — what the editor binds to (ADR 0072).
 *
 * This is the whole of "a cell is a document": the same `NoteEditor` the document plugin mounts,
 * pointed at this text instead of a container's `CONTENT`. Everything that follows from that —
 * headings, lists, code blocks, an embedded container, live preview, the slash menu — is the editor's
 * and had to be built nowhere.
 *
 * Created rather than returned empty, because CodeMirror binds to a container and cannot be handed
 * one later — which is why callers pass `origin`. Making a cell's text is *mounting*, not typing, and
 * a page whose undo stack begins with one step per cell walks back through scaffolding nobody wrote
 * before it reaches the paragraph above the table (ADR 0084). The origin this file is given is
 * `SETUP_ORIGIN`; it is not imported, because this module is also loaded by the service under node,
 * where `@note/editor-document` is a browser package. `test/model.test.ts` holds the two literals
 * together. `getOrCreateContainer` on the cell key makes the *list* safe against two people opening
 * the same empty cell at once; the text block inside it is the pre-existing race the file already
 * has, and its cost is unchanged — two blocks, of which the first is shown.
 */
export function cellTextContainer(doc: LoroDoc, rowId: string, columnId: string, origin?: string): LoroText {
    const blocks = blocksOf(doc, rowId, columnId);
    const existing = textBlockAt(blocks, null);
    if (existing) {
        return existing;
    }
    const block = appendBlock(blocks);
    const text = block.setContainer("text", new LoroText());
    doc.commit(origin === undefined ? undefined : { origin });
    return text;
}

/** The cell's text: the block with this id, or its first text block, made when it has none. */
function cellTextFor(doc: LoroDoc, rowId: string, columnId: string, blockId: string | null): LoroText {
    const blocks = blocksOf(doc, rowId, columnId);
    return textBlockAt(blocks, blockId) ?? appendBlock(blocks).setContainer("text", new LoroText());
}

/**
 * Rewrites a text as the smallest edit that gets it to `next`, without committing. False when it
 * already said that.
 *
 * Replacing the whole `LoroText` would be correct for one person and wrong for two: a wholesale
 * delete-and-insert conflicts with every concurrent edit to the same cell, so the other person's
 * typing disappears. Trimming the common prefix and suffix turns "the field now says this" back into
 * the insertion or deletion it actually was, which is what the CRDT can merge.
 */
function rewriteText(text: LoroText, next: string): boolean {
    const current = text.toString();
    if (current === next) {
        return false;
    }

    let prefix = 0;
    const shortest = Math.min(current.length, next.length);
    while (prefix < shortest && current[prefix] === next[prefix]) {
        prefix++;
    }
    let suffix = 0;
    while (suffix < shortest - prefix && current[current.length - 1 - suffix] === next[next.length - 1 - suffix]) {
        suffix++;
    }

    const removed = current.length - prefix - suffix;
    if (removed > 0) {
        text.delete(prefix, removed);
    }
    const inserted = next.slice(prefix, next.length - suffix);
    if (inserted) {
        text.insert(prefix, inserted);
    }
    return true;
}

/** Writes a cell's text as the smallest edit that gets there (see {@link rewriteText}), and commits. */
export function setCellText(doc: LoroDoc, rowId: string, columnId: string, blockId: string | null, next: string): void {
    if (rewriteText(cellTextFor(doc, rowId, columnId, blockId), next)) {
        doc.commit();
    }
}

/**
 * Empties a grid — every row, every column, every cell — leaving a document {@link fillFromCells} can
 * fill as though it were new.
 *
 * The pair exists because "replace this table's contents" is one thing a caller wants and two things
 * the document needs. Merging a rectangle into a grid of a different shape has no answer anybody
 * would predict: three rows written over four leaves a fourth nobody asked about, and columns that
 * used to hold something now hold half of it.
 *
 * Deleting rather than starting a fresh document, and that is the whole point of doing it this way:
 * this is a CRDT with other peers in it. A new `LoroDoc` shares no history with the one on the
 * server, so its "update" is a second document rather than a change to the first, and the two would
 * merge into a grid with both sets of rows in it.
 */
export function clearGrid(doc: LoroDoc): void {
    const columns = columnList(doc);
    const rows = rowList(doc);
    const cells = cellMap(doc);
    for (const key of cells.keys()) {
        cells.delete(key);
    }
    if (rows.length > 0) {
        rows.delete(0, rows.length);
    }
    if (columns.length > 0) {
        columns.delete(0, columns.length);
    }
    doc.commit();
}

/**
 * Writes a grid of plain strings into the document as new columns and rows, one block of text per
 * non-empty cell — what an import and the service's `fill` start from.
 *
 * This is how a markdown table stops being one: the pipes are parsed once, on arrival, and from then
 * on the grid is the document. Cell strings arrive already unescaped, so a `\|` that a person typed
 * to mean a pipe becomes a pipe and never needs escaping again.
 */
export function fillFromCells(doc: LoroDoc, cells: string[][], options: { headerRow?: boolean } = {}): void {
    const birth = `${FILL}${newId()}`;
    const width = cells.reduce((widest, row) => Math.max(widest, row.length), 0);
    const columnIds = Array.from({ length: width }, (_, index) => insertColumn(doc, index, birth));
    cells.forEach((row, rowIndex) => {
        const rowId = insertRow(doc, rowIndex, birth);
        row.forEach((value, columnIndex) => {
            const columnId = columnIds[columnIndex];
            if (columnId && value !== "") {
                const block = appendBlock(blocksOf(doc, rowId, columnId));
                block.setContainer("text", new LoroText()).insert(0, value);
            }
        });
    });
    doc.getMap(META).set("headerRow", options.headerRow !== false);
    doc.commit();
}

// --- concurrent births -------------------------------------------------------------------------

/**
 * The birth that is the table, when the rows and columns carry more than one — or nothing.
 *
 * A fill before a scaffold, and between two of a kind the smallest, so that every peer looking at the
 * same merged document picks the same one without asking anybody.
 */
function winningBirth(grid: Grid): string | undefined {
    const births = new Set<string>();
    for (const item of [...grid.columns, ...grid.rows]) {
        if (item.birth !== undefined) {
            births.add(item.birth);
        }
    }
    return births.size > 1 ? [...births].sort()[0] : undefined;
}

/** Deletes the items with these ids from a row or column list, and the cells under these keys. */
function deleteItems(doc: LoroDoc, list: LoroMovableList, ids: Set<string>, keys: string[]): void {
    const items = list.toJSON() as { id: string }[];
    for (let index = items.length - 1; index >= 0; index--) {
        if (ids.has(items[index]!.id)) {
            list.delete(index, 1);
        }
    }
    for (const key of keys) {
        cellMap(doc).delete(key);
    }
}

/**
 * Takes back the blank rows and columns of a grid that was born twice, and commits. True when it did.
 *
 * An empty table is given its rows by whichever view opens it first ({@link initialise}), and a pasted
 * one arrives already filled ({@link fillFromCells}). Each is a list insert, and list inserts made
 * concurrently do not conflict — they **interleave**. So a view that opened the new table before its
 * content reached it, which the desktop app does by design (its own copy answers the window at once,
 * and has not yet heard of a container made a moment ago on the server), drew a 3 × 3 scaffold beside
 * the pasted 2 × 4 grid, and the merge was a 5 × 7 table with the paste in one corner (2026-11-24).
 * Two windows opening one blank table at once is the same race and gave a 6 × 6 one.
 *
 * Nothing can stop the two writes happening, so the merge is what is repaired: every row and column
 * remembers which whole-grid write made it, and when a document holds more than one, the losers'
 * rows and columns that hold nothing go. One that somebody has typed into stays — a row of somebody's
 * words is not scaffolding, whatever made it. Rows and columns added one at a time carry no birth
 * and are never touched. Idempotent, and every peer agrees on the outcome, so two of them repairing at
 * once delete the same things.
 */
export function settleBirths(doc: LoroDoc, origin?: string): boolean {
    const grid = readGrid(doc);
    const winner = winningBirth(grid);
    if (winner === undefined) {
        return false;
    }
    const holds = (rowId: string, columnId: string): boolean => cellText(grid.cells[cellKey(rowId, columnId)]) !== "";
    const loses = (item: { birth?: string }): boolean => item.birth !== undefined && item.birth !== winner;
    const rows = grid.rows.filter((row) => loses(row) && !grid.columns.some((column) => holds(row.id, column.id)));
    const columns = grid.columns.filter(
        (column) => loses(column) && !grid.rows.some((row) => holds(row.id, column.id))
    );
    if (rows.length === 0 && columns.length === 0) {
        return false;
    }
    const keys = Object.keys(grid.cells).filter((key) => {
        const [rowId, columnId] = key.split("/");
        return rows.some((row) => row.id === rowId) || columns.some((column) => column.id === columnId);
    });
    deleteItems(doc, rowList(doc), new Set(rows.map((row) => row.id)), keys);
    deleteItems(doc, columnList(doc), new Set(columns.map((column) => column.id)), []);
    if (columns.length > 0) {
        rebalance(doc);
    }
    doc.commit(origin === undefined ? undefined : { origin });
    return true;
}

// --- pasting a grid ----------------------------------------------------------------------------

/** The ids of `count` consecutive rows or columns from `start`, appending as many as the list is short of. */
function idsFrom(list: LoroMovableList, start: number, count: number, insert: (index: number) => string): string[] {
    const ids = (list.toJSON() as { id: string }[]).slice(start, start + count).map((item) => item.id);
    while (ids.length < count) {
        ids.push(insert(list.length));
    }
    return ids;
}

/**
 * Writes a rectangle of strings into the grid with its top-left corner on a cell, and commits once —
 * a grid pasted into a cell. True when it was written; false when that cell is gone.
 *
 * It is what a spreadsheet does: each string replaces what its cell held, the table grows by rows and
 * columns at the end only as far as the rectangle runs past it, and nothing outside the rectangle is
 * touched. A ragged row leaves the cells it has no string for as they were. A header row in what was
 * pasted is just its first row: where it lands is the cell it was pasted into, not the table's head.
 */
export function pasteCells(doc: LoroDoc, at: { rowId: string; columnId: string }, cells: string[][]): boolean {
    const rowIndex = (rowList(doc).toJSON() as RowMeta[]).findIndex((row) => row.id === at.rowId);
    const columnIndex = (columnList(doc).toJSON() as ColumnMeta[]).findIndex((column) => column.id === at.columnId);
    const width = cells.reduce((widest, row) => Math.max(widest, row.length), 0);
    if (rowIndex < 0 || columnIndex < 0 || width === 0) {
        return false;
    }
    const before = columnList(doc).length;
    const columnIds = idsFrom(columnList(doc), columnIndex, width, (index) => insertColumn(doc, index));
    const rowIds = idsFrom(rowList(doc), rowIndex, cells.length, (index) => insertRow(doc, index));
    if (columnList(doc).length !== before) {
        rebalance(doc);
    }
    cells.forEach((row, r) => {
        row.forEach((value, c) => rewriteText(cellTextFor(doc, rowIds[r]!, columnIds[c]!, null), value));
    });
    doc.commit();
    return true;
}

// --- projections -------------------------------------------------------------------------------

/**
 * A cell's text blocks joined — what search, the agent and `toText` see.
 *
 * The `kind` is checked even though there is only one kind: a document written by an older version can
 * hold an `embed` block, and reading `text` off one would put an `undefined` in the middle of a row.
 */
export function cellText(blocks: CellBlock[] | undefined): string {
    return (blocks ?? [])
        .filter((block) => block.kind === "text")
        .map((block) => block.text)
        .join(" ")
        .trim();
}

/** The table as tab-separated text, a line per row: what `toText` and a plain-text copy give. */
export function gridToText(grid: Grid): string {
    return grid.rows
        .map((row) => grid.columns.map((column) => cellText(grid.cells[cellKey(row.id, column.id)])).join("\t"))
        .join("\n");
}

function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const CELL_STYLE = "border:1px solid #d0d7de;padding:4px 8px;vertical-align:top";

/**
 * The grid as a `<table>` for the body of a mail (ADR 0050).
 *
 * Inline styles and nothing else, because a mail client strips stylesheets and classes; borders are
 * spelled out on every cell because `border-collapse` on the table is the one thing Outlook honours.
 * A newline in a cell is a `<br>`, which is the thing a GFM table could never have carried.
 */
export function gridToHtml(grid: Grid): string {
    const colgroup = grid.columns.some((column) => column.width !== undefined)
        ? `<colgroup>${grid.columns
              .map((column) => (column.width === undefined ? "<col>" : `<col style="width:${column.width}%">`))
              .join("")}</colgroup>`
        : "";
    const rowHtml = (row: RowMeta, header: boolean): string => {
        const tag = header ? "th" : "td";
        const cells = grid.columns.map((column) => {
            const style = `${CELL_STYLE};text-align:${column.align ?? "left"}${header ? ";font-weight:600;background:#f6f8fa" : ""}`;
            const text = escapeHtml(cellText(grid.cells[cellKey(row.id, column.id)])).replace(/\r?\n/g, "<br>");
            return `<${tag} style="${style}">${text}</${tag}>`;
        });
        return `<tr>${cells.join("")}</tr>`;
    };
    const [first, ...rest] = grid.rows;
    const head = grid.headerRow && first ? `<thead>${rowHtml(first, true)}</thead>` : "";
    const bodyRows = grid.headerRow ? rest : grid.rows;
    return (
        `<table style="border-collapse:collapse;margin:8px 0">${colgroup}${head}` +
        `<tbody>${bodyRows.map((row) => rowHtml(row, false)).join("")}</tbody></table>`
    );
}

/** The same table in the plain-text alternative: one line per row, cells between bars. */
export function gridToPlainText(grid: Grid): string {
    return grid.rows
        .map((row) =>
            grid.columns
                .map((column) => cellText(grid.cells[cellKey(row.id, column.id)]).replace(/\s*\r?\n\s*/g, " "))
                .join(" | ")
        )
        .join("\n");
}

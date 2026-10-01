import TableExport from "./views/TableExport.vue";
import TableView from "./views/TableView.vue";
import { addColumn, addRow, fillFromCells, gridToHtml, gridToPlainText, gridToText, readGrid } from "./lib/model.js";
import { gridFor } from "./lib/grids.js";
import { findInGrid, isCellRange, searchTable, type CellRange } from "./lib/find.js";
import "./style.css";
import { manifest } from "../manifest.js";
import type { ContainerContext, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import { encodeBase64 } from "@note/protocol";
import { LoroDoc } from "loro-crdt";
import type { Component } from "vue";

/**
 * Where in this grid those words are, or nothing.
 *
 * Reads the CRDT rather than the mounted grid, because `reveal` may be the first thing that happens
 * to a table the shell has only just embedded — and `ctx.document` is the same reference-counted
 * handle the view itself holds, so this costs no second subscription.
 */
async function cellFor(ctx: ContainerContext, query: string | undefined): Promise<CellRange | undefined> {
    if (!query?.trim()) {
        return undefined;
    }
    const handle = await ctx.document(ctx.containerId);
    await handle.ready;
    const container = ctx.container.value;
    const first = findInGrid(readGrid(handle.doc), query.trim(), { id: ctx.containerId, type: container.type }).next();
    const locator = first.done ? undefined : first.value.locator;
    return isCellRange(locator) ? locator : undefined;
}

/**
 * The table container type (`Note.md` §7.1).
 *
 * A table is a container rather than a block of markdown because everything a person expects of a
 * table needs structure that markdown does not have: a column you can delete without rewriting every
 * row, a cell that can hold a newline, and content that never has to be escaped. See `model.ts`.
 */
const table: ContainerTypeImpl = {
    type: "table",

    /**
     * One component for `full` and `embed` alike — a table embedded in a document is the same grid,
     * and editing it in place is the entire point of it being a container instead of a picture.
     * `TableView` reads `ctx.permission` for whether the controls appear.
     */
    render(): Component {
        return TableView;
    },

    /**
     * `Ctrl+F` inside a table: which cell, not the fact that the table matched (ADR 0059).
     *
     * The type where the platform's one-row-per-container index is least useful — a table can be
     * forty rows of numbers, and "this table matched" does not say which one. `lib/find.ts` walks the
     * grid in reading order and names each hit by its cell's own address.
     */
    search(ctx, request) {
        return searchTable(ctx, request, async () => {
            const handle = await ctx.document(ctx.containerId);
            await handle.ready;
            return readGrid(handle.doc);
        });
    },

    /**
     * Puts the caret in that cell with the words selected.
     *
     * **Two ways of being told which cell.** A hit from this table's own `Ctrl+F` carries the cell
     * range this type wrote (`lib/find.ts`). A hit from the platform's index carries nothing of the
     * sort — there is one `search_document` row per container, so all it can say is that this table
     * matched — and what it does carry is the words somebody typed. Finding them again in the grid is
     * the same walk the panel makes, and it is the difference between landing on the table and
     * landing in the cell that matched: the page above already scrolled to the card, and a reader who
     * searched for a word wants the word.
     *
     * The **first** match, in reading order, like every other "go to it" in this product. A second
     * press of the search is how a person asks for the next one.
     *
     * `false` for everything that is not a fault and is not placeable: a locator this type did not
     * write, a query whose words are not literally in the grid (the index stems and this does not),
     * and a table with no grid mounted in this view. The page keeps whatever it had already shown.
     */
    async reveal(ctx, hit) {
        const at = isCellRange(hit.locator) ? hit.locator : await cellFor(ctx, hit.query);
        return at ? (gridFor(ctx)?.select(at) ?? false) : false;
    },

    /**
     * A table on a page is **part of that page** (ADR 0084): made there, filed there, and a container
     * at all only because that is how two people edit one grid without fighting over a line of text.
     *
     * What it buys is behaviour rather than looks. The page's undo stack reaches in here, so Ctrl-Z in
     * the prose above takes back the word just typed in a cell — which is what a person means by it,
     * and what a grid in its own document could not do.
     *
     * The card goes with it and needs no separate saying: `embedChrome` defaults to `none` for a type
     * that declares this, because a frame around something that is part of the page is a second frame
     * around content that has borders of its own.
     *
     * Only where it is filed, mind. The same table embedded on another page is a reference there, and
     * the shell decides that per instance — this says what a table *can* be, not what each one is.
     */
    partOfPage: true,

    /**
     * And no empty frame around it either: a table is as wide as its columns.
     *
     * The grid already sized itself — `width: max-content; max-width: 100%` — but the card it was
     * mounted in was the width of the page regardless, which is what everything the editor draws
     * against a card had to be taught to measure around (`traceExtent`). Saying it here makes the box
     * and the grid the same shape, and three short columns stop sitting at the left of half a page.
     */
    embedSize: "natural",

    /**
     * The text projection (§5), tab-separated by row.
     *
     * Tabs rather than pipes: this is what search indexes and what the agent reads, and a pipe would
     * suggest a markdown table that could be round-tripped, which this deliberately is not.
     */
    async toText(ctx) {
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        return gridToText(readGrid(handle.doc));
    },

    async toExportable(): Promise<Component> {
        return TableExport;
    },

    /**
     * In a mail, a table is a `<table>` where it was embedded — never a PDF of one at the bottom
     * (ADR 0050). The grid is plain data, so this needs no view and no render service.
     */
    async toMessage(ctx) {
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        const grid = readGrid(handle.doc);
        return { html: gridToHtml(grid), text: gridToPlainText(grid) };
    },

    /**
     * How a *markdown* table becomes a real one (§2.5).
     *
     * The document plugin owns markdown and knows a `| a | b |` when it parses one; this plugin owns
     * `table@1` and knows how to fill it. Neither should import the other — a document must work with
     * the table plugin uninstalled, and it does: `capabilities.get` returns undefined and the markdown
     * table stays markdown. Routing through the platform is what keeps that true.
     */
    capabilities: [
        {
            name: "table.fromCells",
            description: "Creates a table container from a rectangle of plain strings.",
            argsSchema: {
                type: "object",
                required: ["cells"],
                properties: {
                    cells: { type: "array", items: { type: "array", items: { type: "string" } } },
                    parentId: { type: "string" },
                    title: { type: "string" },
                    headerRow: { type: "boolean" }
                }
            },
            async invoke(args, ctx) {
                const { cells, parentId, title, headerRow } = args as {
                    cells: string[][];
                    parentId?: string | null;
                    title?: string;
                    headerRow?: boolean;
                };
                // Filled here and sent with the create (ADR 0223). Creating it empty and then opening
                // it was two more round trips, one of them asking the server for a document it had
                // made blank a moment before, and a paste of a dozen tables waited on all of them.
                const doc = new LoroDoc();
                fillFromCells(doc, cells, { headerRow: headerRow !== false });
                const container = await ctx.containers.create({
                    type: "table",
                    parentId: parentId ?? null,
                    title: title ?? "Table",
                    crdt: encodeBase64(doc.export({ mode: "update" }))
                });
                return { containerId: container.id };
            }
        }
    ],

    actions: [
        {
            id: "table.addRow",
            label: "Add a row",
            icon: "rows-3",
            requires: "edit",
            async run(ctx) {
                const handle = await ctx.document(ctx.containerId);
                await handle.ready;
                addRow(handle.doc);
            }
        },
        {
            id: "table.addColumn",
            label: "Add a column",
            icon: "columns-3",
            requires: "edit",
            async run(ctx) {
                const handle = await ctx.document(ctx.containerId);
                await handle.ready;
                addColumn(handle.doc);
            }
        }
    ]
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [table]
};

export default plugin;
export { fillFromCells, initialise, isEmpty, readGrid, type Grid } from "./lib/model.js";

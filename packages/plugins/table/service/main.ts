import { serveTextProjection, type Logger } from "@note/plugin-sdk-server";
import { LoroDoc } from "loro-crdt";
import { clearGrid, fillFromCells } from "../src/lib/model.js";

/**
 * The table plugin's backend service — and it exists for exactly one reason (ADR 0036).
 *
 * A table's content is `table@1`: two movable lists of column and row ids and a map of cells keyed
 * `"<rowId>/<columnId>"`. Nobody but this plugin knows that, so before the projection door the
 * platform's honest answer for a table was its title — which meant "summarise the figures in this
 * table" was answered from the word "Figures".
 *
 * It mirrors nothing, watches nothing and holds no connection: no event stream, no reconcile, no
 * poll. Two questions now rather than one: it also *fills* a table (`table.setCells`), because a
 * layout the platform does not own could be read by anything and written by a browser only, and the
 * assistant has no browser.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[table] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[table] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[table] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[table] ${message}`, meta ?? "")
};

/** What a cell holds: blocks, of which only text exists so far (see `src/model.ts`). */
interface CellBlock {
    kind: string;
    text?: string;
}

interface Grid {
    columns?: { id: string }[];
    rows?: { id: string }[];
    cells?: Record<string, CellBlock[]>;
    meta?: { headerRow?: boolean };
}

/**
 * A table as a markdown table, which is the shape a language model reads best and a person reads at
 * all. Row and column *ids* never appear: they are storage, and a grid described by uuid fragments
 * is less legible than the title it replaced.
 */
function render(grid: Grid): string {
    const columns = grid.columns ?? [];
    const rows = grid.rows ?? [];
    if (columns.length === 0 || rows.length === 0) {
        return "";
    }
    const cells = grid.cells ?? {};
    const text = (rowId: string, columnId: string): string =>
        (cells[`${rowId}/${columnId}`] ?? [])
            .map((block) => block.text ?? "")
            .join(" ")
            .replace(/\s+/g, " ")
            // A pipe inside a cell would end the column early, and a newline would end the row.
            .replace(/\|/g, "\\|")
            .trim();

    const lines: string[] = [];
    const headerRow = grid.meta?.headerRow !== false;
    const [first, ...rest] = rows;
    const body = headerRow ? rest : rows;

    // A grid with no header row still gets one, because a markdown table without a header is not a
    // markdown table. It is empty rather than invented: naming the columns "Column 1" would be this
    // service asserting something about the data that nobody wrote.
    const header = headerRow && first ? columns.map((column) => text(first.id, column.id)) : columns.map(() => "");
    lines.push(`| ${header.join(" | ")} |`);
    lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
    for (const row of body) {
        lines.push(`| ${columns.map((column) => text(row.id, column.id)).join(" | ")} |`);
    }
    return lines.join("\n");
}

/** A rectangle of strings, defensively: this arrives as JSON from a model. */
function rectangle(value: unknown): string[][] {
    if (!Array.isArray(value)) {
        throw new Error("`cells` must be an array of rows, each row an array of strings");
    }
    return value.map((row) => {
        if (!Array.isArray(row)) {
            throw new Error("Every row of `cells` must itself be an array");
        }
        // A number in a table of figures is the ordinary case and refusing it would be pedantry;
        // anything with no sensible text is empty rather than "[object Object]".
        return row.map((cell) =>
            typeof cell === "string" ? cell : typeof cell === "number" || typeof cell === "boolean" ? String(cell) : ""
        );
    });
}

const service = serveTextProjection({
    pluginId: "dev.note.table",
    env: "TABLE",
    defaultPort: 4315,
    logger,
    async project({ containerId, client }) {
        const { snapshot } = await client.getContainerCrdt(containerId);
        if (snapshot.length === 0) {
            return "";
        }
        const doc = new LoroDoc();
        doc.import(snapshot);
        // `toJSON` resolves the nested containers recursively, which is the entire read path — the
        // same one the view uses (`readGrid`), so what the agent reads is what the screen shows.
        return render(doc.toJSON() as Grid);
    },
    handlers: {
        /**
         * `table.setCells` — the table's own contents, replaced, from somewhere with no browser.
         *
         * The reason this service stopped being only a projection. A `table@1` is a layout the
         * platform does not own, so until `PUT /api/containers/:id/crdt` existed the only thing that
         * could write one was a page: the assistant could create a grid of the right size and had no
         * way to put a number in it, and said so in its answer, which is a door with nothing behind
         * it. `fromCells` stays in the browser — it is what a person's paste calls, and it *creates*
         * a container — and this is the same fill with the container already made.
         *
         * **Read, then write, then send only what changed.** The document is imported from the
         * platform's copy and the update is exported `from` that version, so this is a peer's change
         * and not one peer's whole opinion: somebody typing in the next cell keeps their edit. Every
         * row and column that was there is removed first, because "replaces" is what the capability
         * says and merging into a grid of a different shape has no answer anybody would predict.
         */
        async "table.setCells"(envelope) {
            const payload = (envelope.payload ?? {}) as { cells?: unknown; headerRow?: unknown };
            const cells = rectangle(payload.cells);
            if (cells.length === 0) {
                throw new Error("`cells` was empty; a table needs at least one row");
            }

            const { snapshot } = await service.client.getContainerCrdt(envelope.containerId);
            const doc = new LoroDoc();
            if (snapshot.length > 0) {
                doc.import(snapshot);
            }
            const from = doc.version();
            clearGrid(doc);
            fillFromCells(doc, cells, { headerRow: payload.headerRow !== false });

            const update = doc.export({ mode: "update", from });
            const applied = await service.client.writeContainerCrdt(envelope.containerId, update);
            logger.info(`filled ${envelope.containerId}`, { rows: cells.length, bytes: applied });
            return { rows: cells.length, columns: cells.reduce((widest, row) => Math.max(widest, row.length), 0) };
        }
    }
});

const port = await service.rpc.listening;
logger.info(`table projection service listening on ${port}`);

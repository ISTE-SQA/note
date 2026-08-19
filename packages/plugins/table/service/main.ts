import { serveTextProjection, type Logger } from "@note/plugin-sdk-server";
import { LoroDoc } from "loro-crdt";

/**
 * The table plugin's backend service — and it exists for exactly one reason (ADR 0036).
 *
 * A table's content is `table@1`: two movable lists of column and row ids and a map of cells keyed
 * `"<rowId>/<columnId>"`. Nobody but this plugin knows that, so before the projection door the
 * platform's honest answer for a table was its title — which meant "summarise the figures in this
 * table" was answered from the word "Figures".
 *
 * It mirrors nothing, watches nothing and holds no connection: no event stream, no reconcile, no
 * poll. One question, one answer.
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
    }
});

const port = await service.rpc.listening;
logger.info(`table projection service listening on ${port}`);

import type { PluginManifestInput } from "@note/protocol";

/**
 * The table container type (`Note.md` §7.1).
 *
 * `crdt.schema` tells the platform what the document's bytes mean without loading this bundle:
 * `table@1` is the shape in `src/model.ts` — a movable list of columns, one of rows, and a map of
 * cells keyed by the pair. That is what lets the server derive a search projection server-side.
 */
export const manifest = {
    id: "dev.note.table",
    version: "0.1.0",
    name: "Table",
    description: "Tables with editable cells, row and column controls, and containers inside cells.",
    icon: "table",
    backend: {
        // Overridden at build time by TABLE_SERVICE_URL; this is where `npm run dev` puts it.
        // One action, `container.toText`: `table@1` is a layout only this plugin can read, so before
        // ADR 0036 a table's text was its title (see `service/main.ts`). Nothing is mirrored and
        // nothing is watched, so no events are asked for.
        baseUrl: process.env.TABLE_SERVICE_URL ?? "http://127.0.0.1:4315",
        events: []
    },
    triggers: [],
    containerTypes: [
        {
            type: "table",
            name: "Table",
            icon: "table",
            // A table belongs to the page it is on. One sitting loose in a directory is a
            // spreadsheet nobody named, and the tree fills up with them. An unsent mail and an
            // unsent chat message are pages too (`document@1`): "here are the numbers" is a table,
            // and it is made in the reply rather than somewhere else and dragged in.
            //
            // **And in a table**, since ADR 0072: a cell is a page too, and a comparison inside a
            // cell of a comparison is a thing people write.
            creatableIn: ["document", "mail-draft", "rocketchat-draft", "table"],
            /**
             * What a cell holds is what is embedded in it, and that is anything (ADR 0072).
             *
             * This used to be `[]`, under the sentence "cells are content, not a place to hang
             * containers" — which was true of the `<textarea>` a cell used to be and is the whole of
             * what changed. A cell is the document editor now, so `/table`, `/embed` and a drop from
             * the sidebar all work in one, and what they make is filed under the table exactly as a
             * document's embeds are filed under the document.
             */
            contains: ["*"],
            referencable: false,
            copyable: true,
            requiresConfiguration: false,
            // A table is a thing, not a place: opening it shows the grid rather than a listing. It
            // does have children now — whatever its cells embed — and they hang off it in the tree
            // the way a document's do, which is how they are found when a cell is not on screen.
            structural: false,
            capabilities: [
                {
                    name: "table.fromCells",
                    /** Creates a table from strings the caller already had. Reaches nothing outside. */
                    risk: "write",
                    description: "Creates a table container from a rectangle of plain strings.",
                    /*
                     * Registered in a page and nowhere else (`src/index.ts`), because it is what a
                     * *person's* gesture calls: the document plugin turning a pasted `| a | b |` into
                     * a real table, through the platform so that neither plugin imports the other.
                     *
                     * Saying so is what keeps it out of the assistant's list of capabilities. It was
                     * offered there for a year and answered "the dev.note.table service refused that
                     * action" every time — a door with nothing behind it, which is the thing ADR 0057
                     * is about. `table.setCells` below is the one a turn can reach.
                     */
                    browserOnly: true
                },
                {
                    name: "table.setCells",
                    /**
                     * Writes this table's own document and reaches nothing outside it — the same class
                     * as `fromCells`, which is the same work with the container already made.
                     */
                    risk: "write",
                    description:
                        "Replaces this table's contents. Call it on the table itself with " +
                        "`cells`: an array of rows, each row an array of strings — the first row is " +
                        "the header unless `headerRow` is false. Everything in the table is replaced. " +
                        "A table is only *on* the page it belongs to once the page's markdown says " +
                        "!embed[<the table's id>]{mode=embed} on a line of its own; until then it is " +
                        "in the tree and invisible where it matters.",
                    argsSchema: {
                        type: "object",
                        required: ["cells"],
                        properties: {
                            cells: { type: "array", items: { type: "array", items: { type: "string" } } },
                            headerRow: { type: "boolean" }
                        }
                    }
                }
            ],
            crdt: { schema: "table@1" },
            agentSchema: {
                create: {
                    type: "object",
                    properties: {
                        title: { type: "string" },
                        rows: {
                            type: "integer",
                            minimum: 1,
                            description: "Rows to start with. Fill them with the table.setCells capability."
                        },
                        columns: { type: "integer", minimum: 1 }
                    }
                }
            }
        }
    ]
} satisfies PluginManifestInput;

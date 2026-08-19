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
            creatableIn: ["document", "mail-draft", "rocketchat-draft"],
            // Cells are content, not a place to hang containers.
            contains: [],
            referencable: false,
            copyable: true,
            requiresConfiguration: false,
            // A table is a thing, not a place. The containers it holds live in its cells,
            // not as a tree hanging off it.
            structural: false,
            capabilities: [
                {
                    name: "table.fromCells",
                    /** Creates a table from strings the caller already had. Reaches nothing outside. */
                    risk: "write",
                    description: "Creates a table container from a rectangle of plain strings."
                }
            ],
            crdt: { schema: "table@1" },
            agentSchema: {
                create: {
                    type: "object",
                    properties: {
                        title: { type: "string" },
                        rows: { type: "integer", minimum: 1 },
                        columns: { type: "integer", minimum: 1 }
                    }
                }
            }
        }
    ]
} satisfies PluginManifestInput;

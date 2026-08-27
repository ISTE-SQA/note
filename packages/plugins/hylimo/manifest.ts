import type { PluginManifestInput } from "@note/protocol";

/**
 * HyLiMo diagrams (`Note.md` §7, D14): a UML diagram that is a *program*.
 *
 * The type it adds is deliberately narrow. A HyLiMo diagram is one SyncScript source and the picture
 * that source makes — the two are the same object, edited from either end, which is the whole idea of
 * hybrid live modelling. Dragging a box in the picture rewrites the line of code that placed it, and
 * editing that line moves the box; there is no separate model file, no export step, and nothing that
 * can drift.
 *
 * `crdt.schema` names the layout in `src/lib/source.ts`: one Loro text container called `source`,
 * holding SyncScript. It is deliberately **not** `document@1`, even though it is also a single text
 * container with a single string in it. `document@1` means *markdown*, and the platform acts on that
 * meaning — it derives a title from the first heading, splits the text into `document.section`
 * containers, and reads embed syntax out of it (`packages/server/src/containers/projection.ts`). Run
 * over SyncScript, where `#` is an ordinary operator character and `//` starts a comment, that would
 * invent sections from punctuation. So the bytes get their own name, and the projection comes from
 * this plugin's service instead (ADR 0036).
 */
export const manifest = {
    id: "dev.note.hylimo",
    version: "0.1.0",
    name: "HyLiMo",
    description: "UML and other diagrams written as code, edited as pictures, rendered live.",
    icon: "shapes",
    backend: {
        // Overridden at build time by HYLIMO_SERVICE_URL; this is where `npm run dev` puts it.
        // Answers `container.toText` with the diagram's source — see `service/main.ts` for why the
        // source is the projection rather than the labels in the picture.
        baseUrl: process.env.HYLIMO_SERVICE_URL ?? "http://127.0.0.1:4318",
        events: []
    },
    triggers: [],
    settings: {
        /**
         * The graphical editor's own state, per person.
         *
         * These are not preferences anybody sets in a dialog — they are what the toolbox's own
         * buttons toggle, and they arrive back from the language server as an
         * `diagram/updateEditorConfig` notification. They are stored so that closing the toolbox
         * stays closed in the next diagram, which is the only behaviour anybody expects of a
         * toolbox. Per user rather than per installation because they are about one person's hands.
         */
        userSchema: {
            type: "object",
            properties: {
                toolboxEnabled: { type: "boolean", title: "Show the diagram toolbox", default: true },
                snappingEnabled: { type: "boolean", title: "Snap to other elements", default: true },
                gridEnabled: { type: "boolean", title: "Show the grid", default: true }
            }
        }
    },
    containerTypes: [
        {
            type: "hylimo",
            name: "Diagram",
            icon: "shapes",
            /**
             * HyLiMo's own mark, in one weight.
             *
             * Their logo is a hexagon with a hexagonal ring inside it and a gecko in the middle, and
             * the two hexagons are the part of it that survives being drawn in a single stroke at
             * sixteen pixels. The gecko does not: it was tried, and at the size a sidebar row draws
             * an icon it is a diagonal squiggle. Lucide's `hexagon` is the plain outline and reads as
             * a shape rather than as a mark; the ring is what makes this one theirs.
             *
             * Drawn on lucide's grid — 24×24, stroke 2, round joins — because it stands in a column
             * with lucide icons above and below it and a different weight would be visible before the
             * drawing was. `shapes` above stays as the name for anything that can only carry one.
             */
            iconPaths: ["M8.4 3.6h7.2l3.6 8.4-3.6 8.4H8.4L4.8 12z", "M10.3 8.1h3.4l1.7 3.9-1.7 3.9h-3.4L8.6 12z"],
            // A diagram is a thing you make, so it is placed by hand: loose in a directory, or on
            // the page it illustrates, the way a drawing or a table is.
            creatableIn: ["directory", "document"],
            // Nothing lives under a diagram. What is in it is its own source and nothing else — a
            // HyLiMo diagram cannot hold another container, only draw one's worth of picture.
            contains: [],
            referencable: true,
            copyable: true,
            requiresConfiguration: false,
            structural: false,
            crdt: { schema: "hylimo@1" },
            capabilities: [
                {
                    name: "hylimo.setSource",
                    /**
                     * Writes this diagram's own source and reaches nothing outside it — the same
                     * class as filling in a table, which is the same act on a different layout.
                     */
                    risk: "write",
                    description:
                        "Replaces this diagram's SyncScript source. Call it on the diagram itself " +
                        "with `source`: the whole program, not a patch. SyncScript is HyLiMo's " +
                        "language — a diagram usually begins `classDiagram {` or `sequenceDiagram {` " +
                        "and describes its elements inside. A diagram is only *on* the page it " +
                        "belongs to once the page's markdown says !embed[<the diagram's id>] on a " +
                        "line of its own; until then it is in the tree and invisible where it matters.",
                    argsSchema: {
                        type: "object",
                        required: ["source"],
                        properties: {
                            source: { type: "string" }
                        }
                    }
                }
            ],
            /**
             * Title only, and the omission is the point.
             *
             * The source is not here even though the assistant can write SyncScript, because a
             * property this schema declares goes into `container.config` — the platform's own
             * convention for anything that is not `title`, `content` or `append` (`fields.ts`) — and
             * a diagram's source is not configuration. It would sit there, read by nobody, while
             * the diagram rendered blank and the assistant reported success. `hylimo.setSource`
             * above is the same work through a door that reaches the bytes.
             */
            agentSchema: {
                create: {
                    type: "object",
                    properties: {
                        title: { type: "string" }
                    }
                }
            }
        }
    ]
} satisfies PluginManifestInput;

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
             * HyLiMo's own mark, traced.
             *
             * Their logo is a rounded hexagon with a cut lime in it — the fruit, not a decoration:
             * "hylimo" has the lime in the middle of it. The numbers below are not eyeballed. Every
             * path in their `hylimo.svg` was sampled with `getPointAtLength` and least-squares
             * circles were fitted to the lime's rind and pith, which in the logo's own 128px viewport
             * gives a hexagon of half-width 64 about (64, 64), a rind of radius 35.74 about
             * (63.32, 64.46), and a cut edge at 24° whose perpendicular distance from that centre is
             * 20.99 — a little more than a half, which is why the lime looks like it does. All of it
             * is here scaled by one factor, and that factor is the largest the grid allows.
             *
             * Lucide draws on a 24x24 canvas whose live area is the 20x20 square from 2 to 22. That
             * is measured rather than assumed: of the 1760 icons in the set, 833 stop at exactly
             * x = 2 and 849 at exactly x = 22, and the median icon is 19 units across. A two-unit
             * stroke then puts the ink at 1..23, which is the canvas's one unit of padding. So the
             * hexagon is scaled until its widest point lands on 2 and 22 — its widest point being
             * the middle of a rounded corner, at `a - corner / 4`, and not the vertex the corner
             * replaces. Width binds before height does, because a flat-topped hexagon is only
             * `cos 30` as tall as it is wide: the drawing is 20 x 18.7, and it cannot be bigger
             * without leaving the grid or bending the hexagon out of true.
             *
             * The one thing a traced outline must have done to it: every line in a logo is the edge
             * of a *filled* shape, and every line in a lucide icon is the centre of a stroke two
             * units wide. So each traced outline is **inset by one unit along its inward normal** —
             * the hexagon by `1 / cos 30°` on its circumradius, the lime's rind and its cut edge by
             * one each — and the drawn edge then lands where the logo's edge is instead of a unit
             * outside it.
             *
             * What is *not* traced is the pith line: it is 13% of the rind's radius in from it, which
             * at this size is half a stroke, and two strokes half a stroke apart are one thick line.
             * The three segment lines carry the same meaning and survive being drawn.
             */
            iconPaths: [
                // The hexagon, flat-topped and regular, with the logo's rounded corners.
                "M21.2 14.77 19 18.58Q17.4 21.35 14.2 21.35H9.8Q6.6 21.35 5 18.58L2.8 14.77Q1.2 12 2.8 9.23L5 5.42Q6.6 2.65 9.8 2.65H14.2Q17.4 2.65 19 5.42L21.2 9.23Q22.8 12 21.2 14.77Z",
                // The lime: its rind, closed by the cut edge.
                "M8.61 7.44A5.68 5.68 0 1 0 17.51 11.4Z",
                // Three segment lines, fanning from the middle of the cut edge as they do in the logo.
                "M11.85 9.88 8.52 11.16",
                "M12.53 10.61 10.46 15.26",
                "M13.53 10.63 14.8 13.96"
            ],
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
            // A diagram saved from HyLiMo's own editor is its SyncScript, which is this type's whole
            // document: dropped on the sidebar, it is a diagram and not a file to download.
            imports: { extensions: [".hyl", ".hylimo"] },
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

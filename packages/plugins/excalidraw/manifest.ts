import type { PluginManifestInput } from "@note/protocol";

/**
 * The drawing container type (`Note.md` §7.4, D14).
 *
 * `crdt.schema` names the layout in `src/scene.ts`: a map of Excalidraw elements keyed by element id,
 * each holding the serialised element with its `version`/`versionNonce`, plus the handful of scene
 * settings that are shared rather than personal. The platform never reads it — a drawing has no
 * server-side projection — but the schema is still declared, because it is what tells the platform
 * that this container *has* content and what refuses a write from anything that means something else
 * by those bytes (ADR 0010).
 */
export const manifest = {
    id: "dev.note.excalidraw",
    name: "Excalidraw",
    description: "Hand-drawn diagrams, edited together, with containers embedded on the canvas.",
    icon: "pencil-ruler",
    backend: {
        // Overridden at build time by DRAWING_SERVICE_URL; this is where `npm run dev` puts it.
        // Answers `container.toText` with the words written on the canvas and nothing else — see
        // `service/main.ts` for why a drawing's projection is deliberately only its labels.
        baseUrl: process.env.DRAWING_SERVICE_URL ?? "http://127.0.0.1:4316",
        events: []
    },
    triggers: [],
    containerTypes: [
        {
            type: "excalidraw",
            name: "Drawing",
            icon: "pencil-ruler",
            // A drawing is a thing you make, so it is placed by hand: loose in a directory, or on the
            // page it illustrates the way a table is.
            creatableIn: ["directory", "document"],
            // Nothing lives *under* a drawing. What is on the canvas is either its own strokes or an
            // embed of a container that lives somewhere else — an embed is a pointer, not a place.
            contains: [],
            referencable: true,
            copyable: true,
            requiresConfiguration: false,
            structural: false,
            crdt: { schema: "excalidraw@1" },
            // A scene saved from excalidraw.com, dropped on the sidebar: a drawing to go on with, not a
            // JSON file to download. `src/lib/import.ts` reads it with Excalidraw's own loader.
            imports: { extensions: [".excalidraw"] },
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

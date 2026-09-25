import type { PluginManifestInput } from "@note/protocol";

/**
 * The manifest as the author writes it: everything except `frontend`, whose entry and CSS names are
 * content-hashed and therefore only known once the bundle exists. `scripts/vite-note-plugin.mjs`
 * fills that section in and emits the result as `dist/plugin.json`.
 *
 * It is typed against the protocol's own manifest type rather than validated at build time, so a
 * field the registry would reject is a compile error here instead of a failed install.
 */
export const manifest = {
    id: "dev.note.directory",
    name: "Directory",
    description: "The tree's structural container type: a plain container of containers.",
    icon: "folder",
    triggers: [],
    containerTypes: [
        {
            type: "directory",
            name: "Directory",
            icon: "folder",
            // Directories nest inside directories and nothing else; the root of a user's tree is one
            // and is created by the platform, not from this list.
            creatableIn: ["directory"],
            // The tree's one type that holds anything.
            contains: ["*"],
            referencable: true,
            // Copying a place means copying everything in it, and copy is shallow (see
            // `ContainerService.copy`). An empty directory named "Notes (copy)" is not what anyone asked for.
            copyable: false,
            requiresConfiguration: false,
            // The tree's structural type, and the reason the flag exists: a directory *is* its
            // contents, so a single click on the row expands it rather than opening a tab nobody
            // asked for. It is a claim about the gesture, not about whether there is anything to
            // see — double-clicking one opens the listing, which is what `render` draws.
            structural: true,
            // Shared from another app: each file as a file here, and text as a new page.
            share: { accepts: ["text", "files"], label: "Save here" },
            capabilities: [],
            // A directory has no state beyond its row, so there is no `crdt` section: the children
            // are real containers and the tree is the platform's, not this plugin's.
            agentSchema: {
                create: {
                    type: "object",
                    properties: {
                        title: { type: "string", description: "Name of the directory" }
                    },
                    required: ["title"],
                    additionalProperties: false
                },
                edit: {
                    type: "object",
                    properties: {
                        title: { type: "string", description: "New name of the directory" }
                    },
                    additionalProperties: false
                }
            }
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;

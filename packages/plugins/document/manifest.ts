import type { PluginManifestInput } from "@note/protocol";

/**
 * The document container type (`Note.md` §7.1) — the platform's keystone type, and the first one
 * whose state lives in a CRDT document rather than in its row.
 *
 * The `crdt` section tells the platform what the document's bytes mean: one `text` container named
 * `content`, holding markdown source (ADR 0001). That is what lets the server derive a title and a
 * search projection without loading this bundle.
 */
export const manifest = {
    id: "dev.note.document",
    version: "0.1.0",
    name: "Document",
    description: "Markdown documents with live preview, embeds and collaborative editing.",
    icon: "file-text",
    triggers: [],
    containerTypes: [
        {
            type: "document",
            name: "Document",
            icon: "file-text",
            /**
             * Anywhere the parent will take one — the same answer the `file` type gives, and for the
             * same reason: a page written *about* something belongs under that something, and the
             * list of things that turns out to be true of is not the document plugin's to keep.
             *
             * The gate is the other half of the rule (`registry.ts`): a parent's `contains` still has
             * to name `document`, so this widens nothing on its own. It is what lets a calendar event
             * hold its notes and a literature source hold its comment (ADR 0024) without either type
             * being named here.
             */
            creatableIn: ["*"],
            // What a document holds is what is embedded in it, and that is anything.
            contains: ["*"],
            referencable: true,
            copyable: true,
            requiresConfiguration: false,
            // A document is a thing, not a place: it holds text of its own and renders it.
            structural: false,
            capabilities: [],
            crdt: { schema: "document@1" },
            agentSchema: {
                create: {
                    type: "object",
                    properties: {
                        title: { type: "string", description: "Title of the document" },
                        content: {
                            type: "string",
                            description:
                                "Body of the document as GitHub-flavoured markdown. Reference another " +
                                "container with !embed[<containerId>] on a line of its own."
                        }
                    },
                    required: ["title"],
                    additionalProperties: false
                },
                edit: {
                    type: "object",
                    properties: {
                        title: { type: "string", description: "New title of the document" },
                        content: {
                            type: "string",
                            description: "Replacement markdown body. Omit to leave the body untouched."
                        },
                        append: {
                            type: "string",
                            description: "Markdown appended to the end of the document, after a blank line."
                        }
                    },
                    additionalProperties: false
                }
            }
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;

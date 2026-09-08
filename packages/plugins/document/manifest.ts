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
    version: "1.0.0",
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
            /**
             * A document draws its embeds inline, in the text, as soon as it is drawn — so the
             * documents behind them are wanted at the same moment the document itself is, not one
             * round trip later once the markdown has been parsed and the embed nodes found (ADR 0142).
             *
             * This is the type the policy was written for. A type whose embeds sit below the fold
             * should leave it at `none` and let them be fetched when they are reached.
             */
            prefetchEmbeds: "all",
            referencable: true,
            copyable: true,
            requiresConfiguration: false,
            // A document is a thing, not a place: it holds text of its own and renders it.
            structural: false,
            /**
             * **A document is the application over its own blocks** (ADR 0087, ADR 0084).
             *
             * A section, a code fence, a table and an embedded page are containers in their own right
             * — they have ids, ACLs and backlinks, and that is what lets a heading be pointed at —
             * but every one of them *is a range of this document's markdown*. Opening one gave a
             * read-only slice with "Open the whole document" underneath it: a paragraph with no page
             * around it, which is the same failure a chat message with no room around it was.
             *
             * So opening a block opens the page and scrolls to it (`reveal` in `src/index.ts`). The
             * two gestures where somebody pointed at the block itself are unaffected and keep the
             * standalone view: a sidebar row, and a container dragged into a pane.
             *
             * Declared here and not on `document.section` or `document.code`, which the platform
             * owns: the outermost capturing ancestor wins, so a section would change nothing — and
             * that it would change nothing is the reason it is right. A section is not a smaller
             * document, it is a part of this one.
             */
            openCapture: true,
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

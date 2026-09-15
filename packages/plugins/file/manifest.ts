import type { PluginManifestInput } from "@note/protocol";

/**
 * The file container type (`Note.md` §7.2) — one uploaded file per container, viewed in the browser.
 *
 * There is no `crdt` section: a file's state is its blob, which lives in object storage and is
 * referenced from the container's `config`. Nothing about it is collaboratively edited, so giving it a
 * Loro document would be a synchronisation channel with nothing to synchronise.
 */
export const manifest = {
    id: "dev.note.file",
    name: "File",
    description: "Uploaded files with PDF and image viewers, served through presigned URLs.",
    icon: "paperclip",
    triggers: [],
    containerTypes: [
        {
            type: "file",
            name: "File",
            icon: "paperclip",
            // A directory is the obvious home for a file; a document is the second one, because
            // dropping a PDF into a page and getting an embed of it is the gesture §6.2 asks for, and
            // an embed needs a container to point at. Nothing is gained by allowing `file` inside
            // `file` — a file has no children.
            //
            // A mail message and a chat message are the third and fourth: an attachment is a file,
            // stored locally and flagged `unsafe` (§7.6, §7.7), and it belongs inside the message it
            // arrived with. Those plugins declare the other half of the rule and **both halves have
            // to be here** — a service may only create a child where two manifests name each other
            // (ADR 0010), so a message type listing `file` on its own gets a refusal at mirror time
            // and nothing but a log line to say why.
            //
            // A wiki's `Media` is the fifth, and it is a *directory* of files rather than a message
            // with attachments: a file on a wiki belongs to the wiki, not to whichever page embeds it
            // (§7.8).
            //
            // A literature source is the sixth: the PDF of a paper belongs to the paper (§7.10), and
            // uploading it is the whole point of the drop zone that view draws. This is the half that
            // is easy to forget — `literature` listing `file` in its `contains` is not enough, and
            // the refusal it produces ("A File cannot be put inside a Literature source") names the
            // *other* end of the rule.
            // The two draft types are the seventh and eighth: an embedded container is rendered to a
            // picture when the message is sent (ADR 0025), and the picture is a file under the draft.
            creatableIn: [
                "directory",
                "document",
                "literature",
                "mail-message",
                "mail-draft",
                "rocketchat-message",
                "rocketchat-draft",
                "mediawiki-media"
            ],
            contains: [],
            referencable: true,
            // A copy of a file would be a second row pointing at the same bytes in object storage,
            // and whichever of the two was deleted first would take them. Upload it again.
            copyable: false,
            requiresConfiguration: false,
            // A file is a thing: bytes with a preview, not somewhere to put containers.
            structural: false,
            // Exported as itself, a file *is* its upload (ADR 0171): the platform answers with the blob
            // `config.blobId` names — no browser, no copy. Any other format is a render, as before.
            exports: [{ from: "blob", configKey: "blobId" }],
            capabilities: [
                {
                    name: "file.create",
                    /** Creates a file container from bytes the caller already had. */
                    risk: "write",
                    description:
                        "Creates a file container from raw bytes and uploads them. Used by the shell " +
                        "when external files are dropped onto the tree, so that nothing outside this " +
                        "plugin needs to know how a file container is put together.",
                    argsSchema: {
                        type: "object",
                        properties: {
                            // Named `containerId` and not `parentId` because the platform routes a
                            // capability call by `args.containerId` (see `lib/capabilities.ts`); for
                            // this capability the container the call is *about* is the new file's
                            // parent. `parentId` is accepted as an alias for callers that read better
                            // that way.
                            containerId: {
                                type: "string",
                                description: "The container the file is created in."
                            },
                            parentId: {
                                type: "string",
                                description: "Alias for containerId."
                            },
                            name: { type: "string", description: "File name, used as the container's title." },
                            type: { type: "string", description: "MIME type of the bytes." },
                            bytes: {
                                description: "The file's bytes: a File, a Blob, an ArrayBuffer or a Uint8Array."
                            }
                        },
                        required: ["bytes"],
                        additionalProperties: false
                    }
                }
            ],
            agentSchema: {
                // The agent can make a file container and name it, but it cannot fill one: tool
                // arguments are JSON and there is deliberately no base64 ingest path — bytes reach the
                // platform through the presigned upload of ADR 0005 or not at all. An empty file
                // container renders as a drop zone, which is a useful thing for the agent to leave
                // behind ("put the signed contract here").
                create: {
                    type: "object",
                    properties: {
                        // `title`, not `name`: the platform claims exactly three property names in
                        // every type's schema — `title`, `content` and `append` — and anything else
                        // is that type's own configuration (`operations/fields.ts`). Called `name`,
                        // this would have been written into `container.config` where nothing reads it.
                        title: {
                            type: "string",
                            description: "File name. Becomes the container's title; the extension is kept."
                        }
                    },
                    required: ["title"],
                    additionalProperties: false
                },
                edit: {
                    type: "object",
                    properties: {
                        title: { type: "string", description: "New file name." },
                        safety: {
                            type: "string",
                            enum: ["safe", "unsafe"],
                            description:
                                "Whether the file may be previewed without asking. Ingested content is " +
                                "unsafe until a human says otherwise (§3.4)."
                        }
                    },
                    additionalProperties: false
                }
            }
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;

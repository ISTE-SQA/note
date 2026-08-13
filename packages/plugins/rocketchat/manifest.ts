import type { PluginManifestInput } from "@note/protocol";

/**
 * RocketChat (`Note.md` §7.7): a server the user adds, its channels, and the messages in them.
 *
 * The same three shapes as mail, for the same reasons (ADR 0010) — a server is an account container
 * with a `configSchema` and a secret; a channel and a message are mirrored containers nobody creates
 * by hand; a message's body is markdown declared `document@1`, so the platform can search it, the
 * agent can read it and a document can embed it without this plugin running.
 *
 * **Nothing bulk-loads.** `recent` bounds what a channel mirrors, and the service only asks for what
 * has arrived since it last looked. §7.7's "never a sync-all path" is not a preference: a company's
 * RocketChat has years of messages in it and this is a mirror, not an archive migration.
 *
 * **Files are kept.** RocketChat's retention deletes attachments; a copy that lives here outlives it,
 * which §7.7 calls out as the *especially* important half.
 */
export const manifest = {
    id: "dev.note.rocketchat",
    version: "0.1.0",
    name: "RocketChat",
    description: "RocketChat servers, mirrored into the tree as channels and messages.",
    icon: "message-circle",
    backend: {
        baseUrl: process.env.ROCKETCHAT_SERVICE_URL ?? "http://127.0.0.1:4312",
        events: ["container.changed"]
    },
    triggers: [
        {
            id: "rocketchat.message",
            name: "Chat message received",
            configSchema: {
                type: "object",
                properties: {
                    channel: { type: "string", title: "Channel name" },
                    contains: { type: "string", title: "Message contains" }
                }
            }
        }
    ],
    containerTypes: [
        {
            type: "rocketchat-server",
            name: "RocketChat server",
            icon: "message-circle",
            creatableIn: ["directory"],
            contains: ["rocketchat-channel"],
            structural: true,
            referencable: true,
            copyable: false,
            requiresConfiguration: true,
            configSchema: {
                type: "object",
                required: ["url", "username", "password"],
                properties: {
                    url: {
                        type: "string",
                        title: "Server URL",
                        description: "For example https://chat.example.com — no trailing path."
                    },
                    username: { type: "string", title: "Username" },
                    password: { type: "string", title: "Password or personal access token" },
                    recent: {
                        type: "integer",
                        title: "Messages to mirror per channel",
                        description: "The most recent this many. Older messages stay on the server.",
                        default: 100
                    }
                }
            },
            secrets: ["password"]
        },
        {
            type: "rocketchat-channel",
            name: "Channel",
            icon: "hash",
            creatableIn: ["rocketchat-server"],
            contains: ["rocketchat-message"],
            offered: false,
            // A channel has children *and* a view: the conversation is the view, and the tree lists it.
            structural: false,
            referencable: true,
            copyable: false
        },
        {
            type: "rocketchat-message",
            name: "Message",
            icon: "message-square",
            creatableIn: ["rocketchat-channel"],
            // An uploaded file, kept locally because RocketChat's retention will not keep it (§7.7).
            contains: ["file"],
            offered: false,
            referencable: true,
            copyable: false,
            crdt: { schema: "document@1" }
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;

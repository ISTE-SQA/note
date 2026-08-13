import type { PluginManifestInput } from "@note/protocol";

/**
 * RocketChat (`Note.md` §7.7): a server the user adds, its channels, and the messages in them.
 *
 * The same three shapes as mail, for the same reasons (ADR 0010) — a server is an account container
 * with a `configSchema` and a secret; a channel and a message are mirrored containers nobody creates
 * by hand; a message's body is markdown declared `document@1`, so the platform can search it, the
 * agent can read it and a document can embed it without this plugin running.
 *
 * **Nothing bulk-loads.** Adding the account mirrors the *rooms* and none of their messages: a room
 * is read when somebody opens it, one page at a time, and kept up to date only from then on. §7.7's
 * "never a sync-all path" is not a preference — a company's RocketChat has years of messages in a
 * hundred rooms, and this is a mirror, not an archive migration.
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
            contains: ["rocketchat-group"],
            // Not structural any more: a server *is* the client — the rail of rooms and the
            // conversation beside it — and a place the shell refuses to open is a place nobody can
            // use as one. Its sections are still in the tree, and still expand there.
            structural: false,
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
                        title: "Messages per page of history",
                        description:
                            "How much is fetched when a room is opened, and each time you scroll " +
                            "further back into it.",
                        default: 50
                    }
                }
            },
            secrets: ["password"]
        },
        {
            /**
             * One of RocketChat's three sidebar sections — discussions, channels, direct messages —
             * as a folder in the tree.
             *
             * It has a view as well as children, and the view is the *same* room list the server has,
             * showing this section alone. That is the shape RocketChat's own client has: the sidebar
             * is grouped, and a group is a thing you can collapse and look at on its own.
             */
            type: "rocketchat-group",
            name: "Room group",
            icon: "messages-square",
            creatableIn: ["rocketchat-server"],
            contains: ["rocketchat-channel"],
            offered: false,
            structural: false,
            referencable: true,
            copyable: false
        },
        {
            type: "rocketchat-channel",
            name: "Channel",
            icon: "hash",
            creatableIn: ["rocketchat-group"],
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

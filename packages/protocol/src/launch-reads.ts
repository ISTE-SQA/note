import { z } from "zod";

/**
 * The launch reads (ADR 0174, ADR 0220): what a window asks for once before it can draw anything but
 * the tree — the plugin registry, the container types, the saved workspaces and the shares.
 *
 * Each is one URL with no query, and the URL *is* the question, so a copy holding the last answer to
 * it holds the answer. They are listed here because three places must agree on them to the byte: the
 * shell asks with these paths, the desktop copy stores its answers under them, and the gateway
 * refreshes them when the server says one moved.
 */
export const launchReads = {
    plugins: "/api/plugins/runtime",
    containerTypes: "/api/container-types",
    viewGroups: "/api/view-groups",
    shares: "/api/containers/shares"
} as const;

export type LaunchRead = keyof typeof launchReads;

export const launchReadSchema = z.enum(["plugins", "containerTypes", "viewGroups", "shares"]);

/**
 * One launch read has a new answer: ask it again (ADR 0220).
 *
 * Addressed to one person, so it travels on `notify`. The server sends it when a write moves an
 * answer that no other frame speaks for — a saved workspace, or this person's own settings for a
 * plugin. The desktop app's gateway also sends it, to its own windows, when the check it makes on
 * every connection finds that an answer it holds has moved while it was away.
 *
 * `pluginChanged` (the registry, for everybody) and `containerChanged` with `aclChanged` (a share)
 * already speak for the other two and are not repeated as this.
 */
export const readChangedSchema = z.object({
    channel: z.literal("notify"),
    type: z.literal("readChanged"),
    read: launchReadSchema
});

export type ReadChanged = z.infer<typeof readChangedSchema>;

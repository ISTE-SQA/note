/**
 * What the rest of the RocketChat plugin knows about a chat server.
 *
 * The same shape as mail's `MailProvider`, and for the same reason: everything above this is about
 * containers, and everything below it is about somebody else's API. A fake implementation of this
 * interface is what the mirror is tested against, with no server anywhere.
 */

export interface ChatChannel {
    /** RocketChat's room id. Stable, and what the mirror keys on. */
    id: string;
    /** `#general`, without the hash. */
    name: string;
    /** `c` public, `p` private, `d` direct. Kept so a listing can say what kind of room this is. */
    kind: string;
}

export interface ChatAttachment {
    filename: string;
    contentType: string;
    content: Uint8Array;
}

export interface ChatMessage {
    id: string;
    /** ISO 8601, and the mirror's high-water mark: RocketChat pages by timestamp, not by sequence. */
    at: string;
    authorId: string;
    authorName: string;
    /** The message text. RocketChat's own format is close enough to markdown to be treated as it. */
    markdown: string;
    /**
     * The file this message uploaded, if it did — its identity, not its bytes.
     *
     * Separated on purpose: a channel's history is cheap and its attachments are not, so the mirror
     * reads the history, decides which files it does not already have, and asks for only those
     * through {@link ChatSource.fetchFile}.
     */
    file: { id: string; name: string; contentType: string } | undefined;
    /** A join/leave/topic-change notice rather than something somebody said. */
    system: boolean;
}

export interface ChatSource {
    /** The rooms this account is in. Never every room on the server. */
    listChannels(): Promise<ChatChannel[]>;
    /**
     * The most recent messages in a channel, oldest first.
     *
     * `since` is the mirror's mark: with one, only what arrived after it; without one, the newest
     * `limit` and no more. There is deliberately no way to ask for everything.
     */
    fetchRecent(channelId: string, limit: number, since?: string): Promise<ChatMessage[]>;
    /** The bytes of one uploaded file. Undefined when the server no longer has it — retention (§7.7). */
    fetchFile(file: { id: string; name: string; contentType: string }): Promise<ChatAttachment | undefined>;
    send(channelId: string, markdown: string): Promise<void>;
    close(): Promise<void>;
}

export interface ChatAccountSettings {
    url: string;
    username: string;
    password: string;
    recent: number;
}

/** Reads a server container's `config` plus its secrets into settings, applying the defaults. */
export function readSettings(config: Record<string, unknown>, secrets: Record<string, string>): ChatAccountSettings {
    const text = (key: string): string => (typeof config[key] === "string" ? config[key] : "");
    const recent = typeof config.recent === "number" ? config.recent : 100;
    return {
        // A trailing slash turns every request path into a double slash, which RocketChat answers
        // with a redirect the fetch refuses to follow.
        url: text("url").replace(/\/+$/, ""),
        username: text("username"),
        password: secrets.password ?? "",
        recent: Math.min(Math.max(recent, 1), 1000)
    };
}

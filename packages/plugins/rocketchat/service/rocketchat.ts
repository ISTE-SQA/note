import type { ChatAttachment, ChatChannel, ChatMessage, ChatSource, ChatAccountSettings } from "./source.js";

/**
 * RocketChat's REST API, as much of it as a mirror needs (§7.7).
 *
 * The endpoints are the ones the official clients use — `login`, `channels.list.joined`,
 * `channels.history`, `chat.postMessage` — with the same auth headers, because a server administrator
 * who sees this traffic should recognise it as a client rather than as something scraping them.
 *
 * **Not implemented here: realtime DDP.** §7.7 asks for it and this polls instead. The difference a
 * user sees is latency, and the difference the *server* sees is a request per channel per interval
 * rather than an idle socket — which is the wrong side of the trade for a busy instance and is
 * recorded as owed work rather than pretended away.
 */

interface LoginResult {
    data?: { userId?: string; authToken?: string };
}

interface RoomsResponse {
    channels?: RawRoom[];
    groups?: RawRoom[];
    ims?: RawRoom[];
}

interface RawRoom {
    _id: string;
    name?: string;
    fname?: string;
    t?: string;
    usernames?: string[];
}

interface RawMessage {
    _id: string;
    ts: string;
    msg?: string;
    /** Present on join/leave/topic messages: `uj`, `ul`, `room_changed_topic`, and friends. */
    t?: string;
    u?: { _id?: string; username?: string; name?: string };
    file?: { _id: string; name?: string; type?: string };
    attachments?: { title?: string; title_link?: string; image_type?: string }[];
}

export class RocketChatSource implements ChatSource {
    private auth: { userId: string; token: string } | undefined;

    constructor(private readonly settings: ChatAccountSettings) {}

    private async login(): Promise<{ userId: string; token: string }> {
        if (this.auth) {
            return this.auth;
        }
        const response = await fetch(`${this.settings.url}/api/v1/login`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ user: this.settings.username, password: this.settings.password }),
            signal: AbortSignal.timeout(15_000)
        });
        if (!response.ok) {
            throw new Error(`RocketChat refused the login (${response.status})`);
        }
        const result = (await response.json()) as LoginResult;
        if (!result.data?.authToken || !result.data.userId) {
            throw new Error("RocketChat accepted the login and returned no token");
        }
        this.auth = { userId: result.data.userId, token: result.data.authToken };
        return this.auth;
    }

    private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
        const auth = await this.login();
        const response = await fetch(`${this.settings.url}/api/v1/${path}`, {
            ...init,
            headers: {
                "X-Auth-Token": auth.token,
                "X-User-Id": auth.userId,
                ...(init.body ? { "content-type": "application/json" } : {}),
                ...init.headers
            },
            signal: AbortSignal.timeout(30_000)
        });
        if (response.status === 401) {
            // The token expired or was revoked on the server. Forgetting it means the next call logs
            // in again rather than failing forever with a credential that is no longer one.
            this.auth = undefined;
        }
        if (!response.ok) {
            throw new Error(`RocketChat answered ${response.status} for ${path.split("?")[0]}`);
        }
        return (await response.json()) as T;
    }

    /**
     * The rooms this account is in: public channels, private groups and direct messages alike.
     *
     * Three calls rather than one because RocketChat keeps them in three collections with three
     * endpoints — and a direct message has no name, so it is titled after whoever is in it, which is
     * what every client does and what makes the sidebar readable.
     */
    async listChannels(): Promise<ChatChannel[]> {
        const [channels, groups, ims] = await Promise.all([
            this.call<RoomsResponse>("channels.list.joined?count=200"),
            this.call<RoomsResponse>("groups.list?count=200").catch(() => ({}) as RoomsResponse),
            this.call<RoomsResponse>("im.list?count=200").catch(() => ({}) as RoomsResponse)
        ]);

        const rooms: ChatChannel[] = [];
        for (const room of channels.channels ?? []) {
            rooms.push({ id: room._id, name: room.name ?? room.fname ?? room._id, kind: "c" });
        }
        for (const room of groups.groups ?? []) {
            rooms.push({ id: room._id, name: room.name ?? room.fname ?? room._id, kind: "p" });
        }
        for (const room of ims.ims ?? []) {
            const others = (room.usernames ?? []).filter((name) => name !== this.settings.username);
            rooms.push({ id: room._id, name: others.join(", ") || (room.fname ?? room._id), kind: "d" });
        }
        return rooms;
    }

    async fetchRecent(channelId: string, limit: number, since?: string): Promise<ChatMessage[]> {
        const query = new URLSearchParams({ roomId: channelId, count: String(limit) });
        if (since) {
            // `oldest` is exclusive on the server's side of the comparison in practice; the mirror
            // re-checks by id anyway, because "in practice" is not a guarantee.
            query.set("oldest", since);
        }
        const result = await this.call<{ messages?: RawMessage[] }>(`channels.history?${query.toString()}`);
        const messages = (result.messages ?? []).map((raw) => this.toMessage(raw));
        // RocketChat answers newest first; a conversation reads the other way.
        return messages.sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
    }

    private toMessage(raw: RawMessage): ChatMessage {
        return {
            id: raw._id,
            at: raw.ts,
            authorId: raw.u?._id ?? "",
            authorName: raw.u?.name || raw.u?.username || "",
            markdown: raw.msg ?? "",
            file: raw.file?._id
                ? {
                      id: raw.file._id,
                      name: raw.file.name ?? "attachment",
                      contentType: raw.file.type ?? "application/octet-stream"
                  }
                : undefined,
            system: typeof raw.t === "string" && raw.t.length > 0
        };
    }

    /**
     * An uploaded file's bytes, from the same authenticated route the web client uses.
     *
     * Undefined rather than an error when the server will not give it: RocketChat's retention deletes
     * files, which is the reason §7.7 wants them kept here — a file that has already gone is expected,
     * not exceptional, and a mirror that threw on one would stop mirroring the messages after it.
     */
    async fetchFile(file: { id: string; name: string; contentType: string }): Promise<ChatAttachment | undefined> {
        const auth = await this.login();
        const response = await fetch(
            `${this.settings.url}/file-upload/${encodeURIComponent(file.id)}/${encodeURIComponent(file.name)}`,
            {
                headers: { "X-Auth-Token": auth.token, "X-User-Id": auth.userId },
                signal: AbortSignal.timeout(60_000)
            }
        );
        if (!response.ok) {
            return undefined;
        }
        return {
            filename: file.name,
            contentType: response.headers.get("content-type") ?? file.contentType,
            content: new Uint8Array(await response.arrayBuffer())
        };
    }

    async send(channelId: string, markdown: string): Promise<void> {
        await this.call("chat.postMessage", {
            method: "POST",
            body: JSON.stringify({ roomId: channelId, text: markdown })
        });
    }

    async close(): Promise<void> {
        // Nothing to close: every call is an HTTP request. The token is dropped so a restarted mirror
        // does not reuse one that may have been revoked while it was idle.
        this.auth = undefined;
    }
}

import type { JobControl, PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { ChatMirror } from "../service/mirror.js";
import type { ChatHistory, ChatMessage, ChatRoom, ChatSource } from "../service/source.js";

/**
 * The chat mirror against a fake server, testing the same properties as mail's — what the *second*
 * pass does, that nothing bulk-loads, and that three passes at once behave as one — plus the four
 * things this mirror has and that one does not: sections, threads, reactions and faces.
 */

let nextId = 0;

function fakePlatform() {
    const containers = new Map<string, Container>();
    /** Every container this platform was asked to write, in order — see the "leaves a person alone" test. */
    const written: string[] = [];
    const content = new Map<string, string>();

    const make = (input: Record<string, unknown>): Container => {
        const id = `c${++nextId}`;
        const container: Container = {
            id,
            type: String(input.type),
            pluginId: "dev.note.rocketchat",
            parentId: (input.parentId as string | null) ?? null,
            sortKey: id,
            title: String(input.title ?? ""),
            icon: (input.icon as string | null) ?? null,
            ownerId: "owner",
            config: (input.config as Record<string, unknown> | null) ?? null,
            linkTo: null,
            hasChildren: false,
            permission: "edit",
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            deletedAt: null
        };
        containers.set(id, container);
        return container;
    };

    const client = {
        async *iterateByType(type: string) {
            for (const container of containers.values()) {
                if (container.type === type) {
                    yield container;
                }
            }
        },
        async *iterateChildren(parentId: string) {
            for (const container of containers.values()) {
                if (container.parentId === parentId) {
                    yield container;
                }
            }
        },
        async getContainer(id: string) {
            return containers.get(id)!;
        },
        async getSecrets() {
            // Both, because which one is used is the account's `auth` setting and not the platform's
            // business — a server holds whatever it was configured with (ADR 0033).
            return { password: "secret", token: "pat-123" };
        },
        async createContainer(input: Record<string, unknown>) {
            return make(input);
        },
        async updateContainer(id: string, patch: { title?: string; config?: Record<string, unknown> }) {
            written.push(id);
            const existing = containers.get(id)!;
            const updated = {
                ...existing,
                title: patch.title ?? existing.title,
                config: patch.config ?? existing.config
            };
            containers.set(id, updated);
            return updated;
        },
        async moveContainer(id: string, request: { parentId: string | null }) {
            const existing = containers.get(id)!;
            const moved = { ...existing, parentId: request.parentId };
            containers.set(id, moved);
            return moved;
        },
        async deleteContainer(id: string) {
            containers.delete(id);
        },
        async writeContent(id: string, text: string) {
            content.set(id, text);
            return text.length;
        },
        async uploadBlob() {
            return { id: `b${++nextId}` } as never;
        }
    } as unknown as PluginServiceClient;

    return { client, containers, content, make, written };
}

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function message(id: string, at: string, markdown: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return {
        id,
        at,
        updatedAt: at,
        authorId: "u1",
        authorName: "Anna Meier",
        username: "anna",
        markdown,
        file: undefined,
        system: false,
        threadId: undefined,
        replyCount: 0,
        reactions: [],
        editedAt: undefined,
        ...extra
    };
}

const GENERAL: ChatRoom = {
    id: "GENERAL",
    name: "general",
    kind: "c",
    parentRoomId: undefined,
    topic: "",
    unread: 0
};

/**
 * A server that answers with the given rooms and messages. `asked` records the mark each pass came
 * in with, which is how "never asks for everything twice" is checked; `before` records where each
 * page of history started, which is how scrolling upwards is checked.
 */
function fakeSource(messages: ChatMessage[], rooms: ChatRoom[] = [GENERAL]) {
    const asked: (string | undefined)[] = [];
    const before: string[] = [];
    const avatars: string[] = [];
    /** Which rooms were marked read upstream, so a test can check that opening one says so. */
    const read: string[] = [];
    let deleted: string[] = [];

    const source: ChatSource = {
        listRooms: async () => rooms,
        fetchSince: async (_room, limit, since): Promise<ChatHistory> => {
            asked.push(since);
            const selected = (since ? messages.filter((entry) => entry.updatedAt > since) : messages).slice(-limit);
            const mark = messages
                .map((entry) => entry.updatedAt)
                .reduce((newest, entry) => (entry > newest ? entry : newest), since ?? "");
            const history = { messages: selected, deletedIds: deleted, mark };
            deleted = [];
            return history;
        },
        fetchBefore: async (_room, limit, at): Promise<ChatHistory> => {
            before.push(at);
            const older = messages.filter((entry) => entry.at < at).slice(-limit);
            const mark = older.map((entry) => entry.updatedAt).reduce((newest, e) => (e > newest ? e : newest), "");
            return { messages: older, deletedIds: [], mark };
        },
        fetchFile: async (file) => ({
            filename: file.name,
            contentType: file.contentType,
            content: new Uint8Array([1, 2, 3])
        }),
        fetchAvatar: async (username) => {
            avatars.push(username);
            return { filename: `${username}.png`, contentType: "image/png", content: new Uint8Array([9]) };
        },
        fetchUsers: async (usernames) =>
            usernames.map((username) => ({
                id: `id-${username}`,
                username,
                name: username === "anna" ? "Anna Meier" : "",
                status: username === "anna" ? ("online" as const) : ("offline" as const),
                statusText: username === "anna" ? "writing" : "",
                email: `${username}@chat.test`,
                roles: ["user"]
            })),
        openDirect: async (username) => `direct-${username}`,
        send: async () => undefined,
        upload: async () => undefined,
        react: async () => undefined,
        edit: async () => undefined,
        serverSettings: async () => ({ editing: { allowed: true, minutes: 5 }, siteUrl: "http://chat.example" }),
        whoami: async () => "anna",
        markRead: async (roomId) => {
            read.push(roomId);
            for (const room of rooms) {
                if (room.id === roomId) {
                    room.unread = 0;
                }
            }
        },
        close: async () => undefined
    };
    return { source, asked, before, avatars, read, remove: (ids: string[]) => (deleted = ids) };
}

function serverIn(platform: ReturnType<typeof fakePlatform>): Container {
    return platform.make({
        type: "rocketchat-server",
        parentId: null,
        title: "Chat",
        config: { url: "http://chat.test", username: "anna", recent: 50 }
    });
}

function mirrorFor(platform: ReturnType<typeof fakePlatform>, source: ChatSource): ChatMirror {
    return new ChatMirror({ client: platform.client, logger: silent, connect: () => source });
}

function ofType(platform: ReturnType<typeof fakePlatform>, type: string): Container[] {
    return [...platform.containers.values()].filter((container) => container.type === type);
}

/**
 * Opening a room — what the browser does the first time somebody looks at one, and what makes the
 * mirror read any messages at all. A pass over the account by itself mirrors rooms and nothing in
 * them, so nearly every test here has to open one before there is anything to assert about.
 */
async function open(
    platform: ReturnType<typeof fakePlatform>,
    mirror: ChatMirror,
    server: Container,
    title = "general"
): Promise<{ added: number; reachedStart: boolean }> {
    const room = ofType(platform, "rocketchat-channel").find((container) => container.title === title)!;
    return mirror.loadHistory(server.id, room.id);
}

describe("mirroring a chat server", () => {
    it("makes a section, a room and its messages, and writes each body", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Morning"),
            message("m2", "2026-08-01T10:01:00.000Z", "Coffee?")
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const sections = ofType(platform, "rocketchat-group");
        expect(sections.map((section) => section.title)).toEqual(["Channels"]);
        const rooms = ofType(platform, "rocketchat-channel");
        expect(rooms).toHaveLength(1);
        expect(rooms[0]!.parentId).toBe(sections[0]!.id);
        expect(rooms[0]!.icon).toBe("hash");
        expect([...platform.content.values()]).toEqual(["Morning", "Coffee?"]);
    });

    it("turns a quote into an embed of the message it quotes", async () => {
        // What RocketChat calls a quote is a link to a message with a blank label. Here it is the
        // container that message was mirrored into, which is the same fact with a backlink on it.
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Shall we ship it?"),
            message("m2", "2026-08-01T10:01:00.000Z", "[ ](http://chat.example/channel/general?msg=m1) yes")
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const quoted = ofType(platform, "rocketchat-message").find((m) => m.config?.messageId === "m1");
        expect(quoted).toBeDefined();
        expect([...platform.content.values()]).toEqual(["Shall we ship it?", `!embed[${quoted!.id}]{mode=embed} yes`]);
    });

    it("leaves a quote of a message it has never seen as the link it arrived as", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m2", "2026-08-01T10:01:00.000Z", "[ ](http://chat.example/channel/general?msg=gone) yes")
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        expect([...platform.content.values()]).toEqual(["[ ](http://chat.example/channel/general?msg=gone) yes"]);
    });

    it("keeps the server's own address, which is what makes a quote a quote", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Hi")]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);

        expect(platform.containers.get(server.id)!.config).toMatchObject({ siteUrl: "http://chat.example" });
    });

    it("files a direct message and a discussion in their own sections", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource(
            [message("m1", "2026-08-01T10:00:00.000Z", "Hi")],
            [
                GENERAL,
                { id: "D1", name: "Nik", kind: "d", parentRoomId: undefined, topic: "", unread: 3 },
                { id: "R1", name: "Rollback plan", kind: "c", parentRoomId: "GENERAL", topic: "", unread: 0 }
            ]
        );

        await mirrorFor(platform, source).syncServer(server.id);

        const sections = new Map(
            ofType(platform, "rocketchat-group").map((section) => [
                (section.config as { group: string }).group,
                section.id
            ])
        );
        const rooms = new Map(ofType(platform, "rocketchat-channel").map((room) => [room.title, room]));
        expect(rooms.get("Nik")!.parentId).toBe(sections.get("direct"));
        expect(rooms.get("Rollback plan")!.parentId).toBe(sections.get("discussions"));
        expect(rooms.get("general")!.parentId).toBe(sections.get("channels"));
        // The unread count travels, because the rail draws a badge from it.
        expect((rooms.get("Nik")!.config as { unread: number }).unread).toBe(3);
    });

    it("moves a room mirrored before the sections existed, rather than making a second one", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const unsectioned = platform.make({
            type: "rocketchat-channel",
            parentId: server.id,
            title: "general",
            config: { channelId: "GENERAL", kind: "c" }
        });
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);

        await mirrorFor(platform, source).syncServer(server.id);

        expect(ofType(platform, "rocketchat-channel")).toHaveLength(1);
        const section = ofType(platform, "rocketchat-group")[0]!;
        expect(platform.containers.get(unsectioned.id)!.parentId).toBe(section.id);
    });

    it("keeps a threaded reply as a reply, and counts them on the message it answers", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Deploy is out", { replyCount: 2 }),
            message("m2", "2026-08-01T10:01:00.000Z", "Error rate is flat", { threadId: "m1" }),
            message("m3", "2026-08-01T10:02:00.000Z", "Latency is up", { threadId: "m1" })
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const stored = ofType(platform, "rocketchat-message").map(
            (container) => container.config as Record<string, unknown>
        );
        expect(stored.find((config) => config.messageId === "m1")!.replyCount).toBe(2);
        expect(stored.filter((config) => config.threadId === "m1")).toHaveLength(2);
    });

    it("takes a reaction that arrives after the message, without rewriting the body", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const first = message("m1", "2026-08-01T10:00:00.000Z", "Deploy is out");
        const { source } = fakeSource([first]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        // The same message, touched later: the reaction moved `updatedAt` and left `at` alone, which
        // is exactly the case a mirror paging by `at` never sees.
        first.reactions = [{ emoji: ":rocket:", usernames: ["ben"] }];
        first.updatedAt = "2026-08-01T11:00:00.000Z";
        platform.content.clear();
        await mirror.syncServer(server.id);

        const stored = ofType(platform, "rocketchat-message");
        expect(stored).toHaveLength(1);
        expect((stored[0]!.config as { reactions: unknown }).reactions).toEqual([
            { emoji: ":rocket:", usernames: ["ben"] }
        ]);
        // Nothing was written to the document: only an edit does that.
        expect([...platform.content.values()]).toEqual([]);
    });

    it("removes a message that was deleted upstream", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, remove } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Oops")]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(1);

        remove(["m1"]);
        await mirror.syncServer(server.id);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(0);
    });

    it("fetches each person's face once and stores it on the server", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, avatars } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "One"),
            message("m2", "2026-08-01T10:01:00.000Z", "Two", { username: "ben", authorId: "u2" })
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        await mirror.syncServer(server.id);

        expect(avatars.sort()).toEqual(["anna", "ben"]);
        const stored = platform.containers.get(server.id)!.config as { avatars: Record<string, string> };
        expect(Object.keys(stored.avatars).sort()).toEqual(["anna", "ben"]);
    });

    /**
     * The people folder (§7.7, §7.9): everybody this account has *seen*, as containers, with what they
     * are doing on them. It is what a status dot is drawn from, what a click on a name opens, and
     * where the platform's contacts come from for this plugin.
     */
    it("makes a person for everybody who has spoken, and keeps their status current", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Morning", { username: "anna" }),
            message("m2", "2026-08-01T10:01:00.000Z", "Coffee?", { username: "ben" })
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const folders = ofType(platform, "rocketchat-people");
        expect(folders).toHaveLength(1);
        expect(folders[0]!.parentId).toBe(server.id);

        const people = ofType(platform, "rocketchat-user");
        expect(people.map((person) => person.title).sort()).toEqual(["Anna Meier", "ben"]);
        const anna = people.find((person) => person.title === "Anna Meier")!;
        expect(anna.parentId).toBe(folders[0]!.id);
        expect(anna.config).toMatchObject({
            username: "anna",
            status: "online",
            statusText: "writing",
            email: "anna@chat.test",
            // The account's own handle is `anna` (see `serverIn`), and a profile should say so.
            self: true
        });
    });

    /**
     * A second pass must not rewrite a person who has not changed. The service listens to the
     * containers it writes, so a mirror that wrote on every poll would trigger itself forever — the
     * loop the wiki mirror was caught in.
     */
    it("leaves a person alone when nothing about them has changed", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning", { username: "anna" })]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const people = new Set(ofType(platform, "rocketchat-user").map((person) => person.id));
        expect(people.size).toBeGreaterThan(0);

        platform.written.length = 0;
        await mirror.syncServer(server.id);
        expect(platform.written.filter((id) => people.has(id))).toEqual([]);
    });

    /**
     * A server that signs in with a personal access token (ADR 0033).
     *
     * It has no `username` in its config — the dialog does not draw the box for this method — and the
     * mirror used to read exactly that field to decide whether the account was configured at all. So
     * a token account was skipped on every pass, and the thing the user saw was a chat server that sat
     * in the tree with nothing under it and no error anywhere.
     */
    it("mirrors a server that signs in with a token, which has no username to check", async () => {
        const platform = fakePlatform();
        const server = platform.make({
            type: "rocketchat-server",
            parentId: null,
            title: "Chat",
            config: { url: "http://chat.test", auth: "token", recent: 50 }
        });
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning", { username: "anna" })]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        expect(ofType(platform, "rocketchat-channel").map((room) => room.title)).toEqual(["general"]);
        expect(ofType(platform, "rocketchat-message").map((entry) => entry.title)).toEqual(["Morning"]);
    });

    /**
     * And it knows whose messages are its own, which is the other half of having no username: the
     * composer's ↑ correction and the "you" beside a name are both drawn from it, and both were dead
     * for a token account. The answer comes from the session — `whoami` — and is mirrored onto the
     * server container, because the browser cannot ask a server on another host (D4).
     */
    it("mirrors who the account is, for a login that never had a username typed into it", async () => {
        const platform = fakePlatform();
        const server = platform.make({
            type: "rocketchat-server",
            parentId: null,
            title: "Chat",
            config: { url: "http://chat.test", auth: "token", recent: 50 }
        });
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning", { username: "anna" })]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        expect(platform.containers.get(server.id)!.config).toMatchObject({ selfUsername: "anna" });
        const anna = ofType(platform, "rocketchat-user").find((person) => person.title === "Anna Meier")!;
        expect(anna.config).toMatchObject({ self: true });
    });

    it("titles a message with its own first line, so the tree can tell two apart", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Deploy is out\nsecond line")]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const stored = ofType(platform, "rocketchat-message")[0];
        expect(stored!.title).toBe("Deploy is out");
    });

    it("skips join and leave notices, and still moves past them", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "anna", { system: true }),
            message("m2", "2026-08-01T10:01:00.000Z", "Hello")
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        await mirror.syncServer(server.id);

        expect([...platform.content.values()]).toEqual(["Hello"]);
        // The pass after the room was opened starts from the newest thing it saw, notice included.
        expect(asked).toEqual([undefined, "2026-08-01T10:01:00.000Z"]);
    });

    it("asks only for what is new, and never for everything", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "One"),
            message("m2", "2026-08-01T10:05:00.000Z", "Two")
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const after = platform.containers.size;
        await mirror.syncServer(server.id);

        expect(asked).toEqual([undefined, "2026-08-01T10:05:00.000Z"]);
        expect(platform.containers.size).toBe(after);
    });

    it("keeps an uploaded file, because the server will not", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Here it is", {
                file: { id: "f1", name: "notes.pdf", contentType: "application/pdf" }
            })
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        expect(ofType(platform, "file").map((file) => file.title)).toEqual(["notes.pdf"]);
    });

    it("runs one pass per server however many ask at once", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "One")]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        await Promise.all([mirror.syncServer(server.id), mirror.syncServer(server.id), mirror.syncServer(server.id)]);

        // Two: the page the room was opened with, and one pass for the three that asked together.
        expect(asked).toHaveLength(2);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(1);
    });

    /**
     * The bound on what adding an account costs. A company's RocketChat is a hundred rooms with years
     * in them, and a mirror that took a window of each on connect would spend minutes fetching
     * conversations nobody has asked to see (§7.7).
     */
    it("mirrors the rooms and none of their messages until one is opened", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await mirror.syncServer(server.id);

        expect(ofType(platform, "rocketchat-channel")).toHaveLength(1);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(0);
        expect(asked).toEqual([]);

        // And opening it is the request that reads it — one page, and the mark that makes every later
        // pass incremental.
        const opened = await open(platform, mirror, server);
        expect(opened.added).toBe(1);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(1);
        const room = ofType(platform, "rocketchat-channel")[0]!;
        expect((room.config as { lastSync?: string }).lastSync).toBe("2026-08-01T10:00:00.000Z");
    });

    it("takes the page above the oldest message it has when a reader scrolls up", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, before } = fakeSource([
            message("m1", "2026-08-01T09:00:00.000Z", "Oldest"),
            message("m2", "2026-08-01T10:00:00.000Z", "Newer")
        ]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);

        // A first page that holds only the newest message: `recent` is one here, so the second call
        // is the only way m1 can arrive.
        const room = ofType(platform, "rocketchat-channel")[0]!;
        await platform.client.updateContainer(server.id, {
            config: { url: "http://chat.test", username: "anna", recent: 1 }
        });
        await mirror.loadHistory(server.id, room.id);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(1);

        const older = await mirror.loadHistory(server.id, room.id);

        expect(before).toEqual(["2026-08-01T10:00:00.000Z"]);
        expect(older.added).toBe(1);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(2);
        // A full page is not the beginning: there may be another one above it, and the reader is not
        // told to stop until a page comes back short.
        expect(older.reachedStart).toBe(false);

        const beginning = await mirror.loadHistory(server.id, room.id);
        expect(before).toEqual(["2026-08-01T10:00:00.000Z", "2026-08-01T09:00:00.000Z"]);
        // `oldest` is the cursor the next call would use — how far back this room has been *looked*,
        // which is what tells a whole-room fetch that asking again would ask the same question.
        expect(beginning).toEqual({ added: 0, reachedStart: true, oldest: "2026-08-01T09:00:00.000Z" });
        expect((platform.containers.get(room.id)!.config as { reachedStart?: boolean }).reachedStart).toBe(true);
    });

    it("says a room has no more past when its first page comes back short", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "The only thing said here")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);

        expect((await open(platform, mirror, server)).reachedStart).toBe(true);
    });
});

/**
 * Fetching a room in full: §7.7's "never a sync-all path", and the one door out of it (ADR 0023).
 *
 * What is tested here is not that it fetches everything — it plainly does — but that it is the same
 * paging as a reader's scroll, that it stops for the three reasons it must, and that stopping leaves
 * the room in a state the next run continues from rather than repeats.
 */
describe("fetching a whole room", () => {
    /** A job that never waits, and gives up after `cancelAfter` messages if one is given. */
    function fakeJob(cancelAfter = Number.POSITIVE_INFINITY): JobControl {
        let done = 0;
        return {
            get cancelled() {
                return done >= cancelAfter;
            },
            async pace() {},
            get done() {
                return done;
            },
            progress(count: number) {
                done += count;
            }
        };
    }

    function longRoom(count: number): ChatMessage[] {
        return Array.from({ length: count }, (_unused, index) =>
            message(`m${index}`, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(), `Message ${index}`)
        );
    }

    it("pages back to the first message and says so", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, before } = fakeSource(longRoom(120));
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;

        const report = await mirror.fetchWholeRoom(server.id, room.id, fakeJob());

        expect(report).toEqual({ added: 120, reachedStart: true, cancelled: false });
        expect(ofType(platform, "rocketchat-message")).toHaveLength(120);
        // Fifty a page, upwards, which is exactly what scrolling does: 120 messages is two full pages
        // and a short one, and the short one is what ends it.
        expect(before).toHaveLength(2);
    });

    it("stops when it is told to, and the next run carries on rather than starting over", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource(longRoom(120));
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;

        const stopped = await mirror.fetchWholeRoom(server.id, room.id, fakeJob(50));
        expect(stopped).toMatchObject({ added: 50, cancelled: true });
        expect(ofType(platform, "rocketchat-message")).toHaveLength(50);

        const resumed = await mirror.fetchWholeRoom(server.id, room.id, fakeJob());
        expect(resumed).toMatchObject({ added: 70, reachedStart: true, cancelled: false });
        expect(ofType(platform, "rocketchat-message")).toHaveLength(120);
    });

    it("gives up on a page that is all system notices instead of asking for it forever", async () => {
        // The stall this was written for: join notices are not mirrored, so a full page of them
        // stored nothing, the cursor stayed where it was — it was read off the stored messages — and
        // the next request asked for the same window. A hundred thousand times, at a page each.
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, before } = fakeSource([
            ...Array.from({ length: 60 }, (_unused, index) =>
                message(`j${index}`, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(), "joined", {
                    system: true
                })
            ),
            ...Array.from({ length: 50 }, (_unused, index) =>
                message(`m${index}`, new Date(Date.UTC(2026, 0, 2, 0, index)).toISOString(), `Message ${index}`)
            )
        ]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;

        const report = await mirror.fetchWholeRoom(server.id, room.id, fakeJob());

        expect(report.cancelled).toBe(false);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(50);
        // Bounded, and small: it walked up through the notices and stopped when a page taught it
        // nothing new, rather than repeating one request until somebody looked at the logs.
        expect(before.length).toBeLessThan(6);
    });
});

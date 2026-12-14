import { readFileSync } from "node:fs";
import { jsonbOrder } from "@note/plugin-sdk-server";
import type { JobControl, PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { ChatMirror } from "../service/mirror.js";
import type { ImportProgress } from "../service/mirror/import.js";
import { maxSearchRooms, roomsToSearch, scopeOf } from "../service/mirror/rooms.js";
import type { ChatCustomEmoji, ChatHistory, ChatMessage, ChatRoom, ChatSource } from "../service/source.js";
import { readBlocks } from "../src/lib/uikit.js";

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
    /** Every trigger this platform was told about, so a test can check who was announced. */
    const triggers: { triggerId: string; payload: Record<string, unknown> }[] = [];
    const uploads: { role: string; safety: string | undefined }[] = [];
    const safeties: { blobId: string; containerId: string; safety: string }[] = [];
    /** The parent of every page of children asked for, so a test can count what a read cost. */
    const listings: string[] = [];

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
            // Through `jsonbOrder`, because the real platform stores this in a `jsonb` column and
            // hands it back with its keys reordered. A fake that preserves the order a service wrote
            // cannot fail on a guard that compares configs as text — and one of them did, for months.
            config: jsonbOrder((input.config as Record<string, unknown> | null) ?? null),
            linkTo: null,
            hasChildren: false,
            permission: "edit",
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            // The platform stores what the writer claims about the upstream and hands it straight
            // back (ADR 0184). A fake that dropped them would make every guarded pass look like a
            // change, which is a write per room per pass and no test to catch it.
            sourceCreatedAt: (input.sourceCreatedAt as string | undefined) ?? null,
            sourceUpdatedAt: (input.sourceUpdatedAt as string | undefined) ?? null,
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
            let after: string | undefined;
            do {
                const page = await client.listChildren(parentId, { after });
                yield* page.items;
                after = page.nextCursor ?? undefined;
            } while (after);
        },
        /** Paged like the platform's, in tree order — which for a room is the order things were said. */
        async listChildren(parentId: string, options: { dir?: "asc" | "desc"; limit?: number; after?: string } = {}) {
            listings.push(parentId);
            const children = [...containers.values()].filter((container) => container.parentId === parentId);
            if (options.dir === "desc") {
                children.reverse();
            }
            const start = options.after ? Number(options.after) : 0;
            const end = start + (options.limit ?? 200);
            return {
                items: children.slice(start, end),
                nextCursor: end < children.length ? String(end) : null
            };
        },
        async getContainer(id: string) {
            return containers.get(id)!;
        },
        async findContainer(id: string) {
            return containers.get(id);
        },
        async getSecrets() {
            // Both, because which one is used is the account's `auth` setting and not the platform's
            // business — a server holds whatever it was configured with (ADR 0010).
            return { password: "secret", token: "pat-123" };
        },
        async createContainer(input: Record<string, unknown>) {
            const made = make(input);
            // The text a create carries is written before the container is announced (ADR 0069);
            // an empty one writes nothing, as on the platform.
            if (typeof input.content === "string" && input.content.length > 0) {
                content.set(made.id, input.content);
            }
            return made;
        },
        async updateContainer(
            id: string,
            patch: {
                title?: string;
                config?: Record<string, unknown>;
                sourceCreatedAt?: string | null;
                sourceUpdatedAt?: string | null;
            }
        ) {
            written.push(id);
            const existing = containers.get(id)!;
            const updated = {
                ...existing,
                title: patch.title ?? existing.title,
                config: patch.config ? jsonbOrder(patch.config) : existing.config,
                // Absent leaves them alone, exactly as the route does: a patch about something else
                // is not a claim about the upstream.
                sourceCreatedAt: patch.sourceCreatedAt === undefined ? existing.sourceCreatedAt : patch.sourceCreatedAt,
                sourceUpdatedAt: patch.sourceUpdatedAt === undefined ? existing.sourceUpdatedAt : patch.sourceUpdatedAt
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
        async discardChildren(parentId: string, types: string[]) {
            // The subtree, whole — a message's uploads go with it, and they are another plugin's type
            // rather than one this service could name (ADR 0176).
            const doomed: string[] = [];
            const descend = (id: string): void => {
                for (const child of containers.values()) {
                    if (child.parentId === id) {
                        doomed.push(child.id);
                        descend(child.id);
                    }
                }
            };
            for (const child of [...containers.values()]) {
                if (child.parentId === parentId && types.includes(child.type)) {
                    doomed.push(child.id);
                    descend(child.id);
                }
            }
            for (const id of doomed) {
                containers.delete(id);
                content.delete(id);
            }
            return doomed.length;
        },
        async writeContent(id: string, text: string) {
            content.set(id, text);
            return text.length;
        },
        /** A message's text projection is its body, and a body never written reads as nothing. */
        async getContainerText(id: string) {
            return { text: content.get(id) ?? "", source: "document", truncated: false };
        },
        async uploadBlob(_containerId: string, _bytes: Uint8Array, options: { role?: string; safety?: string }) {
            uploads.push({ role: options.role ?? "content", safety: options.safety });
            return { id: `b${++nextId}` } as never;
        },
        async setBlobSafety(blobId: string, containerId: string, safety: string) {
            safeties.push({ blobId, containerId, safety });
            return { id: blobId, safety } as never;
        },
        async fireTrigger(request: { triggerId: string; payload: Record<string, unknown> }) {
            triggers.push({ triggerId: request.triggerId, payload: request.payload });
        }
    } as unknown as PluginServiceClient;

    return { client, containers, content, make, written, triggers, listings, uploads, safeties };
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
    unread: 0,
    lastAt: "2026-08-01T10:00:00.000Z"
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
    /** Every upstream search this fake was asked, so a test can check which rooms were reached. */
    const searched: { room: string; text: string }[] = [];
    let deleted: string[] = [];

    /** How many listings this pass made — what a targeted realtime read must not need. */
    let listings = 0;

    const source: ChatSource = {
        listRooms: async () => {
            listings += 1;
            return rooms;
        },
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
        searchMessages: async (room, text, limit) => {
            searched.push({ room: room.id, text });
            return messages
                .filter((entry) => entry.markdown.toLowerCase().includes(text.toLowerCase()))
                .slice(0, limit);
        },
        fetchMessage: async (id) => messages.find((entry) => entry.id === id),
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
        // The mirror never makes a room; the two creations are the service's, and this fake is here
        // so the interface is satisfied rather than because anything under test calls them.
        createChannel: async (request) => `made-${request.name}`,
        createDiscussion: async (request) => `made-${request.name}`,
        send: async () => undefined,
        upload: async () => undefined,
        react: async () => undefined,
        edit: async () => undefined,
        interact: async () => ({ kind: "done" as const }),
        serverSettings: async () => ({
            editing: { allowed: true, minutes: 5 },
            siteUrl: "http://chat.example",
            // Built `{ allow, deny }` and stored `{ deny, allow }`, exactly as the real one is: this
            // is the pair whose text comparison was false on every pass.
            uploads: { allow: [], deny: ["image/svg+xml"] }
        }),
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
    return {
        source,
        asked,
        before,
        avatars,
        read,
        searched,
        listings: () => listings,
        remove: (ids: string[]) => (deleted = ids)
    };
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
    return mirror.importRoom(server.id, room.id, { depth: "window" });
}

/**
 * A room already holding a long history, written straight into the fake platform in the order it was
 * said, with its mark set as though it had been opened — so a read has something to page through.
 */
async function bigRoom(size: number) {
    const platform = fakePlatform();
    const server = serverIn(platform);
    const messages: ChatMessage[] = [];
    const fake = fakeSource(messages);
    const mirror = mirrorFor(platform, fake.source);
    await mirror.syncServer(server.id);
    const room = ofType(platform, "rocketchat-channel").find((container) => container.title === "general")!;
    for (let index = 0; index < size; index += 1) {
        platform.make({
            type: "rocketchat-message",
            parentId: room.id,
            title: `old ${index}`,
            config: { messageId: `old${index}`, at: new Date(Date.UTC(2026, 6, 1, 0, index)).toISOString() }
        });
    }
    room.config = { ...room.config, lastSync: "2026-08-01T00:00:00.000Z" };
    platform.listings.length = 0;
    return { platform, server, room, messages, mirror, ...fake };
}

describe("reading a room that holds a long history", () => {
    it("pages only as far back as the messages it is about to write", async () => {
        const { platform, server, room, messages, mirror } = await bigRoom(1000);
        messages.push(message("new1", "2026-08-01T10:00:00.000Z", "Just now"));

        await mirror.syncOneRoom(server.id, "GENERAL");

        expect(ofType(platform, "rocketchat-message").map((entry) => entry.title)).toContain("Just now");
        // The newest page reaches past it, and one more page is read for anything out of order.
        expect(platform.listings.filter((id) => id === room.id).length).toBeLessThanOrEqual(2);
    });

    it("still finds a deleted message wherever it is", async () => {
        const { platform, server, messages, mirror, remove } = await bigRoom(1000);
        messages.push(message("new1", "2026-08-01T10:00:00.000Z", "Just now"));
        remove(["old3"]);

        await mirror.syncOneRoom(server.id, "GENERAL");

        expect(ofType(platform, "rocketchat-message").map((entry) => entry.title)).not.toContain("old 3");
    });

    it("still turns a quote of a message far back into an embed", async () => {
        const { platform, server, messages, mirror } = await bigRoom(1000);
        messages.push(
            message("new1", "2026-08-01T10:00:00.000Z", "[ ](http://chat.example/channel/general?msg=old3) yes")
        );

        await mirror.syncOneRoom(server.id, "GENERAL");

        const quoted = ofType(platform, "rocketchat-message").find((entry) => entry.config?.messageId === "old3")!;
        expect([...platform.content.values()]).toContain(`!embed[${quoted.id}]{mode=embed} yes`);
    });
});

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

    it("draws a forward of a message from another room as a quote of what it said, with its file", async () => {
        // What RocketChat 8.8's Forward button posts: a bare link to the original, and the card the
        // server built from it.
        const platform = fakePlatform();
        const server = serverIn(platform);
        const link = "http://chat.example/channel/random?msg=ORIG";
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", `[ ](${link})`, {
                quotes: [
                    {
                        messageId: "ORIG",
                        author: "ben",
                        text: "The *build* is green\nShip it",
                        at: "2026-07-30T09:00:00.000Z",
                        files: [{ id: "F1", name: "build.png", contentType: "image/png" }]
                    }
                ]
            })
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const [forward] = ofType(platform, "rocketchat-message");
        expect(forward!.title).toBe("The *build* is green");
        expect(forward!.config).toMatchObject({ hasFile: true, hasText: true });
        expect(platform.content.get(forward!.id)).toBe("> **ben**\n> The **build** is green\n> Ship it");
        expect(ofType(platform, "file").map((file) => [file.parentId, file.title])).toEqual([
            [forward!.id, "build.png"]
        ]);
    });

    it("rewrites a forward stored before quotes were read, once", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const link = "http://chat.example/channel/random?msg=ORIG";
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", `[ ](${link})`)];
        const { source } = fakeSource(messages);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        // What the mirror before this one stored: the link as the body, and as the title.
        const [stored] = ofType(platform, "rocketchat-message");
        stored!.title = `[ ](${link})`;
        delete (ofType(platform, "rocketchat-channel")[0]!.config as Record<string, unknown>).quotesRead;

        // The same message, read by a mirror that reads quotes.
        messages[0] = {
            ...messages[0]!,
            quotes: [{ messageId: "ORIG", author: "ben", text: "Ship it", at: undefined, files: [] }]
        };
        await mirror.syncServer(server.id);

        const [after] = ofType(platform, "rocketchat-message");
        expect(after!.title).toBe("Ship it");
        expect(platform.content.get(after!.id)).toBe("> **ben**\n> Ship it");
        const room = ofType(platform, "rocketchat-channel")[0]!;
        expect(room.config).toMatchObject({ quotesRead: true });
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
                { id: "D1", name: "Nik", kind: "d", parentRoomId: undefined, topic: "", unread: 3, lastAt: undefined },
                {
                    id: "R1",
                    name: "Rollback plan",
                    kind: "c",
                    parentRoomId: "GENERAL",
                    topic: "",
                    unread: 0,
                    lastAt: undefined
                }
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

    it("keeps what the rail sorts and draws by: the last message, and who is in a direct message", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource(
            [],
            [
                { ...GENERAL, memberCount: 5 },
                {
                    id: "D1",
                    name: "Ben Okafor",
                    kind: "d",
                    parentRoomId: undefined,
                    topic: "",
                    unread: 0,
                    lastAt: "2026-08-02T09:00:00.000Z",
                    members: ["anna", "ben"],
                    peer: "ben",
                    memberCount: 2
                },
                {
                    id: "D2",
                    name: "Ben Okafor, Chris Lindqvist",
                    kind: "d",
                    parentRoomId: undefined,
                    topic: "",
                    unread: 0,
                    lastAt: undefined,
                    members: ["anna", "ben", "chris"],
                    memberCount: 3
                }
            ]
        );

        await mirrorFor(platform, source).syncServer(server.id);

        const rooms = new Map(ofType(platform, "rocketchat-channel").map((room) => [room.title, room.config]));
        expect(rooms.get("general")).toMatchObject({ lastAt: "2026-08-01T10:00:00.000Z", memberCount: 5 });
        expect(rooms.get("general")).not.toHaveProperty("members");
        expect(rooms.get("Ben Okafor")).toMatchObject({
            lastAt: "2026-08-02T09:00:00.000Z",
            members: ["anna", "ben"],
            peer: "ben",
            memberCount: 2
        });
        expect(rooms.get("Ben Okafor, Chris Lindqvist")).toMatchObject({ members: ["anna", "ben", "chris"] });
        expect(rooms.get("Ben Okafor, Chris Lindqvist")).not.toHaveProperty("lastAt");
        expect(rooms.get("Ben Okafor, Chris Lindqvist")).not.toHaveProperty("peer");
        // Somebody this account has only ever had a direct message with, and never heard from in a
        // room, is still somebody whose face and status the rail draws.
        const people = ofType(platform, "rocketchat-user").map(
            (person) => (person.config as { username: string }).username
        );
        expect(people).toEqual(expect.arrayContaining(["ben", "chris"]));
    });

    /**
     * **When it was said, on the container** (ADR 0184).
     *
     * The case this platform column exists for: a room opened today writes messages whose rows are
     * all stamped today, so every date a reader sees, sorts and filters by was the minute of the
     * import. What the message says about itself is `at`, and an edit upstream is the only thing that
     * moves its last change.
     */
    it("dates a message by when it was said, and an edited one by when it was corrected", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2019-03-04T11:00:00.000Z", "Ancient history"),
            message("m2", "2019-03-05T09:00:00.000Z", "Corrected since", {
                updatedAt: "2026-08-01T10:00:00.000Z",
                editedAt: "2026-08-01T10:00:00.000Z"
            })
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const messages = ofType(platform, "rocketchat-message");
        const said = messages.find((container) => container.title === "Ancient history")!;
        expect(said.sourceCreatedAt).toBe("2019-03-04T11:00:00.000Z");
        // Nothing has happened to it since, so it has no second date and reads as last changed when
        // it was said.
        expect(said.sourceUpdatedAt).toBeNull();

        const corrected = messages.find((container) => container.title === "Corrected since")!;
        expect(corrected.sourceCreatedAt).toBe("2019-03-05T09:00:00.000Z");
        expect(corrected.sourceUpdatedAt).toBe("2026-08-01T10:00:00.000Z");

        // The room takes the conversation's own dates: made when the server says, last changed when
        // somebody last spoke in it.
        const room = ofType(platform, "rocketchat-channel")[0]!;
        expect(room.sourceUpdatedAt).toBe("2026-08-01T10:00:00.000Z");
    });

    /**
     * And a pass that learns nothing writes nothing — the guard that keeps this off the
     * self-triggering path every mirror in this repository has been caught on once.
     */
    it("does not rewrite a message or a room whose dates have not moved", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2019-03-04T11:00:00.000Z", "Ancient history")]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const dated = new Set(
            [...ofType(platform, "rocketchat-message"), ...ofType(platform, "rocketchat-channel")].map(
                (container) => container.id
            )
        );

        platform.written.length = 0;
        await mirror.syncServer(server.id);
        expect(platform.written.filter((id) => dated.has(id))).toEqual([]);
    });

    it("moves a room's last message forward on a realtime hint, and never back", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const lastAt = (): unknown => (ofType(platform, "rocketchat-channel")[0]!.config as { lastAt?: string }).lastAt;

        await mirror.syncOneRoom(server.id, "GENERAL", { lastAt: "2026-08-03T08:00:00.000Z" });
        expect(lastAt()).toBe("2026-08-03T08:00:00.000Z");

        // An edit to an old message arrives with the old message's time.
        await mirror.syncOneRoom(server.id, "GENERAL", { lastAt: "2026-07-01T08:00:00.000Z" });
        expect(lastAt()).toBe("2026-08-03T08:00:00.000Z");
    });

    it("does not let a listing older than a realtime hint pull a room back down the rail", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const room = (): Container => ofType(platform, "rocketchat-channel")[0]!;

        await mirror.syncOneRoom(server.id, "GENERAL", { lastAt: "2026-08-03T08:00:00.000Z", lastText: "Newest" });
        // The listing still says what it said before the hint: GENERAL's fixture time, a day earlier.
        await mirror.syncServer(server.id);
        expect(room().config).toMatchObject({ lastAt: "2026-08-03T08:00:00.000Z", lastText: "Newest" });
    });

    it("writes a status the socket announced onto the person, and ignores a stranger", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const anna = (): Container =>
            ofType(platform, "rocketchat-user").find((person) => person.config?.username === "anna")!;
        expect(anna().config).toMatchObject({ status: "online" });
        const people = ofType(platform, "rocketchat-user").length;

        await mirror.applyPresence(server.id, "anna", "away");
        await mirror.applyPresence(server.id, "somebody-else", "online");

        expect(anna().config).toMatchObject({ status: "away" });
        expect(ofType(platform, "rocketchat-user")).toHaveLength(people);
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

    it("keeps an app's blocks, and reads what they say into the body and the title", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const blocks = readBlocks([
            { type: "section", blockId: "q", appId: "poll", text: { type: "mrkdwn", text: "*Lunch on Friday?*" } },
            {
                type: "section",
                blockId: "o0",
                appId: "poll",
                text: { type: "mrkdwn", text: "Pizza — 1 vote" },
                accessory: { type: "button", actionId: "vote", value: "0", text: { type: "plain_text", text: "Vote" } }
            }
        ]);
        const poll = message("m1", "2026-08-01T10:00:00.000Z", "", { blocks });
        const { source } = fakeSource([poll]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const [stored] = ofType(platform, "rocketchat-message");
        const config = stored!.config as Record<string, unknown>;
        expect(config.blocks).toEqual(blocks);
        expect(config.hasText).toBe(true);
        // The row draws the blocks and never the text beside them (RocketChat's rule), so none is kept.
        expect(config.lead).toBeUndefined();
        expect(stored!.title).toBe("*Lunch on Friday?*");
        expect(platform.content.get(stored!.id)).toBe("**Lunch on Friday?**\n\nPizza — 1 vote");
    });

    it("says a real poll's question once, though the app wrote it into `msg` as well", async () => {
        // The Poll app on the local RocketChat (`fixtures/poll-message.json`): its `msg` is its question,
        // and so is its first section. Drawn as both, the question was there twice.
        const recorded = JSON.parse(readFileSync(new URL("./fixtures/poll-message.json", import.meta.url), "utf8")) as {
            message: { msg: string; blocks: unknown[] };
        };
        const platform = fakePlatform();
        const server = serverIn(platform);
        const poll = message("m1", "2026-11-22T10:00:00.000Z", recorded.message.msg, {
            blocks: readBlocks(recorded.message.blocks)
        });
        const { source } = fakeSource([poll]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const [stored] = ofType(platform, "rocketchat-message");
        expect((stored!.config as Record<string, unknown>).lead).toBeUndefined();
        expect(stored!.title).toBe("Lunch?");
        const body = platform.content.get(stored!.id)!;
        expect(body.split("Lunch?")).toHaveLength(2);
        expect(body.startsWith("Lunch?\n\nPizza\n\n")).toBe(true);
    });

    it("rewrites the body when an app redraws its message, edited or not, and only then", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const tally = (votes: number) =>
            readBlocks([
                { type: "section", blockId: "o0", appId: "poll", text: { type: "mrkdwn", text: `Pizza — ${votes}` } }
            ]);
        const poll = message("m1", "2026-08-01T10:00:00.000Z", "Lunch?", { blocks: tally(1) });
        const { source } = fakeSource([poll]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const [stored] = ofType(platform, "rocketchat-message");
        expect((stored!.config as Record<string, unknown>).lead).toBeUndefined();

        // A vote: the app rewrote the blocks, and the server moved `_updatedAt` without an `editedAt`.
        poll.blocks = tally(2);
        poll.updatedAt = "2026-08-01T10:05:00.000Z";
        platform.content.clear();
        await mirror.syncServer(server.id);
        expect(platform.content.get(stored!.id)).toBe("Lunch?\n\nPizza — 2");
        expect((ofType(platform, "rocketchat-message")[0]!.config as Record<string, unknown>).blocks).toEqual(tally(2));

        // A reaction on the same poll: the blocks did not move, so the body is not written again.
        poll.reactions = [{ emoji: ":pizza:", usernames: ["ben"] }];
        poll.updatedAt = "2026-08-01T10:06:00.000Z";
        platform.content.clear();
        await mirror.syncServer(server.id);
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
     * The people folder: everybody this account has *seen*, as containers, with what they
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
     * And the **server container** itself, which is the one that closes the loop.
     *
     * `main.ts` reacts to `onContainerChanged` for `rocketchat-server` by running a full pass, and a
     * full pass ends in `syncSettings`. So a settings write that happens when nothing changed is not
     * one wasted request: it is a pass that starts the next pass, forever, at whatever rate a pass
     * completes. Measured on the development instance before this was fixed: the server container and
     * all six of its people rewritten about once a second, on an account nobody was touching, which
     * reached the browser as a `containerChanged` frame and a refetch each time.
     *
     * It survived the suite above for one reason — the fake platform handed configs back in the order
     * they were written, and Postgres does not. See `jsonbOrder`.
     */
    it("leaves the server container alone when its settings have not changed", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning", { username: "anna" })]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        // The first pass does write it — it learns the address, the editing window and who it is.
        expect(platform.containers.get(server.id)!.config).toMatchObject({ siteUrl: "http://chat.example" });

        platform.written.length = 0;
        await mirror.syncServer(server.id);
        await mirror.syncServer(server.id);
        expect(platform.written).toEqual([]);
    });

    /**
     * A server that signs in with a personal access token (ADR 0010).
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
     * server container, because the browser cannot ask a server on another host.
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

    /**
     * A lookup that fails is not an answer (2026-10-09). It fell back to the typed username, which for
     * an account renamed since it was added is a handle nobody has any more — and once mirrored, every
     * direct message drew the account beside the person it was talking to.
     */
    it("keeps who the account is when the server cannot say, rather than the name typed long ago", async () => {
        const platform = fakePlatform();
        const server = platform.make({
            type: "rocketchat-server",
            parentId: null,
            title: "Chat",
            config: { url: "http://chat.test", username: "anna.old", recent: 50, selfUsername: "anna" }
        });
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning", { username: "anna" })]);
        source.whoami = async () => {
            throw new Error("429");
        };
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

    it("stores a file and a face as safe, unless the server is set not to trust its files", async () => {
        for (const [trustFiles, safety] of [
            [undefined, "safe"],
            [false, "unsafe"]
        ] as const) {
            const platform = fakePlatform();
            const server = serverIn(platform);
            if (trustFiles !== undefined) {
                server.config = { ...server.config, trustFiles };
            }
            const { source } = fakeSource([
                message("m1", "2026-08-01T10:00:00.000Z", "Here it is", {
                    file: { id: "f1", name: "notes.pdf", contentType: "application/pdf" }
                })
            ]);
            const mirror = mirrorFor(platform, source);

            await mirror.syncServer(server.id);
            await open(platform, mirror, server);

            expect(platform.uploads.find((upload) => upload.role === "content")?.safety).toBe(safety);
            expect(platform.uploads.find((upload) => upload.role.startsWith("avatar:"))?.safety).toBe(safety);
        }
    });

    it("marks the files it mirrored before safe, once, and again after trust is turned back on", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const mirror = mirrorFor(platform, fakeSource([]).source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;
        // As an older mirror left them: stored `unsafe`, and no stamp on the room.
        const pictured = platform.make({
            type: "rocketchat-message",
            parentId: room.id,
            title: "screenshot.png",
            config: { messageId: "old1", hasFile: true, hasText: false }
        });
        const file = platform.make({
            type: "file",
            parentId: pictured.id,
            title: "screenshot.png",
            config: { blobId: "old-blob", filename: "screenshot.png" }
        });
        platform.make({
            type: "rocketchat-message",
            parentId: room.id,
            title: "Morning",
            config: { messageId: "old2", hasFile: false, hasText: true }
        });
        expect(platform.containers.get(room.id)!.config).toMatchObject({ filesTrusted: true });
        room.config = { ...room.config };
        delete (room.config as Record<string, unknown>).filesTrusted;

        // Through the platform's current row: the pass rewrites the server's own (its faces).
        const trust = (trustFiles: boolean) => {
            const current = platform.containers.get(server.id)!;
            current.config = { ...current.config, trustFiles };
        };

        await mirror.syncServer(server.id);
        expect(platform.safeties).toEqual([{ blobId: "old-blob", containerId: file.id, safety: "safe" }]);
        expect(platform.containers.get(room.id)!.config).toMatchObject({ filesTrusted: true });

        await mirror.syncServer(server.id);
        expect(platform.safeties).toHaveLength(1);

        // Off: nothing is marked back, and the stamp goes so that turning it on again catches up.
        trust(false);
        await mirror.syncServer(server.id);
        expect(platform.safeties).toHaveLength(1);
        expect(platform.containers.get(room.id)!.config).not.toHaveProperty("filesTrusted");

        trust(true);
        await mirror.syncServer(server.id);
        expect(platform.safeties).toHaveLength(2);
    });

    /**
     * A picture posted on its own has no text and so no content document, and a desktop or Android
     * copy cannot answer a batch of texts that names it — which sent every text on the page over the
     * network on each open. The row says so, and the transcript does not ask.
     */
    it("says which messages have any text", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Here it is"),
            message("m2", "2026-08-01T10:01:00.000Z", "", {
                file: { id: "f1", name: "screenshot.png", contentType: "image/png" }
            })
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const byId = new Map(ofType(platform, "rocketchat-message").map((entry) => [entry.config?.messageId, entry]));
        expect(byId.get("m1")!.config).toMatchObject({ hasText: true, hasFile: false });
        expect(byId.get("m2")!.config).toMatchObject({ hasText: false, hasFile: true });
    });

    it("says it for the messages mirrored before it did, once, reading only those that can be empty", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const mirror = mirrorFor(platform, fakeSource([]).source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;
        // As an older mirror left them: no `hasText`, and no stamp on the room.
        room.config = { ...room.config };
        delete (room.config as Record<string, unknown>).messageFacts;
        const talked = platform.make({
            type: "rocketchat-message",
            parentId: room.id,
            title: "Morning",
            config: { messageId: "old1", hasFile: false }
        });
        platform.content.set(talked.id, "Morning");
        const pictured = platform.make({
            type: "rocketchat-message",
            parentId: room.id,
            title: "screenshot.png",
            config: { messageId: "old2", hasFile: true }
        });
        const captioned = platform.make({
            type: "rocketchat-message",
            parentId: room.id,
            title: "Look",
            config: { messageId: "old3", hasFile: true }
        });
        platform.content.set(captioned.id, "Look");

        await mirror.syncServer(server.id);

        expect(platform.containers.get(pictured.id)!.config).toMatchObject({ hasText: false });
        expect(platform.containers.get(captioned.id)!.config).toMatchObject({ hasText: true });
        // Its title is its first line, so it has words, and nothing was read or written for it.
        expect(platform.containers.get(talked.id)!.config).not.toHaveProperty("hasText");
        expect(platform.containers.get(room.id)!.config).toMatchObject({ messageFacts: 1 });

        platform.written.length = 0;
        platform.listings.length = 0;
        await mirror.syncServer(server.id);
        expect(platform.written).not.toContain(pictured.id);
        expect(platform.listings).not.toContain(room.id);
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
     * conversations nobody has asked to see.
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

    /**
     * ADR 0176, and the whole of it in one assertion.
     *
     * A container is appended after its siblings and cannot be given a position, so the only thing
     * that can make a room's tree order its chronological order is the order the writes go in. The
     * old backfill wrote a page of 2019 *after* two months of 2026 and left the browser to sort it
     * out, which worked exactly as long as the browser read every message in the room.
     *
     * `before` is what the fake source was asked for, so it also pins the other half: the fetching
     * still walks backwards from the newest page. It is the writing that goes the other way.
     */
    it("writes a whole room oldest first, whatever order the pages arrived in", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, before } = fakeSource([
            message("m1", "2019-01-01T09:00:00.000Z", "The beginning"),
            message("m2", "2022-06-01T10:00:00.000Z", "The middle"),
            message("m3", "2026-08-01T11:00:00.000Z", "The newest")
        ]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);

        // One message a page, so the room can only be assembled by walking back three times.
        const room = ofType(platform, "rocketchat-channel")[0]!;
        await platform.client.updateContainer(server.id, {
            config: { url: "http://chat.test", username: "anna", recent: 1 }
        });

        const report = await mirror.importRoom(server.id, room.id, { depth: "full" });

        expect(report.added).toBe(3);
        expect(report.reachedStart).toBe(true);
        // Fetched newest first, walking backwards — the cursor is the oldest `at` of the page before.
        expect(before).toEqual(["2026-08-01T11:00:00.000Z", "2022-06-01T10:00:00.000Z", "2019-01-01T09:00:00.000Z"]);
        // Written oldest first, which is what the tree order now *is*.
        expect(ofType(platform, "rocketchat-message").map((child) => child.title)).toEqual([
            "The beginning",
            "The middle",
            "The newest"
        ]);
    });

    it("drops what it had before it writes, so a second import does not double the room", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Morning"),
            message("m2", "2026-08-01T10:01:00.000Z", "Coffee?")
        ]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;

        await mirror.importRoom(server.id, room.id, { depth: "window" });
        const first = ofType(platform, "rocketchat-message").map((child) => child.id);
        expect(first).toHaveLength(2);

        await mirror.importRoom(server.id, room.id, { depth: "window" });
        const second = ofType(platform, "rocketchat-message");
        expect(second).toHaveLength(2);
        // New containers, not the old ones updated in place: the old ones were discarded.
        expect(second.map((child) => child.id)).not.toEqual(first);
    });

    it("leaves the room alone when the fetching is cancelled", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Morning"),
            message("m2", "2026-08-01T10:01:00.000Z", "Coffee?")
        ]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;
        await mirror.importRoom(server.id, room.id, { depth: "window" });
        const before = ofType(platform, "rocketchat-message").map((child) => child.id);

        // Collecting happens before discarding, which is what makes this safe rather than lossy.
        const report = await mirror.importRoom(server.id, room.id, {
            depth: "full",
            job: { cancelled: true, pace: async () => undefined, progress: () => undefined }
        });

        expect(report.cancelled).toBe(true);
        expect(report.added).toBe(0);
        expect(ofType(platform, "rocketchat-message").map((child) => child.id)).toEqual(before);
    });

    it("says a room has no more past when its first page comes back short", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "The only thing said here")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);

        expect((await open(platform, mirror, server)).reachedStart).toBe(true);
    });

    /**
     * ADR 0069. A 429 in one room used to end the pass there, so every room listed after it kept the
     * `lastAt` it had — and the rail, which sorts by it, stayed wrong for as long as the limit bit.
     */
    it("reads the rest of the rooms, and moves every room's last message, when one room refuses", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const busy: ChatRoom = { ...GENERAL, id: "BUSY", name: "busy" };
        const quiet: ChatRoom = { ...GENERAL, id: "QUIET", name: "quiet" };
        const fake = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")], [busy, quiet]);
        const readRooms: string[] = [];
        const source: ChatSource = {
            ...fake.source,
            fetchSince: async (room, limit, since) => {
                if (since && room.id === "BUSY") {
                    throw new Error("RocketChat answered 429 for chat.syncMessages");
                }
                if (since) {
                    readRooms.push(room.id);
                }
                return fake.source.fetchSince(room, limit, since);
            }
        };
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server, "busy");
        await open(platform, mirror, server, "quiet");

        busy.lastAt = "2026-08-02T09:00:00.000Z";
        quiet.lastAt = "2026-08-02T10:00:00.000Z";
        await expect(mirror.syncServer(server.id)).resolves.toBeUndefined();

        expect(readRooms).toEqual(["QUIET"]);
        const lastAt = (title: string) =>
            (ofType(platform, "rocketchat-channel").find((room) => room.title === title)!.config as { lastAt?: string })
                .lastAt;
        expect(lastAt("busy")).toBe("2026-08-02T09:00:00.000Z");
        expect(lastAt("quiet")).toBe("2026-08-02T10:00:00.000Z");
    });

    it("does not ask a room what changed while its last message has not moved", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const room: ChatRoom = { ...GENERAL };
        const { source, asked } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")], [room]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        await mirror.syncServer(server.id);
        await mirror.syncServer(server.id);
        expect(asked).toEqual([undefined, "2026-08-01T10:00:00.000Z"]);

        room.lastAt = "2026-08-01T11:00:00.000Z";
        await mirror.syncServer(server.id);
        expect(asked).toEqual([undefined, "2026-08-01T10:00:00.000Z", "2026-08-01T10:00:00.000Z"]);
    });

    it("fetches the newest page of every room nobody has opened, newest room first, when asked to", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const older: ChatRoom = { ...GENERAL, id: "OLDER", name: "older", lastAt: "2026-08-01T08:00:00.000Z" };
        const newer: ChatRoom = { ...GENERAL, id: "NEWER", name: "newer", lastAt: "2026-08-01T12:00:00.000Z" };
        const fake = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")], [older, newer]);
        const order: string[] = [];
        const source: ChatSource = {
            ...fake.source,
            fetchSince: async (room, limit, since) => {
                if (!since) {
                    order.push(room.id);
                }
                return fake.source.fetchSince(room, limit, since);
            }
        };
        const mirror = new ChatMirror({
            client: platform.client,
            logger: silent,
            connect: () => source,
            firstPages: true
        });

        await mirror.syncServer(server.id);
        // A second pass while the first pages are still queued must not queue them again.
        await mirror.syncServer(server.id);
        await mirror.idle(server.id);

        expect(order).toEqual(["NEWER", "OLDER"]);
        for (const room of ofType(platform, "rocketchat-channel")) {
            expect((room.config as { lastSync?: string }).lastSync).toBe("2026-08-01T10:00:00.000Z");
        }
        expect(ofType(platform, "rocketchat-message")).toHaveLength(2);
    });
});

/**
 * Which rooms an upstream search asks (ADR 0062).
 *
 * The interesting half of searching a chat server, because RocketChat has no search that spans rooms:
 * the answer is only as good as the eight rooms this picks, and picking badly is indistinguishable
 * from the server having nothing.
 */
describe("choosing the rooms an upstream search asks", () => {
    const room = (id: string, lastAt: string | undefined, extra: Partial<ChatRoom> = {}): ChatRoom => ({
        id,
        name: id,
        kind: "c",
        parentRoomId: undefined,
        topic: "",
        unread: 0,
        lastAt,
        ...extra
    });

    it("asks the rooms that are alive, newest first", () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const rooms = [
            room("quiet", "2026-01-01T00:00:00.000Z"),
            room("busy", "2026-08-24T00:00:00.000Z"),
            room("middling", "2026-06-01T00:00:00.000Z")
        ];

        expect(roomsToSearch(server, "rocketchat-server", rooms).map((entry) => entry.id)).toEqual([
            "busy",
            "middling",
            "quiet"
        ]);
    });

    it("stops at the bound, however many rooms the account is in", () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const rooms = Array.from({ length: 30 }, (_, index) =>
            room(`r${index}`, `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`)
        );

        const asked = roomsToSearch(server, "rocketchat-server", rooms);

        // Twelve requests to somebody else's server per search, not thirty — and the twelve are the
        // twelve most recent, which is what makes the bound worth having rather than merely cheap.
        expect(asked).toHaveLength(maxSearchRooms);
        expect(asked[0]!.id).toBe("r29");
    });

    it("searches only its own rooms when it is a section", () => {
        const platform = fakePlatform();
        const section = platform.make({
            type: "rocketchat-group",
            title: "Direct messages",
            config: { group: "direct" }
        });
        const rooms = [
            room("general", "2026-08-24T00:00:00.000Z"),
            room("nik", "2026-08-01T00:00:00.000Z", { kind: "d" })
        ];

        // `Ctrl+F` in Direct messages is a question about the people, not about the channels — even
        // though a channel is the room something was most recently said in.
        expect(roomsToSearch(section, "rocketchat-group", rooms).map((entry) => entry.id)).toEqual(["nik"]);
    });

    it("searches one room from its own container, not from the listing", () => {
        const platform = fakePlatform();
        const channel = platform.make({
            type: "rocketchat-channel",
            title: "closed",
            config: { channelId: "CLOSED", kind: "p" }
        });

        // A conversation the account has closed is not in the listing at all, and is still a room
        // somebody has open in a tab and is typing into the search box of.
        expect(roomsToSearch(channel, "rocketchat-channel", []).map((entry) => entry.id)).toEqual(["CLOSED"]);
    });

    /**
     * Security review 2026-12-14, H3: from a message, a draft or a person this searched the owner's
     * twelve most recent rooms — direct messages included — on the owner's credential, though the
     * platform had checked the caller's permission on that one row and nothing else.
     */
    it("refuses anything but the server, a section or a room", () => {
        const platform = fakePlatform();
        const rooms = [room("general", "2026-08-24T00:00:00.000Z"), room("nik", "2026-08-01T00:00:00.000Z")];
        for (const type of ["rocketchat-message", "rocketchat-draft", "rocketchat-people", "rocketchat-user"]) {
            const container = platform.make({ type, title: "x", config: { channelId: "general" } });
            expect(() => roomsToSearch(container, type, rooms)).toThrow(/only be searched/);
            expect(() => scopeOf(container)).toThrow(/only be searched/);
        }
        // A section that does not say which one it is would otherwise be read as the whole server.
        const nameless = platform.make({ type: "rocketchat-group", title: "?", config: {} });
        expect(() => roomsToSearch(nameless, "rocketchat-group", rooms)).toThrow(/no group/);
    });
});

/**
 * Mirror-on-demand: one message, because somebody clicked it in a search (ADR 0062).
 *
 * The other half of "a mirror can be asked what it has not fetched". The search itself is somebody
 * else's server answering, which is not this mirror's business; what is tested here is what happens
 * to the tree when a hit is clicked — including the thing that is easy to get wrong, which is what a
 * message from three years ago does to a room's idea of how far back it has read.
 */
describe("mirroring one message on demand", () => {
    it("files a message that no pass had reached, in the room it was said in", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("old", "2023-01-04T09:00:00.000Z", "The rollback took eleven minutes"),
            message("m2", "2026-08-01T10:00:00.000Z", "Morning")
        ]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await platform.client.updateContainer(server.id, {
            config: { url: "http://chat.test", username: "anna", recent: 1 }
        });
        await open(platform, mirror, server);
        const room = ofType(platform, "rocketchat-channel")[0]!;
        // What the mirror holds is the recent window; the 2023 message is upstream and nowhere else.
        expect(ofType(platform, "rocketchat-message").map((entry) => entry.title)).toEqual(["Morning"]);

        const id = await mirror.storeOne(server.id, "GENERAL", "old", {});

        expect(id).toBeDefined();
        const stored = platform.containers.get(id!)!;
        expect(stored.parentId).toBe(room.id);
        expect(stored.title).toBe("The rollback took eleven minutes");
        // The body too, through the same writer as everything else — a row with no text would be a
        // search result that opens onto nothing.
        expect(platform.content.get(id!)).toBe("The rollback took eleven minutes");
    });

    it("resolves to the container that already exists rather than making a second one", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const first = await mirror.storeOne(server.id, "GENERAL", "m1", {});
        const second = await mirror.storeOne(server.id, "GENERAL", "m1", {});

        expect(first).toBe(second);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(1);
    });

    it("answers with nothing when the server no longer has the message", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);

        // Deleted between the search and the click. Nothing is written, and the platform turns the
        // absence into "no longer available on the server it came from".
        expect(await mirror.storeOne(server.id, "GENERAL", "gone", {})).toBeUndefined();
        expect(ofType(platform, "rocketchat-message")).toHaveLength(0);
    });

    it("makes the room when no listing pass has reached it yet", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        // No `syncServer`: nothing about this account has been mirrored at all, which is what a hit
        // clicked seconds after the account was added looks like.

        const id = await mirror.storeOne(server.id, "GENERAL", "m1", {});

        expect(id).toBeDefined();
        const room = ofType(platform, "rocketchat-channel")[0]!;
        expect(room.title).toBe("general");
        expect(platform.containers.get(id!)!.parentId).toBe(room.id);
        // In its section, like any other room — a hit must not create a shape a pass would not.
        expect(ofType(platform, "rocketchat-group")[0]!.title).toBe("Channels");
    });

    /**
     * Security review 2026-12-14, H3: the locator is the caller's. A grantee on one room sent a hit
     * from another room of the owner's with this room's id, and the message was filed here.
     */
    it("files nothing outside the room or section it was asked from", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const direct: ChatRoom = { ...GENERAL, id: "NIK", name: "nik", kind: "d" };
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")], [GENERAL, direct]);
        const mirror = mirrorFor(platform, source);

        // Before any pass, so the room comes from the listing; then after one, from the tree.
        await expect(mirror.storeOne(server.id, "NIK", "m1", { group: "channels" })).rejects.toThrow(/searched from/);
        expect(ofType(platform, "rocketchat-channel")).toHaveLength(0);
        await mirror.syncServer(server.id);
        const filed = ofType(platform, "rocketchat-message").length;
        await expect(mirror.storeOne(server.id, "NIK", "m1", { roomId: "GENERAL" })).rejects.toThrow(/searched from/);
        await expect(mirror.storeOne(server.id, "NIK", "m1", { group: "channels" })).rejects.toThrow(/searched from/);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(filed);
    });

    it("asks the server for the message in the room it is to be filed in, and nowhere else", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const asked: (string | undefined)[] = [];
        // A server whose message `m1` is in some other room: `chat.getMessage` carries its `rid`.
        const elsewhere: ChatSource = {
            ...source,
            fetchMessage: async (id, roomId) => {
                asked.push(roomId);
                return roomId === "OTHER" ? source.fetchMessage(id) : undefined;
            }
        };
        // No pass first: the message is upstream only, so the click is what fetches it.
        const mirror = mirrorFor(platform, elsewhere);

        expect(await mirror.storeOne(server.id, "GENERAL", "m1", { roomId: "GENERAL" })).toBeUndefined();
        expect(asked).toEqual(["GENERAL"]);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(0);
    });

    it("does not steer an import", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, before } = fakeSource([
            message("ancient", "2023-01-04T09:00:00.000Z", "The rollback took eleven minutes"),
            message("m1", "2026-08-01T09:00:00.000Z", "Oldest"),
            message("m2", "2026-08-01T10:00:00.000Z", "Newer")
        ]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;
        await platform.client.updateContainer(server.id, {
            config: { url: "http://chat.test", username: "anna", recent: 1 }
        });

        // A hit from 2023, clicked. It lands in the room like any other message (ADR 0062).
        await mirror.storeOne(server.id, "GENERAL", "ancient", {});
        expect(ofType(platform, "rocketchat-message")).toHaveLength(1);

        await mirror.importRoom(server.id, room.id, { depth: "window" });

        /*
         * **The newest page, not the page above 2023.** This used to be a hazard worth a guard: the
         * backfill took its cursor from the oldest message *stored*, so one click on a three-year-old
         * search hit moved it past everything in between and scrolling up silently skipped three
         * years of the room. An import has no cursor to poison — it walks back from the newest page
         * every time — so the guard is gone along with the thing it guarded.
         */
        expect(before).toEqual([]);
        expect(ofType(platform, "rocketchat-message").map((entry) => entry.title)).toEqual(["Newer"]);
    });
});

/**
 * Fetching a room in full: the one exception to a mirror never having a sync-all path (ADR 0023).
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

        const report = await mirror.importRoom(server.id, room.id, { depth: "full" });

        expect(report).toEqual({ added: 120, reachedStart: true, cancelled: false });
        expect(ofType(platform, "rocketchat-message")).toHaveLength(120);
        // Fifty a page, upwards, which is exactly what scrolling does: 120 messages is two full pages
        // and a short one, and the short one is what ends it.
        expect(before).toHaveLength(2);
    });

    it("says how far it has got, reading and then writing (ADR 0179)", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource(longRoom(120));
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;

        const seen: ImportProgress[] = [];
        await mirror.importRoom(server.id, room.id, {
            depth: "full",
            job: fakeJob(),
            progress: (state) => seen.push(state)
        });

        const reading = seen.filter((state) => state.phase === "reading");
        expect(reading.map((state) => state.read)).toEqual([50, 100, 120]);
        const writing = seen.filter((state) => state.phase === "writing");
        expect(writing[0]).toEqual({ phase: "writing", read: 120, written: 0, total: 120 });
        expect(writing.at(-1)).toEqual({ phase: "writing", read: 120, written: 120, total: 120 });
    });

    it("stops when it is told to, and leaves the room as it found it", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource(longRoom(120));
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const room = ofType(platform, "rocketchat-channel")[0]!;

        const stopped = await mirror.importRoom(server.id, room.id, { depth: "full", job: fakeJob(50) });
        // Nothing written and nothing dropped: an import collects before it discards, so stopping it
        // costs the fetching that was done and nothing that was already in the room. It does not
        // resume either — there is no half-imported state for a second run to carry on from.
        expect(stopped).toMatchObject({ added: 0, cancelled: true });
        expect(ofType(platform, "rocketchat-message")).toHaveLength(0);

        const resumed = await mirror.importRoom(server.id, room.id, { depth: "full" });
        expect(resumed).toMatchObject({ added: 120, reachedStart: true, cancelled: false });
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

        const report = await mirror.importRoom(server.id, room.id, { depth: "full" });

        expect(report.cancelled).toBe(false);
        expect(ofType(platform, "rocketchat-message")).toHaveLength(50);
        // Bounded, and small: it walked up through the notices and stopped when a page taught it
        // nothing new, rather than repeating one request until somebody looked at the logs.
        expect(before.length).toBeLessThan(6);
    });
    it("reads one room on a realtime event, and does not list the server to do it", async () => {
        // What ADR 0069 buys, measured: a pass is a listing plus a request per room, and being told
        // which room changed makes it one request against the mark that room already carries.
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked, listings } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const before = listings();

        await mirror.syncOneRoom(server.id, "GENERAL");

        expect(listings()).toBe(before);
        // The mark it came in with is the one the room already had, not "everything".
        expect(asked.at(-1)).toBeTruthy();
    });

    it("stores a message that arrived over the socket exactly as a polled one", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning")];
        const { source } = fakeSource(messages);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        messages.push(message("m2", "2026-08-01T10:05:00.000Z", "Just said this"));
        await mirror.syncOneRoom(server.id, "GENERAL");

        expect(ofType(platform, "rocketchat-message").map((entry) => entry.title)).toEqual([
            "Morning",
            "Just said this"
        ]);
        expect([...platform.content.values()]).toContain("Just said this");
    });

    /**
     * ADR 0069: a message frame carries the message, so the mirror writes it without asking RocketChat
     * for it — and leaves the room's mark alone, because a socket cannot promise it saw everything.
     */
    it("writes a message the socket carried without asking RocketChat, and leaves the mark", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning")];
        const { source, asked } = fakeSource(messages);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const room = ofType(platform, "rocketchat-channel")[0]!;
        const mark = (room.config as { lastSync?: string }).lastSync;
        const readsBefore = asked.length;

        const said = message("m2", "2099-08-01T10:05:00.000Z", "Straight off the socket", { username: "ben" });
        await mirror.applyMessages(server.id, "GENERAL", [said]);

        const stored = ofType(platform, "rocketchat-message");
        expect(stored.map((entry) => entry.title)).toEqual(["Morning", "Straight off the socket"]);
        expect(platform.content.get(stored[1]!.id)).toBe("Straight off the socket");
        expect(asked.length).toBe(readsBefore);
        const after = platform.containers.get(room.id)!;
        expect((after.config as { lastSync?: string }).lastSync).toBe(mark);
        // The rail's order moves with it, as it did when the frame only named the room.
        expect((after.config as { lastAt?: string }).lastAt).toBe("2099-08-01T10:05:00.000Z");
        // News, like a message a read found: said by somebody else, after the mark.
        expect(platform.triggers.map((entry) => entry.payload.text)).toEqual(["Straight off the socket"]);

        // And the next read finds it already here: nothing written twice, nothing announced twice.
        messages.push(said);
        await mirror.syncOneRoom(server.id, "GENERAL");
        expect(ofType(platform, "rocketchat-message")).toHaveLength(2);
        expect(platform.triggers).toHaveLength(1);
    });

    it("writes a burst that waited for the room's turn once, each message as its last frame said", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const listed = platform.listings.length;

        const first = message("m2", "2099-08-01T10:05:00.000Z", "One");
        const reacted = { ...first, reactions: [{ emoji: ":+1:", usernames: ["ben"] }] };
        await Promise.all([
            mirror.applyMessages(server.id, "GENERAL", [first]),
            mirror.applyMessages(server.id, "GENERAL", [message("m3", "2099-08-01T10:05:01.000Z", "Two")]),
            mirror.applyMessages(server.id, "GENERAL", [reacted])
        ]);

        const stored = ofType(platform, "rocketchat-message");
        expect(stored.map((entry) => entry.title)).toEqual(["Morning", "One", "Two"]);
        expect((stored[1]!.config as { reactions?: unknown }).reactions).toEqual([
            { emoji: ":+1:", usernames: ["ben"] }
        ]);
        // One look at what the room holds for all three, not one each.
        const roomId = ofType(platform, "rocketchat-channel")[0]!.id;
        expect(platform.listings.slice(listed).filter((id) => id === roomId)).toHaveLength(1);
    });

    it("finds the room an event is about without walking the server every time", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        // The walk lists every section's rooms; nothing else reads the Channels section.
        const section = ofType(platform, "rocketchat-group")[0]!.id;
        await mirror.applyMessages(server.id, "GENERAL", [message("m2", "2099-08-01T10:05:00.000Z", "One")]);
        const walked = platform.listings.filter((id) => id === section).length;
        await mirror.applyMessages(server.id, "GENERAL", [message("m3", "2099-08-01T10:06:00.000Z", "Two")]);
        await mirror.syncOneRoom(server.id, "GENERAL", {}, { read: false });

        expect(platform.listings.filter((id) => id === section).length).toBe(walked);
        expect(ofType(platform, "rocketchat-message").map((entry) => entry.title)).toEqual(["Morning", "One", "Two"]);
    });

    it("writes what a room frame said without reading the room when a message frame explained it", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const reads = asked.length;

        await mirror.syncOneRoom(server.id, "GENERAL", { unread: 4 }, { read: false });

        expect(asked.length).toBe(reads);
        const room = ofType(platform, "rocketchat-channel")[0]!;
        expect((room.config as { unread?: number }).unread).toBe(4);
    });

    /**
     * An open room marks itself read whenever its count moves, and telling RocketChat so can take a
     * minute once its limiter has spent the endpoint. The count used to be zeroed on the room as it was
     * read *before* that call, which put back the time and preview of every message that arrived during
     * it: the conversation showed the message, and the rail's row went on saying the one before.
     */
    it("keeps the row of a message that arrived while the room was being marked read", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, read } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        await mirror.syncOneRoom(server.id, "GENERAL", { unread: 2 }, { read: false });
        const room = ofType(platform, "rocketchat-channel")[0]!;

        const upstream = gate();
        const markRead = source.markRead;
        source.markRead = async (roomId) => {
            await upstream.opened;
            return markRead(roomId);
        };
        const reading = mirror.markRead(server, room.id, "GENERAL");
        await new Promise((resolve) => setTimeout(resolve, 10));
        const said = message("m2", "2099-08-01T10:05:00.000Z", "Said while it was being read", { authorName: "Ben" });
        await mirror.applyMessages(server.id, "GENERAL", [said]);
        upstream.open();
        await reading;

        expect(read).toEqual(["GENERAL"]);
        const config = platform.containers.get(room.id)!.config as Record<string, unknown>;
        expect(config.unread).toBe(0);
        expect(config.lastAt).toBe("2099-08-01T10:05:00.000Z");
        expect(config.lastText).toBe("Said while it was being read");
        expect(config.lastBy).toBe("Ben");
    });

    it("stores what the account said and reacted itself, and announces only other people", async () => {
        // A message you wrote — here or in any other RocketChat client — is not news to you, and a
        // workflow that notifies on new messages must not tell you about your own.
        const platform = fakePlatform();
        const server = serverIn(platform);
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning", { username: "ben" })];
        const { source } = fakeSource(messages);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        messages.push(
            message("m2", "2026-08-01T10:05:00.000Z", "Mine"),
            message("m3", "2026-08-01T10:06:00.000Z", "Ben's", { username: "ben" })
        );
        messages[0] = message("m1", "2026-08-01T10:00:00.000Z", "Morning", {
            username: "ben",
            updatedAt: "2026-08-01T10:07:00.000Z",
            reactions: [{ emoji: ":+1:", usernames: ["anna", "chris"] }]
        });
        await mirror.syncOneRoom(server.id, "GENERAL");

        expect(ofType(platform, "rocketchat-message").map((entry) => entry.title)).toEqual([
            "Morning",
            "Mine",
            "Ben's"
        ]);
        // `direct` rides on both of them, and a channel is where it is false (ADR 0057).
        expect(platform.triggers.map((entry) => [entry.triggerId, entry.payload.from, entry.payload.direct])).toEqual([
            ["rocketchat.reaction", "chris", false],
            ["rocketchat.message", "ben", false]
        ]);
        // The shortcode for a filter to match, the character for a notification to show.
        expect(platform.triggers[0]!.payload).toMatchObject({ emoji: ":+1:", char: "👍", text: "Morning" });
    });

    it("neither stores nor announces an old message a rename touched, nor announces an edited one", async () => {
        // Somebody changing their display name rewrites every message they ever wrote, and
        // `chat.syncMessages` hands all of them back — including ones outside the stored window.
        const platform = fakePlatform();
        const server = serverIn(platform);
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning", { username: "ben" })];
        const { source } = fakeSource(messages);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        messages.push(
            message("m0", "2026-07-01T09:00:00.000Z", "@anna an old question", {
                username: "ben",
                authorName: "Ben Falk",
                updatedAt: "2026-08-01T10:30:00.000Z"
            }),
            message("m2", "2026-08-01T10:20:00.000Z", "Said and corrected", {
                username: "ben",
                updatedAt: "2026-08-01T10:25:00.000Z",
                editedAt: "2026-08-01T10:25:00.000Z"
            }),
            message("m3", "2026-08-01T10:21:00.000Z", "Actually new", { username: "ben" })
        );
        await mirror.syncOneRoom(server.id, "GENERAL");

        // Not stored either: written now it would be appended, and tree order is the transcript's order
        // (ADR 0069) — the renamed person's message from July drawn as the newest thing in the room.
        expect(ofType(platform, "rocketchat-message").map((entry) => entry.title)).toEqual([
            "Morning",
            "Said and corrected",
            "Actually new"
        ]);
        expect(platform.triggers.map((entry) => entry.payload.text)).toEqual(["Actually new"]);
    });

    /**
     * ADR 0057: the one fact a notification about a chat message is built wrong without.
     *
     * A graph asked "is there one other person here" could previously only guess — by reading the
     * path of the message it was handed and looking for a folder called "Direct messages", which is a
     * folder a person may rename. Both names are here for the same reason: in a one-to-one the room
     * is named after the other person's *display* name and the sender arrives as their *handle*, so a
     * title concatenated out of `from` and `channel` reads `ben in Ben Falk`.
     */
    it("says a one-to-one is one, and names the sender by handle and by profile", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const direct: ChatRoom = {
            id: "D1",
            name: "Ben Falk",
            kind: "d",
            parentRoomId: undefined,
            topic: "",
            unread: 0,
            lastAt: "2026-08-01T10:00:00.000Z"
        };
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning", { username: "ben" })];
        const { source } = fakeSource(messages, [direct]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server, "Ben Falk");

        messages.push(
            message("m2", "2026-08-01T10:05:00.000Z", "Just us two", {
                username: "ben",
                authorName: "Ben Falk"
            })
        );
        await mirror.syncOneRoom(server.id, "D1");

        expect(platform.triggers.map((entry) => entry.payload)).toEqual([
            {
                channel: "Ben Falk",
                from: "ben",
                fromName: "Ben Falk",
                text: "Just us two",
                markdown: "Just us two",
                direct: true,
                sentAt: "2026-08-01T10:05:00.000Z"
            }
        ]);
    });

    it("writes the unread count an event carried, for a room nobody has opened", async () => {
        // The one fact realtime writes without asking upstream, and the one kind of room that has
        // nothing else to learn: an unopened room is not fetched, however the
        // news arrives.
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);

        await mirror.syncOneRoom(server.id, "GENERAL", { unread: 3 });

        const room = ofType(platform, "rocketchat-channel")[0]!;
        expect((room.config as { unread?: number }).unread).toBe(3);
        expect(asked).toEqual([]);
    });

    it("leaves the unread count alone when the event repeats it", async () => {
        // This is a container the service listens to. An update per event for a number that has not
        // moved is a mirror triggering itself, which is the loop the wiki mirror was caught in.
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);

        await mirror.syncOneRoom(server.id, "GENERAL", { unread: 2 });
        const after = platform.written.length;
        await mirror.syncOneRoom(server.id, "GENERAL", { unread: 2 });

        expect(platform.written.length).toBe(after);
    });

    it("falls back to a whole pass for a room it has no container for", async () => {
        // Which section it belongs under, what it is called and whether it is a discussion are things
        // only a listing knows — so the one event that costs a pass is a room arriving.
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, listings } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Morning")]);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        const before = listings();

        await mirror.syncOneRoom(server.id, "SOMEWHERE-ELSE");

        expect(listings()).toBe(before + 1);
    });
});

/**
 * A message sent from Note shows what was written, not what RocketChat was sent (ADR 0025).
 *
 * The service does the adopting — it writes `written`, `sent` and `alsoMessageIds` onto the container
 * the mirror made, moves the draft's table under it and removes the pictures — and these tests start
 * from a room in that state. What they check is the mirror's half: that nothing it does afterwards
 * puts the translation back.
 */
describe("a message written in Note", () => {
    const table = "Numbers\n\n!embed[t-1]{mode=embed}";

    async function adopted() {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const text = message("m1", "2026-08-01T10:00:00.000Z", "Numbers", {
            username: "anna",
            file: { id: "f1", name: "Numbers.png", contentType: "image/png" }
        });
        const upload = message("m2", "2026-08-01T10:00:01.000Z", "", {
            file: { id: "f2", name: "Numbers 2.png", contentType: "image/png" }
        });
        // A room of its own: a pass only asks a room what changed once its last message moves, so each
        // test moves it, and the shared `GENERAL` must not carry that into the tests after these.
        const listed: ChatRoom = { ...GENERAL };
        const fake = fakeSource([text, upload], [listed]);
        const mirror = mirrorFor(platform, fake.source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        // What `adopt` in `service/sending.ts` leaves behind.
        const room = ofType(platform, "rocketchat-channel")[0]!;
        const messages = ofType(platform, "rocketchat-message");
        const primary = messages.find((entry) => (entry.config as { messageId: string }).messageId === "m1")!;
        const second = messages.find((entry) => (entry.config as { messageId: string }).messageId === "m2")!;
        for (const file of ofType(platform, "file")) {
            platform.containers.delete(file.id);
        }
        platform.containers.delete(second.id);
        platform.make({ type: "table", parentId: primary.id, title: "Numbers" });
        platform.content.set(primary.id, table);
        await platform.client.updateContainer(primary.id, {
            config: {
                ...(primary.config as Record<string, unknown>),
                hasFile: false,
                written: table,
                sent: "Numbers",
                alsoMessageIds: ["m2"]
            }
        });
        return { platform, server, mirror, room, listed, primary, text, upload };
    }

    it("keeps the written words when a later pass finds the message touched", async () => {
        const { platform, server, mirror, listed, primary, text, upload } = await adopted();
        text.reactions = [{ emoji: ":tada:", usernames: ["ben"] }];
        text.updatedAt = "2026-08-01T11:00:00.000Z";
        upload.updatedAt = "2026-08-01T11:00:00.000Z";
        listed.lastAt = "2026-08-01T11:00:00.000Z";
        await mirror.syncServer(server.id);

        const stored = platform.containers.get(primary.id)!;
        const config = stored.config as Record<string, unknown>;
        expect(config.written).toBe(table);
        expect(config.hasFile).toBe(false);
        expect(config.reactions).toEqual([{ emoji: ":tada:", usernames: ["ben"] }]);
        expect(platform.content.get(primary.id)).toBe(table);
        // The upload it absorbed stays absorbed: no second message, no picture.
        expect(ofType(platform, "rocketchat-message")).toHaveLength(1);
        expect(ofType(platform, "file")).toHaveLength(0);
    });

    it("keeps them through an edit made from Note, and gives them up to one made anywhere else", async () => {
        const { platform, server, mirror, listed, primary, text } = await adopted();
        // From Note: the service wrote the new words and what it sent before the read-back.
        const corrected = "Numbers, corrected\n\n!embed[t-1]{mode=embed}";
        platform.content.set(primary.id, corrected);
        await platform.client.updateContainer(primary.id, {
            config: {
                ...(platform.containers.get(primary.id)!.config as Record<string, unknown>),
                written: corrected,
                sent: "Numbers, corrected"
            }
        });
        text.markdown = "Numbers, corrected";
        text.editedAt = "2026-08-01T11:00:00.000Z";
        text.updatedAt = text.editedAt;
        listed.lastAt = text.editedAt;
        await mirror.syncServer(server.id);
        expect((platform.containers.get(primary.id)!.config as Record<string, unknown>).written).toBe(corrected);
        expect(platform.content.get(primary.id)).toBe(corrected);

        // From RocketChat's own client: the words there are the words now.
        text.markdown = "Rewritten in the other client";
        text.editedAt = "2026-08-01T12:00:00.000Z";
        text.updatedAt = text.editedAt;
        listed.lastAt = text.editedAt;
        await mirror.syncServer(server.id);
        expect((platform.containers.get(primary.id)!.config as Record<string, unknown>).written).toBeUndefined();
        expect(platform.content.get(primary.id)).toBe("Rewritten in the other client");
    });

    it("carries the written message and its table across an import that rewrites the room", async () => {
        const { platform, server, mirror, room } = await adopted();
        await mirror.importRoom(server.id, room.id, { depth: "window" });

        const messages = ofType(platform, "rocketchat-message");
        expect(messages).toHaveLength(1);
        const rewritten = messages[0]!;
        const config = rewritten.config as Record<string, unknown>;
        expect(config.written).toBe(table);
        expect(config.alsoMessageIds).toEqual(["m2"]);
        expect(platform.content.get(rewritten.id)).toBe(table);
        expect(ofType(platform, "table").map((entry) => entry.parentId)).toEqual([rewritten.id]);
        expect(ofType(platform, "file")).toHaveLength(0);
    });

    /**
     * A file in a written message — a picture dropped into it — failed the whole import: the
     * children were set aside **in the room**, which may hold only messages and drafts, and the
     * platform refused the file (2026-11-06, a DM's "Import the whole history").
     */
    it("carries a file in a written message across an import, without putting it in the room", async () => {
        const { platform, server, mirror, room, primary } = await adopted();
        platform.make({ type: "file", parentId: primary.id, title: "photo.png" });
        const moves: string[] = [];
        const move = platform.client.moveContainer.bind(platform.client);
        platform.client.moveContainer = async (id: string, request: { parentId: string | null }) => {
            const child = platform.containers.get(id)!;
            const into = request.parentId ? platform.containers.get(request.parentId)! : undefined;
            if (into?.type === "rocketchat-channel" && child.type !== "rocketchat-message") {
                throw new Error(`A ${child.type} cannot be put inside a channel`);
            }
            moves.push(`${child.type}→${into?.type}`);
            return move(id, request);
        };

        await mirror.importRoom(server.id, room.id, { depth: "window" });

        const rewritten = ofType(platform, "rocketchat-message")[0]!;
        expect(ofType(platform, "file").map((entry) => entry.parentId)).toEqual([rewritten.id]);
        expect(ofType(platform, "table").map((entry) => entry.parentId)).toEqual([rewritten.id]);
        expect(moves).toContain("file→rocketchat-draft");
        // The holder is gone once everything is back.
        expect(ofType(platform, "rocketchat-draft")).toEqual([]);
    });

    it("finishes putting back what an import that stopped halfway set aside", async () => {
        const { platform, server, mirror, room, primary } = await adopted();
        const table = ofType(platform, "table")[0]!;
        // What a stopped import leaves: the message gone, its table in the holder, the map on it.
        const config = platform.containers.get(primary.id)!.config as Record<string, unknown>;
        const holder = platform.make({
            type: "rocketchat-draft",
            parentId: room.id,
            title: "Set aside while importing",
            config: {
                threadId: "",
                draft: true,
                sending: { at: "2026-11-06T20:00:00.000Z", adoptedAs: "import-aside" },
                aside: {
                    m1: { text: config.written, sent: config.sent, alsoMessageIds: ["m2"], children: [table.id] }
                }
            }
        });
        await platform.client.moveContainer(table.id, { parentId: holder.id });
        platform.containers.delete(primary.id);

        await mirror.importRoom(server.id, room.id, { depth: "window" });

        const rewritten = ofType(platform, "rocketchat-message")[0]!;
        expect((rewritten.config as Record<string, unknown>).written).toBe(config.written);
        expect(ofType(platform, "table").map((entry) => entry.parentId)).toEqual([rewritten.id]);
        expect(ofType(platform, "rocketchat-draft")).toEqual([]);
    });
});

/** A promise a test opens when it chooses: what holds a piece of work at the moment under test. */
function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
}

/** Waits until `check` holds, or fails the test with `what` — never an unbounded loop. */
async function until(check: () => boolean, what: string): Promise<void> {
    for (let turn = 0; turn < 200; turn += 1) {
        if (check()) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for ${what}`);
}

const titles = (platform: ReturnType<typeof fakePlatform>, parentId?: string): string[] =>
    ofType(platform, "rocketchat-message")
        .filter((entry) => !parentId || entry.parentId === parentId)
        .map((entry) => entry.title);

/**
 * ADR 0069: messages arrived minutes late because a socket's event queued behind slow work for the
 * same account. Each test holds one kind of slow work still with a gate, delivers a message over the
 * "socket", and checks it is stored before the gate opens.
 */
describe("what an incoming message waits behind", () => {
    it("is not held by a pass asking about every person", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning")];
        const { source } = fakeSource(messages);
        const mirror = mirrorFor(platform, source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const people = gate();
        let asking = false;
        const asked = source.fetchUsers;
        source.fetchUsers = async (usernames) => {
            asking = true;
            await people.opened;
            return asked(usernames);
        };
        const pass = mirror.syncServer(server.id);
        // Said once the pass has read the room, so only the event can bring it in.
        await until(() => asking, "the pass to reach the people");
        messages.push(message("m2", "2026-08-01T10:05:00.000Z", "Just said this"));
        void mirror.syncOneRoom(server.id, "GENERAL");

        await until(() => titles(platform).includes("Just said this"), "the message while people are asked about");
        people.open();
        await pass;
        await mirror.idle(server.id);
    });

    it("goes ahead of the rooms a pass has still to read", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const rooms: ChatRoom[] = ["A", "B", "GENERAL"].map((id) => ({ ...GENERAL, id, name: id.toLowerCase() }));
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning")];
        const fake = fakeSource(messages, rooms);
        const mirror = mirrorFor(platform, fake.source);
        await mirror.syncServer(server.id);
        for (const room of rooms) {
            await open(platform, mirror, server, room.name);
        }

        const read: string[] = [];
        const first = gate();
        const fetchSince = fake.source.fetchSince;
        fake.source.fetchSince = async (room, limit, since) => {
            read.push(room.id);
            if (room.id === "A") {
                await first.opened;
            }
            return fetchSince(room, limit, since);
        };
        const pass = mirror.syncServer(server.id);
        await until(() => read.length === 1, "the pass to start on the first room");
        const event = mirror.syncOneRoom(server.id, "GENERAL");
        first.open();
        await Promise.all([pass, event]);

        // One room's read, then the event, then the rest of the pass — which no longer needs to ask the
        // room the event has just read.
        expect(read).toEqual(["A", "GENERAL", "B"]);
    });

    it("is not held by another room's history being fetched", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const other: ChatRoom = { ...GENERAL, id: "OTHER", name: "other" };
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning")];
        const fake = fakeSource(messages, [GENERAL, other]);
        const mirror = mirrorFor(platform, fake.source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        const history = gate();
        const fetchSince = fake.source.fetchSince;
        fake.source.fetchSince = async (room, limit, since) => {
            const answer = await fetchSince(room, limit, since);
            if (room.id === "OTHER") {
                await history.opened;
            }
            return answer;
        };
        const room = ofType(platform, "rocketchat-channel").find((entry) => entry.title === "other")!;
        const importing = mirror.importRoom(server.id, room.id, { depth: "full" });
        messages.push(message("m2", "2026-08-01T10:05:00.000Z", "Just said this"));
        void mirror.syncOneRoom(server.id, "GENERAL");

        const general = ofType(platform, "rocketchat-channel").find((entry) => entry.title === "general")!;
        await until(
            () => titles(platform, general.id).includes("Just said this"),
            "the message while another room is fetched"
        );
        history.open();
        await importing;
    });

    it("survives arriving in the room whose history is being fetched", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning")];
        const fake = fakeSource(messages);
        const mirror = mirrorFor(platform, fake.source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const room = ofType(platform, "rocketchat-channel")[0]!;

        // The collection is taken before the message is said, and handed over only after it is stored.
        const history = gate();
        const fetchSince = fake.source.fetchSince;
        fake.source.fetchSince = async (chat, limit, since) => {
            const answer = await fetchSince(chat, limit, since);
            if (!since) {
                await history.opened;
            }
            return answer;
        };
        const importing = mirror.importRoom(server.id, room.id, { depth: "full" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        messages.push(message("m2", "2026-08-01T10:05:00.000Z", "Just said this"));
        await mirror.syncOneRoom(server.id, "GENERAL");
        expect(titles(platform, room.id)).toEqual(["Morning", "Just said this"]);

        history.open();
        await importing;
        expect(titles(platform, room.id)).toEqual(["Morning", "Just said this"]);
    });

    /**
     * The same, arriving off the socket (ADR 0069) — which stores the message without moving the room's
     * mark, so the mark alone could not tell the import it had missed something, and the import's
     * discard took the message away. Found by measuring against a real RocketChat.
     */
    it("survives arriving off the socket in the room whose history is being fetched", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", "Morning")];
        const fake = fakeSource(messages);
        const mirror = mirrorFor(platform, fake.source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        const room = ofType(platform, "rocketchat-channel")[0]!;

        const history = gate();
        const fetchSince = fake.source.fetchSince;
        fake.source.fetchSince = async (chat, limit, since) => {
            const answer = await fetchSince(chat, limit, since);
            if (!since) {
                await history.opened;
            }
            return answer;
        };
        const importing = mirror.importRoom(server.id, room.id, { depth: "full" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        const said = message("m2", "2026-08-01T10:05:00.000Z", "Just said this");
        messages.push(said);
        await mirror.applyMessages(server.id, "GENERAL", [said]);
        expect(titles(platform, room.id)).toEqual(["Morning", "Just said this"]);

        history.open();
        await importing;
        expect(titles(platform, room.id)).toEqual(["Morning", "Just said this"]);
    });
});

/** A GIF's first ten bytes: the signature, then its width and height, little-endian. */
function gif(width: number, height: number): Uint8Array {
    return new Uint8Array([
        0x47,
        0x49,
        0x46,
        0x38,
        0x39,
        0x61,
        width & 0xff,
        width >> 8,
        height & 0xff,
        height >> 8,
        0
    ]);
}

describe("pictures a message shows from a URL", () => {
    const GIPHY = "https://media.giphy.com/media/abc/giphy.gif";

    it("keeps a Giphy GIF as a file under its message, with its size and where it came from", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const fake = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "", {
                pictures: [{ url: GIPHY, title: "/giphy cats", width: 480, height: 270 }]
            })
        ]);
        const fetched: string[] = [];
        fake.source.fetchPicture = async (url) => {
            fetched.push(url);
            return { filename: "giphy.gif", contentType: "image/gif", content: gif(480, 270) };
        };
        const mirror = mirrorFor(platform, fake.source);

        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        expect(fetched).toEqual([GIPHY]);
        const [file] = ofType(platform, "file");
        expect(file?.title).toBe("/giphy cats");
        expect(file?.config).toMatchObject({ contentType: "image/gif", width: 480, height: 270, remoteUrl: GIPHY });
        const [stored] = ofType(platform, "rocketchat-message");
        expect(stored?.title).toBe("/giphy cats");
        expect(stored?.config).toMatchObject({ hasFile: true, pictures: [{ url: GIPHY, title: "/giphy cats" }] });

        // Read again, nothing is fetched again.
        await mirror.syncServer(server.id);
        expect(fetched).toEqual([GIPHY]);
    });

    it("fetches a linked picture once RocketChat has read the link, and only once", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const messages = [message("m1", "2026-08-01T10:00:00.000Z", GIPHY)];
        const fake = fakeSource(messages);
        const fetched: string[] = [];
        fake.source.fetchPicture = async (url) => {
            fetched.push(url);
            return { filename: "giphy.gif", contentType: "image/gif", content: gif(10, 10) };
        };
        const mirror = mirrorFor(platform, fake.source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);
        expect(fetched).toEqual([]);

        // The link preview lands as an update of the same message.
        messages[0] = { ...messages[0]!, updatedAt: "2026-08-01T10:00:05.000Z", pictures: [{ url: GIPHY }] };
        await mirror.syncServer(server.id);
        await mirror.syncServer(server.id);

        expect(fetched).toEqual([GIPHY]);
        expect(ofType(platform, "file")).toHaveLength(1);
        expect(ofType(platform, "rocketchat-message")[0]?.config).toMatchObject({ hasFile: true });
    });

    it("keeps the message when its picture cannot be fetched", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const fake = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "look", { pictures: [{ url: GIPHY }] })]);
        fake.source.fetchPicture = async () => undefined;
        const mirror = mirrorFor(platform, fake.source);
        await mirror.syncServer(server.id);
        await open(platform, mirror, server);

        expect(ofType(platform, "file")).toEqual([]);
        expect(ofType(platform, "rocketchat-message")[0]?.config).toMatchObject({ pictures: [{ url: GIPHY }] });
    });
});

describe("a server's custom emoji", () => {
    function withEmoji(fake: ReturnType<typeof fakeSource>) {
        const asked: (string | undefined)[] = [];
        const downloaded: string[] = [];
        let listing: { update: ChatCustomEmoji[]; remove: string[] } = {
            update: [
                {
                    id: "e1",
                    name: "partyparrot",
                    aliases: ["parrot"],
                    extension: "gif",
                    updatedAt: "2026-08-01T09:00:00.000Z"
                }
            ],
            remove: []
        };
        fake.source.listCustomEmoji = async (since) => {
            asked.push(since);
            const answer = listing;
            listing = { update: [], remove: [] };
            return answer;
        };
        fake.source.fetchCustomEmoji = async (emoji) => {
            downloaded.push(emoji.name);
            return { filename: `${emoji.name}.gif`, contentType: "image/gif", content: gif(32, 32) };
        };
        return { asked, downloaded, next: (value: typeof listing) => (listing = value) };
    }

    it("keeps each one's picture on the server and lists it by name, then asks only for changes", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const fake = fakeSource([]);
        const emoji = withEmoji(fake);
        const mirror = mirrorFor(platform, fake.source);

        await mirror.syncServer(server.id);
        const config = platform.containers.get(server.id)!.config as Record<string, unknown>;
        expect(config.customEmoji).toMatchObject({ partyparrot: { id: "e1", aliases: ["parrot"] } });
        expect(config.customEmojiSince).toBe("2026-08-01T09:00:00.000Z");
        expect(platform.uploads.some((upload) => upload.role === "emoji:partyparrot")).toBe(true);

        platform.written.length = 0;
        await mirror.syncServer(server.id);
        expect(emoji.asked).toEqual([undefined, "2026-08-01T09:00:00.000Z"]);
        expect(emoji.downloaded).toEqual(["partyparrot"]);
        expect(platform.written).not.toContain(server.id);

        emoji.next({ update: [], remove: ["e1"] });
        await mirror.syncServer(server.id);
        expect((platform.containers.get(server.id)!.config as Record<string, unknown>).customEmoji).toEqual({});
    });
});

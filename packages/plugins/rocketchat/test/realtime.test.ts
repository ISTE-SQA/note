import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { describe, expect, it, vi } from "vitest";
import { DdpConnection, socketUrl, type DdpEvent, type DdpSocket } from "../service/ddp.js";
import { ChatRealtime } from "../service/realtime.js";

/**
 * The realtime socket (ADR 0069), against a socket that is not one.
 *
 * What is worth asserting here is the handshake and the routing — that this client says the four
 * things RocketChat's own clients say, in that order, and that a frame from each of the three streams
 * becomes the one thing the mirror is asked for: a room id. The storing is the mirror's, tested in
 * `mirror.test.ts` against the same fake server as the polled path, which is the point of the design.
 */

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** A session that costs no request, because signing in is one and there is no server here. */
const fakeSession = async (): Promise<{ userId: string; token: string }> => ({ userId: "u1", token: "tok-123" });

/** Lets the connection's own `await session()` settle, which is what builds the socket. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A socket a test drives: it records what was sent and hands frames back in. */
function fakeSocket() {
    const sent: Record<string, unknown>[] = [];
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    let closed = false;

    const socket: DdpSocket = {
        send: (data: string) => sent.push(JSON.parse(data) as Record<string, unknown>),
        close: () => {
            if (closed) {
                return;
            }
            closed = true;
            for (const listener of listeners.get("close") ?? []) {
                listener({});
            }
        },
        addEventListener: (type: string, listener: (event: never) => void) => {
            listeners.set(type, [...(listeners.get(type) ?? []), listener as (event: unknown) => void]);
        }
    };

    const fire = (type: string, event: unknown): void => {
        for (const listener of listeners.get(type) ?? []) {
            listener(event);
        }
    };

    return {
        socket,
        sent,
        open: () => fire("open", {}),
        deliver: (frame: unknown) => fire("message", { data: JSON.stringify(frame) }),
        drop: () => socket.close(),
        get closed() {
            return closed;
        }
    };
}

/** Drives one connection through the handshake and leaves it subscribed. */
async function connected(events: DdpEvent[] = []) {
    const wire = fakeSocket();
    const resumed: number[] = [];
    const connection = new DdpConnection({
        url: "http://chat.test/",
        logger: silent,
        session: async () => ({ userId: "u1", token: "tok-123" }),
        onEvent: (event) => events.push(event),
        onResumed: () => resumed.push(1),
        socket: () => wire.socket
    });
    const running = connection.run();
    // The session is read before the socket is built, so the handshake starts a microtask later.
    await Promise.resolve();
    await Promise.resolve();
    wire.open();
    wire.deliver({ msg: "connected", session: "s1" });
    const login = wire.sent.find((frame) => frame.method === "login");
    wire.deliver({ msg: "result", id: login?.id, result: { token: "tok-123" } });
    return { wire, connection, running, resumed, events };
}

describe("the realtime socket", () => {
    it("derives the websocket address from the server's own", () => {
        expect(socketUrl("http://chat.test")).toBe("ws://chat.test/websocket");
        expect(socketUrl("https://chat.example.com/")).toBe("wss://chat.example.com/websocket");
    });

    it("says what RocketChat's own clients say: connect, resume, four subscriptions", async () => {
        const { wire, connection, resumed } = await connected();

        expect(wire.sent[0]).toMatchObject({ msg: "connect", version: "1", support: ["1"] });
        const login = wire.sent.find((frame) => frame.method === "login");
        // The credential itself never comes here: DDP resumes the session the REST login issued.
        expect(login).toMatchObject({ msg: "method", params: [{ resume: "tok-123" }] });
        const subs = wire.sent.filter((frame) => frame.msg === "sub");
        expect(subs.map((frame) => frame.params)).toEqual([
            ["__my_messages__", false],
            ["u1/subscriptions-changed", false],
            ["u1/rooms-changed", false],
            ["user-status", false]
        ]);
        expect(subs[3]).toMatchObject({ name: "stream-notify-logged" });
        // A signed-in socket counts as the person being there. Nobody has said they are, so the
        // first thing after the login is that they are not.
        expect(wire.sent.filter((frame) => frame.msg === "method").map((frame) => frame.method)).toEqual([
            "login",
            "UserPresence:away"
        ]);
        // One subscription for every room this account is in, which is what makes a busy account
        // cost one socket rather than ninety.
        expect(subs[0]).toMatchObject({ name: "stream-room-messages" });
        expect(resumed).toHaveLength(1);
        expect(connection.connected).toBe(true);

        connection.stop();
    });

    it("turns a message frame into the room it happened in", async () => {
        const { wire, connection, events } = await connected();

        wire.deliver({
            msg: "changed",
            collection: "stream-room-messages",
            fields: {
                eventName: "__my_messages__",
                // The whole message, as Meteor sends it — EJSON dates and all.
                args: [{ _id: "abc", rid: "GENERAL", msg: "hello", ts: { $date: 1787700412166 } }, {}]
            }
        });

        // When it was posted travels with it, converted out of EJSON: the rail sorts rooms by it. So
        // does the message itself, dates and all in the form REST sends them (ADR 0207).
        expect(events).toEqual([
            {
                kind: "message",
                roomId: "GENERAL",
                at: "2026-08-25T23:26:52.166Z",
                record: { _id: "abc", rid: "GENERAL", msg: "hello", ts: "2026-08-25T23:26:52.166Z" }
            }
        ]);
        connection.stop();
    });

    it("carries a room's last message off the rooms stream", async () => {
        const { wire, connection, events } = await connected();

        wire.deliver({
            msg: "changed",
            collection: "stream-notify-user",
            fields: {
                eventName: "u1/rooms-changed",
                args: ["updated", { _id: "GENERAL", name: "general", lm: { $date: 1787700412166 } }]
            }
        });

        expect(events).toEqual([{ kind: "room", roomId: "GENERAL", at: "2026-08-25T23:26:52.166Z" }]);
        connection.stop();
    });

    it("turns a status frame into a person and a word", async () => {
        const { wire, connection, events } = await connected();

        for (const [username, code] of [
            ["anna", 1],
            ["ben", 2],
            ["chris", 3],
            ["dora", 0],
            ["eve", 7]
        ] as const) {
            wire.deliver({
                msg: "changed",
                collection: "stream-notify-logged",
                fields: { eventName: "user-status", args: [["uid", username, code, "", username, []]] }
            });
        }

        expect(events).toEqual([
            { kind: "presence", username: "anna", status: "online" },
            { kind: "presence", username: "ben", status: "away" },
            { kind: "presence", username: "chris", status: "busy" },
            { kind: "presence", username: "dora", status: "offline" },
            // A number this client does not know is not a word to show anybody.
            { kind: "presence", username: "eve", status: "offline" }
        ]);
        connection.stop();
    });

    it("says a change of presence at once, and only a change", async () => {
        const { wire, connection } = await connected();
        const methods = (): unknown[] =>
            wire.sent.filter((frame) => frame.msg === "method").map((frame) => frame.method);

        connection.setPresence("online");
        connection.setPresence("online");
        connection.setPresence("away");

        expect(methods()).toEqual(["login", "UserPresence:away", "UserPresence:online", "UserPresence:away"]);
        connection.stop();
    });

    it("carries an unread count off the subscription stream", async () => {
        const { wire, connection, events } = await connected();

        wire.deliver({
            msg: "changed",
            collection: "stream-notify-user",
            fields: {
                eventName: "u1/subscriptions-changed",
                args: ["updated", { _id: "sub1", rid: "GENERAL", unread: 4, open: true }]
            }
        });
        wire.deliver({
            msg: "changed",
            collection: "stream-notify-user",
            fields: { eventName: "u1/rooms-changed", args: ["updated", { _id: "GENERAL", name: "general" }] }
        });

        expect(events).toEqual([
            { kind: "subscription", roomId: "GENERAL", unread: 4 },
            { kind: "room", roomId: "GENERAL" }
        ]);
        connection.stop();
    });

    it("answers a ping with the id it came with", async () => {
        const { wire, connection } = await connected();

        wire.deliver({ msg: "ping", id: "p9" });

        expect(wire.sent.at(-1)).toEqual({ msg: "pong", id: "p9" });
        connection.stop();
    });

    it("reconnects, and treats every connection as a gap to close", async () => {
        vi.useFakeTimers();
        try {
            const { wire, connection, resumed } = await connected();
            expect(connection.connected).toBe(true);

            wire.drop();

            expect(connection.connected).toBe(false);
            // The reconnect is on a backoff rather than immediate — a server that has just dropped
            // every client is a server that must not be reconnected to by all of them at once.
            expect(resumed).toHaveLength(1);
            connection.stop();
        } finally {
            vi.useRealTimers();
        }
    });

    it("stops answering when it is told to stop", async () => {
        const { wire, connection } = await connected();

        connection.stop();

        expect(wire.closed).toBe(true);
        expect(connection.connected).toBe(false);
    });
});

/** A platform holding one configured server container. */
function fakePlatform(servers: Container[]) {
    return {
        async *iterateByType(type: string) {
            for (const server of servers) {
                if (server.type === type) {
                    yield server;
                }
            }
        },
        async getSecrets() {
            return { password: "secret" };
        }
    } as unknown as PluginServiceClient;
}

function serverContainer(id: string, url = "http://chat.test"): Container {
    return {
        id,
        type: "rocketchat-server",
        pluginId: "dev.note.rocketchat",
        parentId: null,
        sortKey: id,
        title: "Chat",
        icon: null,
        ownerId: "owner",
        config: { url, username: "anna", auth: "password" },
        linkTo: null,
        hasChildren: true,
        permission: "edit",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    };
}

describe("the realtime supervisor", () => {
    it("opens one connection per configured server, and closes one whose container has gone", async () => {
        const servers = [serverContainer("s1"), serverContainer("s2")];
        const sockets: ReturnType<typeof fakeSocket>[] = [];
        const realtime = new ChatRealtime({
            client: fakePlatform(servers),
            logger: silent,
            session: fakeSession,
            onRoom: async () => undefined,
            onMessages: async () => undefined,
            onResumed: async () => undefined,
            socket: () => {
                const wire = fakeSocket();
                sockets.push(wire);
                return wire.socket;
            }
        });

        await realtime.reconcile();
        await settle();
        expect(sockets).toHaveLength(2);

        servers.pop();
        await realtime.reconcile();

        expect(sockets[1]!.closed).toBe(true);
        expect(sockets[0]!.closed).toBe(false);
        realtime.stop();
    });

    it("skips a server whose credential is not there yet", async () => {
        const half = serverContainer("s1", "");
        const sockets: DdpSocket[] = [];
        const realtime = new ChatRealtime({
            client: fakePlatform([half]),
            logger: silent,
            session: fakeSession,
            onRoom: async () => undefined,
            onMessages: async () => undefined,
            onResumed: async () => undefined,
            socket: () => {
                const wire = fakeSocket();
                sockets.push(wire.socket);
                return wire.socket;
            }
        });

        await realtime.reconcile();
        await settle();

        expect(sockets).toHaveLength(0);
        expect(realtime.isLive("s1")).toBe(false);
    });

    it("folds a burst in one room into a single read", async () => {
        vi.useFakeTimers();
        try {
            const reads: { roomId: string; unread?: number }[] = [];
            let wire: ReturnType<typeof fakeSocket> | undefined;
            const realtime = new ChatRealtime({
                client: fakePlatform([serverContainer("s1")]),
                logger: silent,
                onRoom: async (_serverId, roomId, hints) => {
                    reads.push({ roomId, ...hints });
                },
                onMessages: async () => undefined,
                onResumed: async () => undefined,
                session: fakeSession,
                coalesceMs: 50,
                socket: () => {
                    wire = fakeSocket();
                    return wire.socket;
                }
            });
            await realtime.reconcile();
            await vi.advanceTimersByTimeAsync(0);
            wire!.open();
            wire!.deliver({ msg: "connected" });
            const login = wire!.sent.find((frame) => frame.method === "login");
            wire!.deliver({ msg: "result", id: login?.id, result: {} });

            for (const index of [1, 2, 3]) {
                wire!.deliver({
                    msg: "changed",
                    collection: "stream-room-messages",
                    fields: { eventName: "__my_messages__", args: [{ _id: `m${index}`, rid: "GENERAL" }] }
                });
            }
            wire!.deliver({
                msg: "changed",
                collection: "stream-notify-user",
                fields: { eventName: "u1/subscriptions-changed", args: ["updated", { rid: "GENERAL", unread: 3 }] }
            });
            wire!.deliver({
                msg: "changed",
                collection: "stream-room-messages",
                fields: { eventName: "__my_messages__", args: [{ _id: "m9", rid: "OTHER" }] }
            });

            await vi.advanceTimersByTimeAsync(60);

            // Three messages and a count change in one room are one request; a different room is its
            // own. What the count said travels with the read rather than costing a second one.
            expect(reads).toEqual([{ roomId: "GENERAL", unread: 3 }, { roomId: "OTHER" }]);
            realtime.stop();
        } finally {
            vi.useRealTimers();
        }
    });

    /** ADR 0207: what a message frame carries is written at once, and explains the room's frames. */
    it("writes a whole message at once, and reads a room only for what no message explains", async () => {
        vi.useFakeTimers();
        try {
            const rooms: { roomId: string; read: boolean; unread?: number; lastAt?: string }[] = [];
            const arrived: { roomId: string; ids: string[]; at: number }[] = [];
            let wire: ReturnType<typeof fakeSocket> | undefined;
            const realtime = new ChatRealtime({
                client: fakePlatform([serverContainer("s1")]),
                logger: silent,
                onRoom: async (_serverId, roomId, hints, read) => {
                    rooms.push({ roomId, read, ...hints });
                },
                onMessages: async (_serverId, roomId, messages) => {
                    arrived.push({ roomId, ids: messages.map((message) => message.id), at: Date.now() });
                },
                onResumed: async () => undefined,
                session: fakeSession,
                coalesceMs: 50,
                socket: () => {
                    wire = fakeSocket();
                    return wire.socket;
                }
            });
            await realtime.reconcile();
            await vi.advanceTimersByTimeAsync(0);
            wire!.open();
            wire!.deliver({ msg: "connected" });
            const login = wire!.sent.find((frame) => frame.method === "login");
            wire!.deliver({ msg: "result", id: login?.id, result: {} });
            const started = Date.now();

            // A message in GENERAL, its room frame arriving first as RocketChat sends it, and its count.
            const roomFrame = (rid: string) => ({
                msg: "changed",
                collection: "stream-notify-user",
                fields: { eventName: "u1/rooms-changed", args: ["updated", { _id: rid, lm: { $date: 1787700412166 } }] }
            });
            wire!.deliver(roomFrame("GENERAL"));
            wire!.deliver({
                msg: "changed",
                collection: "stream-room-messages",
                fields: {
                    eventName: "__my_messages__",
                    args: [
                        { _id: "m1", rid: "GENERAL", msg: "hi", ts: { $date: 1787700412166 }, u: { username: "ben" } }
                    ]
                }
            });
            wire!.deliver({
                msg: "changed",
                collection: "stream-notify-user",
                fields: { eventName: "u1/subscriptions-changed", args: ["updated", { rid: "GENERAL", unread: 1 }] }
            });
            // Somewhere else, a room frame and nothing to explain it — the last message deleted.
            wire!.deliver(roomFrame("OTHER"));
            // And a count going down on its own: read in another client. Nothing to ask about.
            wire!.deliver({
                msg: "changed",
                collection: "stream-notify-user",
                fields: { eventName: "u1/subscriptions-changed", args: ["updated", { rid: "THIRD", unread: 0 }] }
            });

            // Written before any window closes, without waiting for one.
            expect(arrived).toEqual([{ roomId: "GENERAL", ids: ["m1"], at: started }]);
            await vi.advanceTimersByTimeAsync(60);

            expect(rooms).toEqual([
                { roomId: "GENERAL", read: false, lastAt: "2026-08-25T23:26:52.166Z", unread: 1 },
                { roomId: "OTHER", read: true, lastAt: "2026-08-25T23:26:52.166Z" },
                { roomId: "THIRD", read: false, unread: 0 }
            ]);
            realtime.stop();
        } finally {
            vi.useRealTimers();
        }
    });
});

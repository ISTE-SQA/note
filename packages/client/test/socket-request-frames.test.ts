import { Connection, SocketRefusal, SocketUnavailable } from "@/lib/connection";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The correlation itself: one socket, several calls in flight, one answer each (ADR 0138).
 *
 * The transport rules live beside `ApiClient` (`socket-operations.test.ts`); what is checked here is
 * the bookkeeping that makes a request/response channel out of a stream of frames — that an answer
 * reaches the promise it belongs to and no other, that a call made before there is a socket waits for
 * one, that an abort tells the server before it tells the caller, that a large answer is put back
 * together from its pieces, and that a socket which goes away sends its reads again and breaks its
 * writes instead of leaving somebody holding a promise nobody will ever answer.
 */

/**
 * `onTokenChanged` too: `Connection` subscribes in its constructor, so a stand-in without it is a
 * stand-in the class cannot be built against at all. Kept callable rather than inert, because the
 * announcement it carries is what the last test in this file is about.
 */
const auth = vi.hoisted(() => ({ listeners: new Set<(token: string) => void>(), token: "a-token" }));
vi.mock("@/state/auth", () => ({
    api: {
        validToken: async () => "a-token",
        get token() {
            return auth.token;
        },
        onTokenChanged: (listener: (token: string) => void) => {
            auth.listeners.add(listener);
            return () => auth.listeners.delete(listener);
        }
    }
}));

class FakeSocket {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = FakeSocket.OPEN;
    binaryType = "";
    readonly sent: string[] = [];
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

    addEventListener(type: string, listener: (event: unknown) => void): void {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(listener);
    }

    send(data: string): void {
        this.sent.push(data);
    }

    close(): void {
        this.readyState = FakeSocket.CLOSED;
    }

    emit(type: string, event: unknown): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }

    /** What the server said, as the socket would deliver it. */
    deliver(frame: unknown): void {
        this.emit("message", { data: JSON.stringify(frame) });
    }

    frames(): Record<string, unknown>[] {
        return this.sent.map((line) => JSON.parse(line) as Record<string, unknown>);
    }
}

let socket: FakeSocket;

beforeEach(() => {
    socket = new FakeSocket();
    vi.stubGlobal(
        "WebSocket",
        Object.assign(
            function () {
                return socket;
            } as never,
            { OPEN: FakeSocket.OPEN, CLOSED: FakeSocket.CLOSED }
        )
    );
    vi.stubGlobal("window", { location: { href: "https://note.test/" } });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

/** A connection that has said hello and been welcomed, which is the only state that sends anything. */
async function welcomed(): Promise<Connection> {
    const connection = new Connection();
    await connection.connect();
    socket.emit("open", {});
    socket.deliver({
        channel: "system",
        type: "welcome",
        userId: "01a00000-0000-7000-8000-000000000000",
        serverTime: new Date().toISOString(),
        pluginRegistryVersion: 1
    });
    return connection;
}

const requests = () => socket.frames().filter((frame) => frame.type === "request");

const welcome = {
    channel: "system",
    type: "welcome",
    userId: "01a00000-0000-7000-8000-000000000000",
    serverTime: new Date().toISOString(),
    pluginRegistryVersion: 1
};

describe("the request channel", () => {
    it("answers each call with its own answer, whatever order they come back in", async () => {
        const connection = await welcomed();

        const first = connection.request("containerCreate", { body: { title: "one" } });
        const second = connection.request("containerUpdate", { params: { id: "abc" }, body: { title: "two" } });

        const sent = requests();
        expect(sent).toHaveLength(2);
        expect(sent[0]!.id).not.toBe(sent[1]!.id);
        expect(sent[1]).toMatchObject({ op: "containerUpdate", params: { id: "abc" }, body: { title: "two" } });

        // Backwards, which is the whole reason there is an id rather than a queue.
        socket.deliver({ channel: "system", type: "response", replyTo: sent[1]!.id, status: 200, body: { got: 2 } });
        socket.deliver({ channel: "system", type: "response", replyTo: sent[0]!.id, status: 201, body: { got: 1 } });

        await expect(second).resolves.toMatchObject({ status: 200, body: { got: 2 } });
        await expect(first).resolves.toMatchObject({ status: 201, body: { got: 1 } });

        connection.close();
    });

    it("holds a call made before the socket is up, sends a read behind the hello and a write after welcome", async () => {
        const connection = new Connection();
        const read = connection.request("containerRoots");
        const write = connection.request("containerCreate", { body: {} });
        await connection.connect();
        expect(requests()).toEqual([]);

        socket.emit("open", {});
        // The read rides in the same flight as the hello; the write waits to know the hello was taken.
        expect(socket.frames().map((frame) => frame.op ?? frame.type)).toEqual(["hello", "containerRoots"]);

        socket.deliver(welcome);
        expect(requests().map((frame) => frame.op)).toEqual(["containerRoots", "containerCreate"]);

        for (const frame of requests()) {
            socket.deliver({ channel: "system", type: "response", replyTo: frame.id, status: 200, body: {} });
        }
        await expect(read).resolves.toMatchObject({ status: 200 });
        await expect(write).resolves.toMatchObject({ status: 200 });
        connection.close();
    });

    it("gives up on a call no socket came for, as unreachable and safe to make again", async () => {
        vi.useFakeTimers();
        const connection = new Connection();

        const call = connection.request("containerCreate", { body: {} }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(10_000);

        const failure = await call;
        expect(failure).toBeInstanceOf(SocketUnavailable);
        expect((failure as SocketUnavailable).retryable).toBe(true);
        expect(socket.sent).toEqual([]);
    });

    it("tells the server before it tells the caller, when the caller aborts", async () => {
        const connection = await welcomed();
        const controller = new AbortController();

        const call = connection.request("containerDelete", { params: { id: "abc" } }, controller.signal);
        const [sent] = requests();
        controller.abort();

        const failure = await call.catch((error: unknown) => error);
        expect((failure as Error).name).toBe("AbortError");

        const cancel = socket.frames().find((frame) => frame.type === "cancel");
        expect(cancel?.id).toBe(sent!.id);

        connection.close();
    });

    it("breaks a write a dropped socket was carrying, rather than guessing whether it ran", async () => {
        const connection = await welcomed();
        const call = connection.request("containerCreate", { body: {} });

        // What a heartbeat that has run out of patience does: the socket is dropped where it stands.
        socket.emit("close", {});

        const failure = await call.catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(SocketUnavailable);
        /*
         * **Not retryable.** The frame left; the server may have made the row and lost the answer on
         * the way back. Anything that made this again would be making the write a second time.
         */
        expect((failure as SocketUnavailable).retryable).toBe(false);

        connection.close();
    });

    it("sends a read a dropped socket was carrying again on the next one", async () => {
        vi.useFakeTimers();
        const connection = await welcomed();
        const call = connection.request("container", { params: { id: "abc" } });
        expect(requests()).toHaveLength(1);

        const first = socket;
        socket = new FakeSocket();
        first.emit("close", {});
        await vi.advanceTimersByTimeAsync(1_000);
        socket.emit("open", {});

        const [again] = requests();
        expect(again).toMatchObject({ op: "container", params: { id: "abc" } });
        socket.deliver({ channel: "system", type: "response", replyTo: again!.id, status: 200, body: { id: "abc" } });
        await expect(call).resolves.toMatchObject({ status: 200, body: { id: "abc" } });
        connection.close();
    });

    it("passes a route's refusal on as an answer, and a refusal before anything ran as a SocketRefusal", async () => {
        const connection = await welcomed();

        const refused = connection.request("containerCreate", { body: {} });
        const refusedId = requests()[0]!.id;
        socket.deliver({
            channel: "system",
            type: "response",
            replyTo: refusedId,
            status: 403,
            body: { error: { code: "forbidden", message: "Not yours" } }
        });
        // A 403 is something the route decided, so the promise keeps it: the caller reads statuses.
        await expect(refused).resolves.toMatchObject({ status: 403 });

        const turnedAway = connection.request("containerCreate", { body: {} });
        socket.deliver({
            channel: "system",
            type: "error",
            code: "busy",
            message: "Too many calls are already open on this connection",
            replyTo: requests()[1]!.id
        });
        const failure = await turnedAway.catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(SocketRefusal);
        expect((failure as SocketRefusal).code).toBe("busy");

        connection.close();
    });

    it("puts a large answer back together from its pieces", async () => {
        const connection = await welcomed();
        const call = connection.request("containerChildren", { params: { id: "abc" } });
        const id = requests()[0]!.id;
        const text = JSON.stringify({ items: [{ id: "one" }, { id: "two" }], nextCursor: null });

        socket.deliver({ channel: "system", type: "responsePart", replyTo: id, text: text.slice(0, 10) });
        socket.deliver({ channel: "system", type: "responsePart", replyTo: id, text: text.slice(10, 20) });
        socket.deliver({
            channel: "system",
            type: "response",
            replyTo: id,
            status: 200,
            text: text.slice(20),
            etag: 'W/"tag"'
        });

        await expect(call).resolves.toEqual({ status: 200, body: JSON.parse(text), etag: 'W/"tag"' });
        connection.close();
    });

    it("refuses at once once the tab has closed its connection", async () => {
        const connection = await welcomed();
        connection.close();
        await expect(connection.request("containerRoots")).rejects.toBeInstanceOf(SocketUnavailable);
    });
});

/**
 * **A refreshed credential is announced** (2026-09-10).
 *
 * Against a server this is invisible — it asks with `reauthRequired` when it wants a fresh token, and
 * the shell answers. The desktop app cannot ask: its socket ends in the main process, which holds no
 * credential of its own and signs in upstream with whatever a window last said `hello` with. A window
 * that started with no server said hello with an offline token, refreshed over HTTP the moment the
 * server answered, and had no way to say so — so the app never dialled, and stayed "reconnecting"
 * until it was restarted at a moment the server happened to be up. See `desktop/test/sync.test.ts`.
 */
describe("a token that changes under an open socket", () => {
    it("tells the other end, without being asked", async () => {
        const connection = await welcomed();
        const before = socket.frames().length;

        for (const listener of auth.listeners) {
            listener("a-fresher-token");
        }

        expect(socket.frames().slice(before)).toEqual([
            { channel: "system", type: "reauth", accessToken: "a-fresher-token" }
        ]);
        connection.close();
    });

    it("announces a token that changed while the socket was still being welcomed", async () => {
        /*
         * The launch this was measured on: the desktop window says hello with the session the machine
         * remembers (ADR 0002), and the real one lands from the server while the app is still
         * answering. The announcement above waits for `welcome`, so it said nothing — and nothing
         * else did either until the real token expired and was refreshed, a quarter of an hour
         * later, with the app sitting on "reconnecting" the whole time.
         */
        const connection = new Connection();
        await connection.connect();
        socket.emit("open", {});
        auth.token = "the-real-token";
        for (const listener of auth.listeners) {
            listener("the-real-token");
        }
        expect(socket.frames().some((frame) => frame.type === "reauth")).toBe(false);

        socket.deliver({
            channel: "system",
            type: "welcome",
            userId: "01a00000-0000-7000-8000-000000000000",
            serverTime: new Date().toISOString(),
            pluginRegistryVersion: 1
        });

        expect(socket.frames().filter((frame) => frame.type === "reauth")).toEqual([
            { channel: "system", type: "reauth", accessToken: "the-real-token" }
        ]);
        auth.token = "a-token";
        connection.close();
    });

    it("says nothing after welcome when the token is the one it said hello with", async () => {
        const connection = await welcomed();
        expect(socket.frames().some((frame) => frame.type === "reauth")).toBe(false);
        connection.close();
    });

    it("says nothing when there is no socket to say it on", () => {
        const connection = new Connection();
        for (const listener of auth.listeners) {
            listener("a-fresher-token");
        }
        // Never queued either: the token would be stale by the time a socket came back, and the hello
        // that opens the next one carries a fresh one anyway.
        expect(socket.frames()).toEqual([]);
        connection.close();
    });
});

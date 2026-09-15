import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer, type Socket as TcpSocket } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { WebSocket, WebSocketServer } from "ws";
import { clientMessageSchema, decodeBinaryFrame, encodeBinaryFrame, encodeVersion } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { offlineTokenPrefix, Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { SyncGateway } from "../src/sync/gateway.js";
import type { Container } from "@note/protocol";
import { tempDir } from "./harness/tmp.js";

/**
 * Editing with no server, and what happens when one comes back (ADR 0042).
 *
 * This is the claim the whole offline design rests on, so it is tested end to end rather than in
 * pieces: a window opens the socket the shell always opens, subscribes to a document that only exists
 * on this machine, types into it while nothing is listening, and the words arrive at the server when
 * there is one — without the window doing anything, and without any queue of frames.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const containerId = "01a00000-0000-7000-8000-000000000001";

let dir: string;
let session: Session;
let store: LocalStore;
let documents: LocalDocuments;
let gateway: SyncGateway;
let origin: LocalOrigin;
let running: RunningOrigin;

/**
 * A stand-in for the platform: a full Loro peer that answers the `sync` channel.
 *
 * **It validates every frame with the protocol's own schema and closes the socket on anything it does
 * not accept**, exactly as the real gateway does. That is not thoroughness for its own sake — a
 * stand-in that is more forgiving than the thing it stands in for is a stand-in that certifies bugs.
 * The first one it certified was a `clientId` of `"desktop"`, seven characters against a schema that
 * requires eight; the real server closed the socket without a word and the fake welcomed it.
 */
class FakeServer {
    readonly doc = new LoroDoc();
    /** Frames the schema refused, so a test can say which one rather than only that nothing arrived. */
    readonly rejected: string[] = [];
    /** Every token this server has been said hello with, in order. */
    readonly tokensSeen: string[] = [];
    /** The `since` of every `containersSince` this server was asked, in order. */
    readonly copiesAsked: number[] = [];
    /** When set, a copy request is answered at once: nothing new, this watermark, `complete`. */
    copyWatermark: number | undefined;
    /**
     * The only token this server accepts, if it is fussy.
     *
     * The platform is: an access token is good for minutes, and after that the socket is closed with
     * `4002`. A stand-in that welcomes anything cannot reproduce the fifteen-minute outage that put
     * this here.
     */
    accepts: string | undefined;
    private http: Server | undefined;
    private sockets: WebSocketServer | undefined;
    readonly port: number;

    constructor(port: number) {
        this.port = port;
    }

    async start(): Promise<void> {
        this.http = createServer((_request, response) => {
            response.writeHead(200, { "content-type": "application/json" });
            response.end("{}");
        });
        this.sockets = new WebSocketServer({ server: this.http });
        this.sockets.on("connection", (socket) => {
            socket.binaryType = "nodebuffer";
            socket.on("message", (data: Buffer, isBinary: boolean) => {
                if (isBinary) {
                    const frame = decodeBinaryFrame(new Uint8Array(data));
                    if (frame?.header.type === "update") {
                        this.doc.import(frame.payload);
                    }
                    return;
                }
                const parsed = clientMessageSchema.safeParse(JSON.parse(data.toString("utf8")));
                if (!parsed.success) {
                    this.rejected.push(data.toString("utf8"));
                    socket.close(4400, "Unrecognised frame");
                    return;
                }
                const message = parsed.data as {
                    channel: string;
                    type: string;
                    containerId?: string;
                    kind?: "content" | "tree";
                };
                if (message.type === "hello") {
                    const token = (message as { accessToken?: string }).accessToken ?? "";
                    this.tokensSeen.push(token);
                    if (this.accepts !== undefined && token !== this.accepts) {
                        socket.close(4002, "Invalid access token");
                        return;
                    }
                    socket.send(
                        JSON.stringify({
                            channel: "system",
                            type: "welcome",
                            userId: "u",
                            serverTime: new Date().toISOString(),
                            pluginRegistryVersion: 1
                        })
                    );
                    return;
                }
                if (message.type === "containersSince") {
                    const since = (message as { since?: number }).since ?? 0;
                    this.copiesAsked.push(since);
                    if (this.copyWatermark !== undefined) {
                        socket.send(
                            JSON.stringify({
                                channel: "sync",
                                type: "containers",
                                rows: [],
                                removed: [],
                                documents: [],
                                watermark: Math.max(since, this.copyWatermark),
                                complete: true
                            })
                        );
                    }
                    return;
                }
                if (message.type === "subscribe" && message.containerId) {
                    // What the real server does, in this order: the bytes on a binary frame, then the
                    // acknowledgement carrying its version vector. A stand-in that skipped the first
                    // would be a stand-in for a server that never sends anyone anything.
                    socket.send(
                        encodeBinaryFrame(
                            {
                                channel: "sync",
                                type: "snapshot",
                                containerId: message.containerId,
                                kind: message.kind ?? "content",
                                version: encodeVersion(this.doc.oplogVersion().encode())
                            },
                            this.doc.export({ mode: "snapshot" })
                        ),
                        { binary: true }
                    );
                    socket.send(
                        JSON.stringify({
                            channel: "sync",
                            type: "subscribed",
                            containerId: message.containerId,
                            kind: message.kind ?? "content",
                            permission: "edit",
                            version: encodeVersion(this.doc.oplogVersion().encode())
                        })
                    );
                }
            });
        });
        await new Promise<void>((resolve) => this.http!.listen(this.port, "127.0.0.1", resolve));
    }

    async stop(): Promise<void> {
        this.sockets?.clients.forEach((client) => client.terminate());
        this.sockets?.close();
        await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
        this.http = undefined;
    }
}

/** A free port, taken and released, so the server can be started and stopped on the same one. */
async function reservePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
}

/** What the shell does: connect, say hello, and wait to be welcomed. */
async function openWindow(token = "token"): Promise<WebSocket> {
    const socket = new WebSocket(`ws://127.0.0.1:${running.port}/api/ws`, {
        headers: { [launchHeader]: running.secret }
    });
    socket.binaryType = "nodebuffer";
    await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
    });
    const welcomed = nextJson(socket, (message) => message.type === "welcome");
    socket.send(JSON.stringify({ channel: "system", type: "hello", accessToken: token, clientId: "window-1" }));
    await welcomed;
    return socket;
}

function nextJson(
    socket: WebSocket,
    predicate: (message: Record<string, unknown>) => boolean
): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no matching frame arrived")), 10_000);
        const listener = (data: Buffer, isBinary: boolean): void => {
            if (isBinary) {
                return;
            }
            const message = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
            if (predicate(message)) {
                clearTimeout(timer);
                socket.off("message", listener);
                resolve(message);
            }
        };
        socket.on("message", listener);
    });
}

function nextBinary(socket: WebSocket): Promise<{ header: Record<string, unknown>; payload: Uint8Array }> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no binary frame arrived")), 10_000);
        const listener = (data: Buffer, isBinary: boolean): void => {
            if (!isBinary) {
                return;
            }
            const frame = decodeBinaryFrame(new Uint8Array(data));
            if (frame) {
                clearTimeout(timer);
                socket.off("message", listener);
                resolve(frame as never);
            }
        };
        socket.on("message", listener);
    });
}

/** Waits for something to become true, so a test never sleeps for a fixed time it hopes is enough. */
async function until(condition: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

beforeEach(async () => {
    dir = tempDir("note-sync-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");

    session = new Session(join(dir, "session.json"), box, log);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    documents = new LocalDocuments(store, log);
    gateway = new SyncGateway({ session, documents, log });
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({ session, shell, log, store, gateway });
    running = await origin.start();
});

afterEach(async () => {
    gateway?.close();
    await origin?.stop();
    store?.close();
});

describe("editing with no server", () => {
    it("answers a subscribe from the document this machine holds", async () => {
        session.setServerUrl("http://127.0.0.1:1");
        const socket = await openWindow();

        const snapshot = nextBinary(socket);
        const subscribed = nextJson(socket, (message) => message.type === "subscribed");
        socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId, kind: "content" }));

        expect((await snapshot).header).toMatchObject({ type: "snapshot", containerId, kind: "content" });
        expect(await subscribed).toMatchObject({ type: "subscribed", containerId, permission: "edit" });
        socket.close();
    });

    /**
     * PLAN's open work item 8, closed: the edit is durable the moment it reaches this process, so the
     * window that made it can go away without taking it with it.
     */
    it("keeps what was typed, with nothing listening and no window left", async () => {
        session.setServerUrl("http://127.0.0.1:1");
        const socket = await openWindow();
        socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId, kind: "content" }));
        await nextJson(socket, (message) => message.type === "subscribed");

        const peer = new LoroDoc();
        peer.getText("content").insert(0, "written with no server");
        peer.commit();
        socket.send(
            encodeBinaryFrame(
                { channel: "sync", type: "update", containerId, kind: "content" },
                peer.export({ mode: "snapshot" })
            ),
            { binary: true }
        );

        await until(
            () => documents.open(containerId, "content").getText("content").toString().length > 0,
            "the edit to reach the peer"
        );
        socket.close();
        documents.flush();

        // A second reader of the same store, as a next launch would be.
        const second = new LocalDocuments(store, log);
        expect(second.open(containerId, "content").getText("content").toString()).toBe("written with no server");
    });
});

describe("when the server comes back", () => {
    it("sends what was written while it was away, without being asked", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);

        // Offline: subscribe and type.
        const socket = await openWindow();
        socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId, kind: "content" }));
        await nextJson(socket, (message) => message.type === "subscribed");

        const peer = new LoroDoc();
        peer.getText("content").insert(0, "a week of work");
        peer.commit();
        socket.send(
            encodeBinaryFrame(
                { channel: "sync", type: "update", containerId, kind: "content" },
                peer.export({ mode: "snapshot" })
            ),
            { binary: true }
        );
        await until(
            () => documents.open(containerId, "content").getText("content").toString().length > 0,
            "the edit to reach the peer"
        );

        // And now there is a server.
        const server = new FakeServer(port);
        await server.start();
        try {
            await until(
                () => server.doc.getText("content").toString() === "a week of work",
                "the offline work to reach the server"
            );
        } finally {
            socket.close();
            await server.stop();
        }
    });

    /** The other direction: what happened elsewhere while this machine was away. */
    it("brings back what changed on the server, and passes it to the window", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        server.doc.getText("content").insert(0, "written somewhere else");
        server.doc.commit();
        await server.start();

        try {
            const socket = await openWindow();
            socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId, kind: "content" }));
            await nextJson(socket, (message) => message.type === "subscribed");

            // The server answers this process's subscribe with its own state; the peer folds it in
            // and passes it to the window as an update.
            const update = await nextBinary(socket);
            expect(update.header).toMatchObject({ type: "update", containerId });
            await until(
                () => documents.open(containerId, "content").getText("content").toString() === "written somewhere else",
                "the server's state to reach the peer"
            );
            socket.close();
        } finally {
            await server.stop();
        }
    });
});

describe("talking to the server", () => {
    /**
     * The hello the app sends has to be one the platform accepts. It did not, once: `clientId` was a
     * literal `"desktop"`, which is seven characters against a schema that asks for eight, and the
     * server closed the socket without saying why. Nothing offline broke — which is exactly why it
     * went unnoticed until the app was pointed at a real one.
     */
    it("introduces itself in a frame the platform's own schema accepts", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        await server.start();

        try {
            const socket = await openWindow();
            socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId, kind: "content" }));
            await nextJson(socket, (message) => message.type === "subscribed");
            await until(() => gateway.online, "the app to be welcomed by the server");
            expect(server.rejected).toEqual([]);
            socket.close();
        } finally {
            await server.stop();
        }
    });

    /**
     * The credential this process signs in with is one it cannot renew.
     *
     * It is whatever a window last said hello with, and an access token is good for minutes — so
     * every quarter of an hour a real server began closing this app's socket with `4002 Invalid
     * access token`, and the retry ladder dialled again with the same dead token. Twelve minutes of
     * it in one case, seen in a log from a real machine, and invisible throughout: the window's own
     * socket ends in this process, so it stayed open and the shell went on saying "Connected".
     *
     * It used to recover by accident. The window's heartbeat was forwarded upstream, so with no
     * upstream no pong came back, the shell dropped a socket that was working perfectly, and the new
     * one said hello with a fresh token. The test below takes that accident away; this one is what
     * replaces it.
     */
    it("asks a window for a new token when the server refuses the one it has", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        server.accepts = "fresh-token";
        await server.start();

        try {
            const socket = await openWindow();
            // `openWindow` says hello with "token", which this server has never heard of.
            await until(() => server.tokensSeen.includes("token"), "the app to try the stale token");
            // The protocol's own question, asked of the window rather than of the network.
            await nextJson(socket, (message) => message.type === "reauthRequired");
            socket.send(JSON.stringify({ channel: "system", type: "reauth", accessToken: "fresh-token" }));

            await until(() => gateway.online, "the app to be welcomed with the new token");
            expect(server.tokensSeen.at(-1)).toBe("fresh-token");
            socket.close();
        } finally {
            await server.stop();
        }
    });

    /**
     * **The app relaunched with no server, and never dialled again** (2026-09-10).
     *
     * Reported as "it noticed the server is there but does not transition to online", and the log
     * says it exactly: after a relaunch at 10:35:55 with the server away there is not one
     * `dialling the server` line, while the copy itself catches up from the change feed three
     * minutes later — HTTP working perfectly, the socket never attempted.
     *
     * A window that starts with no server signs in from the local session and says hello with an
     * **offline token**, which this process is right to refuse to dial with. What was missing is any
     * way for the window to say so later: it refreshes over HTTP the moment the server answers, and
     * the only frame that ever carried a fresh token was the shell's answer to `reauthRequired` —
     * which comes from the server this gateway is not connected to. `serverAnswered` cannot help
     * either; with no token it returns. The window's socket ends here and stays open, so it never
     * says hello a second time, and the deadlock ends only when somebody restarts the app at a
     * moment the server happens to be up.
     *
     * The shell announces a changed credential now (`lib/connection.ts`), and this is that arriving.
     */
    it("dials when a window that started offline says it has a real token", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        server.accepts = "fresh-token";
        await server.start();

        try {
            const socket = await openWindow(`${offlineTokenPrefix}local`);
            // Nothing is dialled with a token this process invented, which is the half that was right.
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(server.tokensSeen).toEqual([]);
            expect(gateway.online).toBe(false);

            // Unprompted: there is no server to have asked, and that is the whole point.
            socket.send(JSON.stringify({ channel: "system", type: "reauth", accessToken: "fresh-token" }));

            await until(() => gateway.online, "the app to dial once the window has a real token");
            expect(server.tokensSeen).toEqual(["fresh-token"]);
            socket.close();
        } finally {
            await server.stop();
        }
    });

    /**
     * The window's heartbeat is about the window's socket, and this is the end of that socket.
     *
     * It was forwarded to the server, so with no server there was no answer and the shell concluded
     * that a connection which was working perfectly had died — dropping it and opening another every
     * six seconds for as long as the server was away.
     */
    it("answers the window's ping itself, with no server anywhere", async () => {
        const socket = await openWindow();
        const pong = nextJson(socket, (message) => message.type === "pong");
        socket.send(JSON.stringify({ channel: "system", type: "ping" }));
        await pong;
        socket.close();
    });
});

/**
 * Drawing the sidebar from the copy while the server is still being dialled.
 *
 * **The desktop app puts two handshakes between the shell and the server**, and the second cannot
 * start until the first has finished: this process signs in upstream with whatever token a window
 * last said hello with, so the dial begins in the window's `hello` handler. A window asks for the
 * copy a microtask later, and used to be told nothing at all until that dial resolved — so a machine
 * holding the whole workspace on disk still drew its sidebar at the speed of the network, on every
 * launch, and measured slower than a browser tab against the same server.
 *
 * What made it a wait was `complete` and nothing else. These two say the rows may go early and the
 * word may not, and that a dial which then fails still ends in a `complete` rather than a window
 * waiting for ever.
 */
describe("answering a window from the copy while the dial is in flight", () => {
    const rows: Container[] = [
        {
            id: "01a00000-0000-7000-8000-0000000000f1",
            type: "directory",
            pluginId: "directory",
            parentId: null,
            sortKey: "a0",
            title: "Kept on this machine",
            icon: null,
            color: null,
            ownerId: "01a00000-0000-7000-8000-0000000000aa",
            config: null,
            linkTo: null,
            hasChildren: false,
            permission: "edit",
            createdAt: "2026-09-01T10:00:00.000Z",
            updatedAt: "2026-09-01T10:00:00.000Z",
            deletedAt: null
        }
    ];

    /** Rebuilds the gateway with a copy behind it. `afterEach` closes whatever these name. */
    async function withCopy(): Promise<void> {
        gateway.close();
        await origin.stop();
        gateway = new SyncGateway({
            session,
            documents,
            log,
            containers: {
                since: () => 42,
                apply: async () => {},
                held: async () => rows
            }
        });
        const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
        origin = new LocalOrigin({ session, shell, log, store, gateway });
        running = await origin.start();
    }

    it("sends the rows at once, and withholds `complete` for the server", async () => {
        // A listener that accepts the connection and never speaks, so the dial stays in flight for
        // the whole test rather than resolving underneath it.
        const accepted: TcpSocket[] = [];
        const silent: TcpServer = createTcpServer((connection) => accepted.push(connection));
        await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
        const port = (silent.address() as { port: number }).port;
        session.setServerUrl(`http://127.0.0.1:${port}`);
        await withCopy();

        try {
            const socket = await openWindow();
            const answer = nextJson(socket, (message) => message.type === "containers");
            socket.send(JSON.stringify({ channel: "sync", type: "containersSince", since: 0 }));
            const frame = await answer;

            // The rows the sidebar needs, out of the copy, without waiting for the handshake.
            expect((frame.rows as Container[]).map((row) => row.id)).toEqual([rows[0]!.id]);
            // And not the word that means "this is everything the account can read", which this
            // machine cannot say: the request is still open for the server.
            expect(frame.complete).toBe(false);
            // Nor any claim about how current it is — the window never goes backwards from a
            // watermark, and this one is about to be superseded.
            expect(frame.watermark).toBe(0);
            socket.close();
        } finally {
            // `close()` waits for open sockets and the gateway's dial is still sitting there
            // unanswered — which is the whole point of this listener — so the connections go first
            // or this hangs for ever instead of failing.
            for (const connection of accepted) {
                connection.destroy();
            }
            await new Promise<void>((resolve) => silent.close(() => resolve()));
        }
    });

    it("follows it with a complete answer when the dial turns out to fail", async () => {
        // Refused in a millisecond, which is what "there is no server" looks like from here.
        session.setServerUrl("http://127.0.0.1:1");
        await withCopy();

        const socket = await openWindow();
        // The provisional answer first, then the final one. Without the second, a window that drew
        // from the copy and then lost the dial would wait for a `complete` nobody was going to send.
        const settled = nextJson(socket, (message) => message.type === "containers" && message.complete === true);
        socket.send(JSON.stringify({ channel: "sync", type: "containersSince", since: 0 }));
        const frame = await settled;

        expect((frame.rows as Container[]).map((row) => row.id)).toEqual([rows[0]!.id]);
        // The copy's own mark this time: with no server coming, this is the whole of the answer.
        expect(frame.watermark).toBe(42);
        socket.close();
    });
});

/**
 * Drawing from the copy on a machine that is already connected (ADR 0169).
 *
 * A window's store starts empty and asks from `0`. Sent upstream as it was, that is the ACL-scoped
 * scan — the whole workspace again, on every reload, while the same rows are on this disk.
 */
describe("answering a window from the copy while connected", () => {
    const rows: Container[] = [
        {
            id: "01a00000-0000-7000-8000-0000000000f2",
            type: "directory",
            pluginId: "directory",
            parentId: null,
            sortKey: "a0",
            title: "Already on this machine",
            icon: null,
            color: null,
            ownerId: "01a00000-0000-7000-8000-0000000000aa",
            config: null,
            linkTo: null,
            hasChildren: false,
            permission: "edit",
            createdAt: "2026-09-01T10:00:00.000Z",
            updatedAt: "2026-09-01T10:00:00.000Z",
            deletedAt: null
        }
    ];

    /** `FakeServer` welcomes everybody as `"u"`, so a copy that says `"u"` is this account's. */
    async function connectedWithCopy(server: FakeServer, account: string): Promise<void> {
        session.setServerUrl(`http://127.0.0.1:${server.port}`);
        await server.start();
        gateway.close();
        await origin.stop();
        gateway = new SyncGateway({
            session,
            documents,
            log,
            containers: {
                since: () => 42,
                account: () => account,
                apply: async () => {},
                held: async () => rows
            }
        });
        const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
        origin = new LocalOrigin({ session, shell, log, store, gateway });
        running = await origin.start();
    }

    it("hands the window the copy, and asks the server only from where the copy stands", async () => {
        const server = new FakeServer(await reservePort());
        await connectedWithCopy(server, "u");
        try {
            const socket = await openWindow();
            await until(() => gateway.online, "the app to be welcomed by the server");
            server.copyWatermark = 43;

            const answer = nextJson(
                socket,
                (message) => message.type === "containers" && (message.rows as unknown[]).length > 0
            );
            const level = nextJson(socket, (message) => message.type === "containers" && message.complete === true);
            socket.send(JSON.stringify({ channel: "sync", type: "containersSince", since: 0 }));
            const frame = await answer;
            expect((frame.rows as Container[]).map((row) => row.id)).toEqual([rows[0]!.id]);
            // Drawn from the disk and not called the whole answer: a copy is written behind the frames
            // that fill it, so `complete` stays the server's word.
            expect(frame.complete).toBe(false);
            expect((await level).watermark).toBe(43);

            await until(() => server.copiesAsked.length >= 2, "the window's question to reach the server");
            // Never `0`: that is the scan, and the copy already holds what the scan would send.
            expect(server.copiesAsked).toEqual([42, 42]);
            socket.close();
        } finally {
            await server.stop();
        }
    });

    it("uses no copy that belongs to another account, and asks from nothing", async () => {
        const server = new FakeServer(await reservePort());
        await connectedWithCopy(server, "somebody-else");
        try {
            const socket = await openWindow();
            await until(() => gateway.online, "the app to be welcomed by the server");
            let drawn = 0;
            socket.on("message", (data: Buffer, isBinary: boolean) => {
                if (isBinary) {
                    return;
                }
                const message = JSON.parse(data.toString("utf8")) as { type?: string; rows?: unknown[] };
                if (message.type === "containers" && (message.rows?.length ?? 0) > 0) {
                    drawn += 1;
                }
            });

            socket.send(JSON.stringify({ channel: "sync", type: "containersSince", since: 0 }));
            await until(() => server.copiesAsked.length >= 2, "the window's question to reach the server");
            // The window's own `0`, which the server answers for whoever it welcomed — the copy on
            // this disk is somebody else's, and a feed from its watermark would never send this
            // account its own rows.
            expect(server.copiesAsked).toEqual([42, 0]);
            expect(drawn).toBe(0);
            socket.close();
        } finally {
            await server.stop();
        }
    });
});

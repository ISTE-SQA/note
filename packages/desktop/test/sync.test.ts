import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { WebSocket, WebSocketServer } from "ws";
import { clientMessageSchema, decodeBinaryFrame, encodeBinaryFrame, encodeVersion, wsCloseCodes } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { offlineTokenPrefix, Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { SyncGateway } from "../src/sync/gateway.js";
import type { GatewayTiming } from "../src/sync/gateway/timing.js";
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
    /**
     * The only token this server accepts, if it is fussy.
     *
     * The platform is: an access token is good for minutes, and after that the socket is closed with
     * `4002`. A stand-in that welcomes anything cannot reproduce the fifteen-minute outage that put
     * this here.
     */
    accepts: string | undefined;
    /** How long a hello waits before it is welcomed: a slow handshake, over a VPN or to a busy server. */
    welcomeDelayMs = 0;
    /** How many times this server has welcomed somebody, which is how a test counts reconnections. */
    welcomes = 0;
    /** When each socket was opened to this server, which is how a test times a redial. */
    readonly dialledAt: number[] = [];
    /** Run when a ping arrives, before it is answered. */
    onPing: (() => void) | undefined;
    /** Frames to answer `containersSince` with, in order. */
    containerFrames: unknown[] = [];
    /** Every container somebody subscribed to, in order. */
    readonly subscribes: string[] = [];
    /** Containers this server will not open: gone, or not this account's. */
    readonly refuses = new Set<string>();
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
            this.dialledAt.push(Date.now());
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
                    const welcome = (): void => {
                        if (socket.readyState !== WebSocket.OPEN) {
                            return;
                        }
                        this.welcomes += 1;
                        socket.send(
                            JSON.stringify({
                                channel: "system",
                                type: "welcome",
                                userId: "u",
                                serverTime: new Date().toISOString(),
                                pluginRegistryVersion: 1
                            })
                        );
                    };
                    if (this.welcomeDelayMs > 0) {
                        setTimeout(welcome, this.welcomeDelayMs);
                    } else {
                        welcome();
                    }
                    return;
                }
                if (message.type === "containersSince") {
                    for (const frame of this.containerFrames) {
                        socket.send(JSON.stringify(frame));
                    }
                    return;
                }
                if (message.type === "ping") {
                    this.onPing?.();
                    socket.send(JSON.stringify({ channel: "system", type: "pong" }));
                    return;
                }
                if (message.type === "subscribe" && message.containerId) {
                    this.subscribes.push(message.containerId);
                    if (this.refuses.has(message.containerId)) {
                        // `SyncService.subscribe`, for a container the ACL does not resolve.
                        socket.send(
                            JSON.stringify({
                                channel: "sync",
                                type: "syncError",
                                containerId: message.containerId,
                                kind: message.kind ?? "content",
                                code: "forbidden",
                                message: "No access to this container"
                            })
                        );
                        return;
                    }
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

    /** Closes every socket this server holds with a close code, as the platform's gateway does. */
    closeAll(code: number): void {
        this.sockets?.clients.forEach((client) => client.close(code, ""));
    }

    /** Pushes a frame to every socket this server holds, as the platform pushes a change. */
    push(frame: unknown): void {
        this.sockets?.clients.forEach((client) => client.send(JSON.stringify(frame)));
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

/** The same wiring as `beforeEach`, with the gateway's clocks shortened so a test can run them. */
async function rebuildWith(
    timing: Partial<GatewayTiming>,
    extra: Partial<ConstructorParameters<typeof SyncGateway>[0]> = {}
): Promise<void> {
    gateway.close();
    await origin.stop();
    gateway = new SyncGateway({ session, documents, log, timing, ...extra });
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({ session, shell, log, store, gateway });
    running = await origin.start();
}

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
     * An offline edit survives its window: the edit is durable the moment it reaches this process, so the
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

describe("a document the server will not open", () => {
    /**
     * A chat draft the server had deleted kept its room broken for good (2026-11-06): the window was
     * told "subscribed" by this process, every keystroke was forwarded and refused, and the document
     * was asked for again on every reconnection. The copy has to let go of it.
     */
    it("is let go of, and not asked for again on the next connection", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        let server = new FakeServer(port);
        server.refuses.add(containerId);
        await server.start();
        const gone: string[] = [];
        await rebuildWith({}, { onContainerGone: (id) => gone.push(id) });

        try {
            const socket = await openWindow();
            await until(() => gateway.online, "the app to be welcomed by the server");
            const refusal = nextJson(socket, (message) => message.type === "syncError");
            socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId, kind: "content" }));
            // The window is told what the server said, as before.
            expect((await refusal).code).toBe("forbidden");
            await until(() => gone.includes(containerId), "the copy to let go of the container");

            // A new connection re-establishes every subscription this process holds — and this is no
            // longer one of them.
            await server.stop();
            await until(() => !gateway.online, "the app to notice the server went");
            server = new FakeServer(port);
            await server.start();
            await until(() => gateway.online, "the app to be welcomed again", 30_000);
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(server.subscribes).not.toContain(containerId);
            socket.close();
        } finally {
            await server.stop();
        }
    });

    it("is not let go of when only an update was refused", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        await server.start();
        const gone: string[] = [];
        await rebuildWith({}, { onContainerGone: (id) => gone.push(id) });

        try {
            const socket = await openWindow();
            await until(() => gateway.online, "the app to be welcomed by the server");
            socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId, kind: "content" }));
            await until(() => server.subscribes.includes(containerId), "the subscribe to reach the server");
            await new Promise((resolve) => setTimeout(resolve, 200));
            // A transcript nobody may rewrite, say: refused, and still there.
            server.push({
                channel: "sync",
                type: "syncError",
                containerId,
                kind: "content",
                code: "forbidden",
                message: "This transcript is the platform's to write"
            });
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(gone).toEqual([]);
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
    /**
     * The Android app off the screen on a metered connection (ADR 0211): nothing goes to the server,
     * not even the socket's live updates, and a window still there is answered from the copy.
     */
    it("stays off the network while held, and dials again when released", async () => {
        await rebuildWith({ nudgeFloorMs: 50, staleAttemptMs: 100 });
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        server.accepts = "fresh-token";
        await server.start();

        try {
            const socket = await openWindow("fresh-token");
            await until(() => gateway.online, "the app to dial");

            gateway.hold(true);
            await until(() => !gateway.online, "the socket to go down");
            const seen = server.tokensSeen.length;
            // Neither a new token nor an HTTP answer (the two things that dial at once) gets past it.
            await new Promise((resolve) => setTimeout(resolve, 150));
            socket.send(JSON.stringify({ channel: "system", type: "reauth", accessToken: "another-token" }));
            await new Promise((resolve) => setTimeout(resolve, 150));
            gateway.serverAnswered();
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(gateway.online).toBe(false);
            expect(server.tokensSeen.length).toBe(seen);

            // The newest token is what a released socket dials with.
            socket.send(JSON.stringify({ channel: "system", type: "reauth", accessToken: "fresh-token" }));
            await new Promise((resolve) => setTimeout(resolve, 50));
            gateway.hold(false);
            await until(() => gateway.online, "the app to dial again once released");
            socket.close();
        } finally {
            gateway.hold(false);
            await server.stop();
        }
    });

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
    /**
     * **A slow handshake was killed by every HTTP answer, for as long as the app ran** (2026-09-16).
     *
     * Reported as the app falling back into "reconnecting" and staying there while every request —
     * and a reload — went through. `serverAnswered` replaced any attempt more than two seconds old,
     * the origin calls it on every answer from the server, and a window never stops producing those:
     * the probe alone is every four seconds, a copy's walk many a second. So a handshake that needed
     * more than two seconds — TLS through a VPN, a busy server, this process busy copying — was
     * abandoned just before it would have been welcomed, and replaced by another that met the same end.
     */
    it("lets a slow handshake finish while the server keeps answering HTTP", async () => {
        await rebuildWith({ nudgeFloorMs: 50, staleAttemptMs: 3_000, openTimeoutMs: 6_000 });
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        server.welcomeDelayMs = 400;
        await server.start();
        // The origin's side of it: an answer from the server every 100 ms, as a busy window gives.
        const answering = setInterval(() => gateway.serverAnswered(), 100);

        try {
            const socket = await openWindow();
            await until(() => gateway.online, "the app to be welcomed despite the HTTP traffic", 3_000);
            expect(server.welcomes).toBe(1);
            socket.close();
        } finally {
            clearInterval(answering);
            await server.stop();
        }
    });

    /**
     * **A busy process is not a silent server** (2026-09-16).
     *
     * The heartbeat's deadline is a timer, and a timer that could not run on time — because this
     * process was writing a copy — fires with the server's answer still unread in the socket. It used
     * to drop the socket there, and the next connection asked for the whole push again, which made the
     * process busy again. Here the stall is the fake server's: it holds the event loop before it answers
     * a ping, which is the same loop the gateway's timer is waiting in.
     */
    it("does not drop the socket because this process was too busy to hear the pong", async () => {
        await rebuildWith({ heartbeatMs: 100, pongTimeoutMs: 150, stallSlackMs: 100 });
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        await server.start();

        try {
            const socket = await openWindow();
            await until(() => gateway.online, "the app to be welcomed");
            let stalls = 0;
            server.onPing = () => {
                if (stalls < 2) {
                    stalls += 1;
                    const heldUntil = Date.now() + 700;
                    while (Date.now() < heldUntil) {
                        // The event loop, held — as a long synchronous write holds it.
                    }
                }
            };
            await until(() => stalls === 2, "two stalls to have happened");
            await new Promise((resolve) => setTimeout(resolve, 500));
            expect(gateway.online).toBe(true);
            expect(server.welcomes).toBe(1);
            socket.close();
        } finally {
            await server.stop();
        }
    });

    /**
     * **The newest token is the one dialled with.** The first window is often the hidden one a closed
     * app keeps, whose shell has no reason to refresh a credential nobody is using — and it was the
     * one chosen, so a fresh token from the window somebody was looking at was passed over.
     */
    it("dials with the newest token a window has offered, not the first window's", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        server.accepts = "fresh-token";
        await server.start();

        try {
            const hidden = await openWindow("expired-token");
            await until(() => server.tokensSeen.includes("expired-token"), "the app to try the first token");
            const visible = await openWindow("fresh-token");
            await until(() => gateway.online, "the app to be welcomed with the newer token");
            expect(server.tokensSeen.at(-1)).toBe("fresh-token");
            hidden.close();
            visible.close();
        } finally {
            await server.stop();
        }
    });

    /**
     * **Pushed batches go into the copy one after another.** Each writes the push's watermark when it
     * is done, so two applied at once let a short one finish ahead of a long one in front of it — and
     * wrote a watermark past rows that were not in yet.
     */
    it("applies pushed batches in order, one at a time", async () => {
        const events: string[] = [];
        let inFlight = 0;
        let overlapped = false;
        await rebuildWith(
            {},
            {
                containers: {
                    since: () => 0,
                    apply: async (batch) => {
                        inFlight += 1;
                        overlapped ||= inFlight > 1;
                        events.push(`start ${batch.watermark}`);
                        // The first batch is the slow one, which is the order that went wrong.
                        await new Promise((resolve) => setTimeout(resolve, batch.watermark === 1 ? 150 : 5));
                        events.push(`end ${batch.watermark}`);
                        inFlight -= 1;
                    }
                }
            }
        );
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        server.containerFrames = [1, 2].map((watermark) => ({
            channel: "sync",
            type: "containers",
            rows: [],
            removed: [],
            documents: [],
            watermark,
            complete: watermark === 2
        }));
        await server.start();

        try {
            const socket = await openWindow();
            await until(() => events.length === 4, "both batches to be applied");
            expect(overlapped).toBe(false);
            expect(events).toEqual(["start 1", "end 1", "start 2", "end 2"]);
            socket.close();
        } finally {
            await server.stop();
        }
    });

    it("passes a pushed batch to the windows only once the copy has it, without its documents (ADR 0135)", async () => {
        /*
         * The copy answers a window's reads now, connected or not, so a window that heard of a change
         * before the copy had it would read the state from before the change and draw it as current.
         * The documents a batch names are said separately, once their updates are here.
         */
        let appliedAt = 0;
        await rebuildWith(
            {},
            {
                containers: {
                    since: () => 0,
                    apply: async () => {
                        await new Promise((resolve) => setTimeout(resolve, 150));
                        appliedAt = Date.now();
                    }
                }
            }
        );
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        server.containerFrames = [
            {
                channel: "sync",
                type: "containers",
                rows: [],
                removed: [],
                documents: [{ containerId, kind: "content" }],
                references: [],
                watermark: 7,
                complete: true
            }
        ];
        await server.start();

        try {
            const socket = await openWindow();
            const frame = await nextJson(socket, (message) => message.type === "containers");
            const heardAt = Date.now();
            expect(appliedAt).toBeGreaterThan(0);
            expect(heardAt).toBeGreaterThanOrEqual(appliedAt);
            expect(frame.documents).toEqual([]);
            expect(frame.watermark).toBe(7);
            socket.close();
        } finally {
            await server.stop();
        }
    });

    it("tells the windows once when a document changes on this machine (ADR 0135)", async () => {
        const socket = await openWindow();
        const notice = nextJson(
            socket,
            (message) =>
                message.type === "containers" &&
                Array.isArray(message.documents) &&
                (message.documents as { containerId: string }[]).some((doc) => doc.containerId === containerId)
        );
        // Two updates in a burst, as somebody typing or a walk's snapshots arrive.
        const doc = new LoroDoc();
        const text = doc.getText("content");
        const before = doc.oplogVersion();
        text.insert(0, "one");
        doc.commit();
        documents.apply(containerId, "content", doc.export({ mode: "update", from: before }));
        const middle = doc.oplogVersion();
        text.insert(3, " two");
        doc.commit();
        documents.apply(containerId, "content", doc.export({ mode: "update", from: middle }));

        const frame = await notice;
        expect(frame.live).toBe(true);
        expect(frame.rows).toEqual([]);
        expect(frame.documents).toEqual([{ containerId, kind: "content" }]);
        socket.close();
    });

    /*
     * The server closes with `resync` after a gap on the bus between its instances, so that clients
     * catch up on what they missed. On the backoff's ladder that was half a second to a second at
     * best; it is a request from a server that is up, and is answered within the jitter.
     */
    it("dials again within moments when the server closes with resync, not on the backoff", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        await server.start();
        try {
            const socket = await openWindow();
            await until(() => server.welcomes === 1, "the first welcome");
            const closedAt = Date.now();
            server.closeAll(wsCloseCodes.resync);
            await until(() => server.dialledAt.length === 2, "the redial");
            // The ladder's first rung is at least 500 ms; the resync jitter is at most 250.
            expect(server.dialledAt[1]! - closedAt).toBeLessThan(500);
            await until(() => server.welcomes === 2, "the second welcome");
            socket.close();
        } finally {
            await server.stop();
        }
    });

    it("answers the window's ping itself, with no server anywhere", async () => {
        const socket = await openWindow();
        const pong = nextJson(socket, (message) => message.type === "pong");
        socket.send(JSON.stringify({ channel: "system", type: "ping" }));
        await pong;
        socket.close();
    });
});

/**
 * What the windows hear of changes the copy took by another road than the push (2026-12-14): the
 * walk's change feed over HTTP, and the rows a sweep found this account may no longer read.
 */
describe("telling the windows what the socket did not", () => {
    const row = { id: containerId, parentId: null, title: "From the server" } as never;

    it("passes a walked page on as a catch-up while there is no socket, as this machine holds the rows", async () => {
        await rebuildWith(
            {},
            {
                containers: {
                    since: () => 0,
                    apply: async () => {},
                    asHeld: (rows) => rows.map((each) => ({ ...each, title: "Renamed here, not yet sent" }))
                }
            }
        );
        const socket = await openWindow();
        const frame = nextJson(socket, (message) => message.type === "containers");
        expect(gateway.relayWalked({ rows: [row], removed: ["gone"], watermark: 950 })).toBe(true);
        // A watermark above zero is what has a window nudge its plugins for every row (`catchUpNudges`).
        expect(await frame).toMatchObject({
            rows: [{ id: containerId, title: "Renamed here, not yet sent" }],
            removed: ["gone"],
            documents: [],
            watermark: 950
        });
        expect((await frame).live).toBeUndefined();
        // And a page with nothing in it is not a frame.
        expect(gateway.relayWalked({ rows: [], removed: [], watermark: 960 })).toBe(false);
        socket.close();
    });

    it("passes nothing on while the socket is up, because the push has told the windows already", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        await server.start();
        try {
            const socket = await openWindow();
            await until(() => gateway.online, "the socket to be welcomed");
            expect(gateway.relayWalked({ rows: [row], removed: [], watermark: 950 })).toBe(false);
            socket.close();
        } finally {
            await server.stop();
        }
    });

    it("tells the windows which containers left the copy as unreadable, with or without a socket", async () => {
        const socket = await openWindow();
        const frame = nextJson(socket, (message) => message.type === "containers");
        gateway.relayUnreadable([containerId]);
        expect(await frame).toMatchObject({ rows: [], removed: [], unreadable: [containerId], live: true });
        socket.close();
    });

    /*
     * A share gained or withdrawn while the socket was down (2026-12-14). The server's `aclChanged`
     * is what had the Shared section refreshed, and no socket means no `aclChanged`: the walk or the
     * sweep found it over HTTP, and an open sidebar went on reading the copy's old answer.
     */
    it("refreshes the shares and tells the windows when a share moved with no socket", async () => {
        const refreshed: string[] = [];
        await rebuildWith(
            {},
            {
                launchReads: {
                    refresh: async (read) => {
                        refreshed.push(read);
                        return true;
                    }
                }
            }
        );
        const socket = await openWindow();
        const unreadable = nextJson(socket, (message) => message.type === "containers");
        const told = nextJson(socket, (message) => message.type === "readChanged");
        expect(gateway.relaySharesMoved([containerId])).toBe(true);
        expect(await unreadable).toMatchObject({ unreadable: [containerId], live: true });
        expect(await told).toEqual({ channel: "notify", type: "readChanged", read: "shares" });
        // Refreshed before the window was told, so the window's re-read is answered with the new list.
        expect(refreshed).toEqual(["shares"]);
        socket.close();
    });

    it("leaves the Shared section to the server while the socket is up, but still says what was forgotten", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        await server.start();
        try {
            const socket = await openWindow();
            await until(() => gateway.online, "the socket to be welcomed");
            const unreadable = nextJson(socket, (message) => message.type === "containers" && "unreadable" in message);
            expect(gateway.relaySharesMoved([containerId])).toBe(false);
            expect(await unreadable).toMatchObject({ unreadable: [containerId] });
            socket.close();
        } finally {
            await server.stop();
        }
    });
});

/**
 * The launch reads (ADR 0135): the registry, the container types, the saved workspaces and the
 * shares, which the copy answers for its windows and this process keeps level.
 */
describe("keeping the launch reads level", () => {
    async function connected(
        refresh: (read: string) => Promise<boolean>
    ): Promise<{ server: FakeServer; socket: WebSocket; frames: Record<string, unknown>[] }> {
        await rebuildWith({}, { launchReads: { refresh } });
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const server = new FakeServer(port);
        await server.start();
        const socket = await openWindow();
        // From the window's welcome on: what the app says on connecting can beat any later listener.
        const frames: Record<string, unknown>[] = [];
        socket.on("message", (data: Buffer, isBinary: boolean) => {
            if (!isBinary) {
                frames.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
            }
        });
        await until(() => gateway.online, "the app to be welcomed by the server");
        return { server, socket, frames };
    }

    /**
     * A change made while this machine was away was pushed to nobody, and the copy answers these
     * reads without asking — so the welcome is when it checks, and a window hears of what moved.
     */
    it("checks every launch read on connecting, and tells the windows which ones moved", async () => {
        const asked: string[] = [];
        const { server, socket, frames } = await connected(async (read) => {
            asked.push(read);
            return read === "viewGroups";
        });
        try {
            await until(() => frames.some((frame) => frame.type === "readChanged"), "a window to be told");
            expect(frames.filter((frame) => frame.type === "readChanged")).toEqual([
                { channel: "notify", type: "readChanged", read: "viewGroups" }
            ]);
            expect([...asked].sort()).toEqual(["containerTypes", "plugins", "shares", "viewGroups"]);
            socket.close();
        } finally {
            await server.stop();
        }
    });

    /**
     * The copy answers the re-read a frame provokes, so a window told before the copy had the new
     * answer would ask and be given the old one — the order ADR 0135 set for rows, for these four.
     */
    it("passes a frame on only once the reads it names are refreshed in the copy", async () => {
        const refreshed: string[] = [];
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        let welcomed = false;
        const { server, socket, frames } = await connected(async (read) => {
            if (welcomed) {
                await held;
                refreshed.push(read);
            }
            return false;
        });
        welcomed = true;
        frames.length = 0;
        try {
            server.push({
                channel: "system",
                type: "pluginChanged",
                pluginId: "p",
                change: "upgraded",
                registryVersion: 2
            });
            server.push({ channel: "notify", type: "readChanged", read: "viewGroups" });
            server.push({
                channel: "system",
                type: "containerChanged",
                containerId: "01a00000-0000-7000-8000-000000000001",
                change: "aclChanged"
            });
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(frames.map((frame) => frame.type)).toEqual([]);

            release();
            await until(() => frames.length === 3, "all three frames to reach the window");
            expect([...refreshed].sort()).toEqual(["containerTypes", "plugins", "shares", "viewGroups"]);
            expect(frames.map((frame) => frame.type).sort()).toEqual([
                "containerChanged",
                "pluginChanged",
                "readChanged"
            ]);
            socket.close();
        } finally {
            await server.stop();
        }
    });
});

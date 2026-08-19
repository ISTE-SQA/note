import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { WebSocket, WebSocketServer } from "ws";
import { clientMessageSchema, decodeBinaryFrame, encodeBinaryFrame, encodeVersion } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { SyncGateway } from "../src/sync/gateway.js";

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
async function openWindow(): Promise<WebSocket> {
    const socket = new WebSocket(`ws://127.0.0.1:${running.port}/api/ws`, {
        headers: { [launchHeader]: running.secret }
    });
    socket.binaryType = "nodebuffer";
    await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
    });
    const welcomed = nextJson(socket, (message) => message.type === "welcome");
    socket.send(JSON.stringify({ channel: "system", type: "hello", accessToken: "token", clientId: "window-1" }));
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
    dir = mkdtempSync(join(tmpdir(), "note-sync-"));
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
});

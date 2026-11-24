import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LoroDoc, VersionVector } from "loro-crdt";
import { WebSocket, WebSocketServer } from "ws";
import {
    clientMessageSchema,
    decodeBinaryFrame,
    encodeBinaryFrame,
    encodeVersion,
    routes,
    type ClientRequest,
    type DocKind
} from "@note/protocol";
import { createLogger } from "../../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../../src/origin.js";
import { Session } from "../../src/session.js";
import { ShellSource } from "../../src/shell-source.js";
import { OfflineContainers } from "../../src/store/containers.js";
import { loadKey } from "../../src/store/crypto.js";
import { Outbox } from "../../src/store/outbox.js";
import { LocalStore } from "../../src/store/store.js";
import { Courier } from "../../src/sync/courier.js";
import { LocalDocuments } from "../../src/sync/documents.js";
import { SyncGateway } from "../../src/sync/gateway.js";
import { socketCaller } from "../../src/sync/upstream-calls.js";

/**
 * The three peers, built for tests that pull the middle one apart.
 *
 * `sync.test.ts` builds one of each and drives a single story. What is here is the same wiring made
 * **restartable**: the app can be killed the way a crash kills it — no flush, no negotiated close,
 * the store left exactly as the last write left it — and built again over the same files, and the
 * server can be stopped and started on the same port as many times as a test likes.
 *
 * That is the difference between testing offline sync and testing whether it *converges*, which is a
 * claim about what happens after the interruption rather than during it.
 */

export const log = createLogger({ level: "error", console: false });

/** `safeStorage` as the tests stand in for it: reversible, and enough for the sealer to be real. */
export const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

/** Whether `doc` holds operations `base` does not. The comparison a byte length cannot make. */
function beyond(doc: LoroDoc, base: VersionVector): boolean {
    const ordering = doc.oplogVersion().compare(base);
    // `undefined` means the two are concurrent, which still means there are ops the base does not have.
    return ordering === undefined || ordering > 0;
}

export async function reservePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
}

export async function until(condition: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const docKey = (containerId: string, kind: DocKind): string => `${containerId}|${kind}`;

interface ServerSubscriber {
    socket: WebSocket;
    subscriptions: Set<string>;
}

/** One update frame as the server received it, and whether it carried anything new. */
export interface ReceivedUpdate {
    containerId: string;
    kind: DocKind;
    bytes: number;
    /** True when importing it moved the server's document on. False means the peer sent nothing. */
    novel: boolean;
}

/** One call the courier made, so a test can count what the outbox actually did. */
export interface ReceivedCall {
    method: string;
    path: string;
    key: string | null;
    body: unknown;
    /** How it arrived: as an HTTP request, or as a container operation on a socket (ADR 0138). */
    via: "http" | "socket";
}

/**
 * A stand-in for the platform that is a **real Loro peer**, validates with the protocol's own schema,
 * and can be killed rather than closed.
 *
 * Killing matters more than it sounds. `close()` is a negotiation and a laptop losing its network is
 * not one, so a test that only ever closes gracefully never exercises the half of the gateway that
 * exists for a socket which simply stops answering.
 *
 * It refuses anything the protocol's schema refuses, for the reason `sync.test.ts` records: a
 * stand-in more forgiving than the thing it stands in for is a stand-in that certifies bugs.
 */
export class FakeServer {
    readonly docs = new Map<string, LoroDoc>();
    readonly updates: ReceivedUpdate[] = [];
    /** Every write that reached it, however it came. */
    readonly calls: ReceivedCall[] = [];
    /** Every read that reached it — kept apart so a test counting writes is not counting these. */
    readonly reads: ReceivedCall[] = [];
    /** Answers already given for an `Idempotency-Key`, which is what makes a replay a replay. */
    private readonly answered = new Map<string, unknown>();
    readonly rejected: string[] = [];
    private http: Server | undefined;
    private sockets: WebSocketServer | undefined;
    private readonly subscribers = new Set<ServerSubscriber>();
    /** Containers the push should name as holding documents, for the tests that use the copy. */
    documentsToAnnounce: { containerId: string; kind: DocKind }[] = [];
    /** Status to answer every write with, for the tests about a refusal. */
    answerWritesWith = 200;
    /**
     * A code to refuse every socket operation with before running it — an `error` frame, which says
     * nothing ran (ADR 0138). Such a call is not recorded, because it never happened.
     */
    refuseOperationsWith: string | undefined;
    /**
     * What is left of the budget, as the platform says it on every socket answer and on a
     * `rate_limited` refusal (ADR 0138). Fixed, because the tests ask whether it arrives, not how a
     * budget is counted — `ws/requests.ts` has its own tests for that.
     */
    readonly rate = { limit: 600, remaining: 599, resetSeconds: 42 };
    /**
     * Closes every socket on its hello as an expired access token does (`4002`), while HTTP still
     * answers — the Android app back from the background, before a window has offered a fresh token.
     */
    refuseHellos = false;

    constructor(readonly port: number) {}

    doc(containerId: string, kind: DocKind = "content"): LoroDoc {
        const key = docKey(containerId, kind);
        let doc = this.docs.get(key);
        if (!doc) {
            doc = new LoroDoc();
            this.docs.set(key, doc);
        }
        return doc;
    }

    text(containerId: string): string {
        return this.doc(containerId, "content").getText("content").toString();
    }

    /** An edit made somewhere else entirely, fanned out to whoever is watching. */
    editElsewhere(containerId: string, mutate: (doc: LoroDoc) => void, kind: DocKind = "content"): void {
        const doc = this.doc(containerId, kind);
        const before = doc.oplogVersion();
        mutate(doc);
        doc.commit();
        if (!beyond(doc, before)) {
            return;
        }
        const frame = encodeBinaryFrame(
            { channel: "sync", type: "update", containerId, kind },
            doc.export({ mode: "update", from: before })
        );
        for (const subscriber of this.subscribers) {
            if (subscriber.subscriptions.has(docKey(containerId, kind))) {
                subscriber.socket.send(frame, { binary: true });
            }
        }
    }

    async start(): Promise<void> {
        this.http = createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                const key = (request.headers["idempotency-key"] as string | undefined) ?? null;
                const answer = this.answer(request.method ?? "", request.url ?? "", key, raw, "http");
                response.writeHead(answer.status, { "content-type": "application/json" });
                response.end(JSON.stringify(answer.body));
            });
        });
        this.sockets = new WebSocketServer({ server: this.http });
        this.sockets.on("connection", (socket) => {
            socket.binaryType = "nodebuffer";
            const subscriber: ServerSubscriber = { socket, subscriptions: new Set() };
            this.subscribers.add(subscriber);
            socket.on("close", () => this.subscribers.delete(subscriber));
            socket.on("error", () => undefined);
            socket.on("message", (data: Buffer, isBinary: boolean) => this.receive(subscriber, data, isBinary));
        });
        await new Promise<void>((resolve) => this.http!.listen(this.port, "127.0.0.1", resolve));
    }

    /** One call, however it arrived — the same answer over HTTP and on the socket, as the platform's is. */
    private answer(
        method: string,
        path: string,
        key: string | null,
        raw: string,
        via: "http" | "socket"
    ): { status: number; body: unknown } {
        if (method === "GET") {
            this.reads.push({ method, path, key, body: null, via });
            return { status: 200, body: {} };
        }
        this.calls.push({ method, path, key, body: raw ? (JSON.parse(raw) as unknown) : null, via });
        if (key && this.answered.has(key)) {
            // The memo ADR 0042 asked the platform for: answered from the record, and the service
            // never hears about it a second time.
            return { status: 200, body: this.answered.get(key) };
        }
        if (this.answerWritesWith !== 200) {
            return { status: this.answerWritesWith, body: { code: "rejected", message: "no" } };
        }
        const answer = { id: "answered" };
        if (key) {
            this.answered.set(key, answer);
        }
        return { status: 200, body: answer };
    }

    /** The server going away: every socket dies where it stands, and the port stops answering. */
    async stop(): Promise<void> {
        this.dropSockets();
        this.sockets?.close();
        this.sockets = undefined;
        await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
        this.http = undefined;
    }

    /** The network going, with the port still there: sockets die and nothing is said about it. */
    dropSockets(): void {
        for (const client of this.sockets?.clients ?? []) {
            client.terminate();
        }
        this.subscribers.clear();
    }

    get connections(): number {
        return this.subscribers.size;
    }

    /** Every update frame that carried nothing the server did not already have. */
    get pointlessUpdates(): ReceivedUpdate[] {
        return this.updates.filter((update) => !update.novel);
    }

    private receive(subscriber: ServerSubscriber, data: Buffer, isBinary: boolean): void {
        if (isBinary) {
            const frame = decodeBinaryFrame(new Uint8Array(data));
            if (!frame || frame.header.type !== "update") {
                return;
            }
            const { containerId, kind } = frame.header;
            const doc = this.doc(containerId, kind);
            const before = doc.oplogVersion();
            try {
                doc.import(frame.payload);
            } catch {
                return;
            }
            const novel = beyond(doc, before);
            this.updates.push({ containerId, kind, bytes: frame.payload.length, novel });
            if (!novel) {
                return;
            }
            // What the real gateway does: everyone watching it except the peer that sent it.
            const out = encodeBinaryFrame(
                { channel: "sync", type: "update", containerId, kind },
                doc.export({ mode: "update", from: before })
            );
            for (const other of this.subscribers) {
                if (other !== subscriber && other.subscriptions.has(docKey(containerId, kind))) {
                    other.socket.send(out, { binary: true });
                }
            }
            return;
        }

        const parsed = clientMessageSchema.safeParse(JSON.parse(data.toString("utf8")));
        if (!parsed.success) {
            this.rejected.push(data.toString("utf8"));
            subscriber.socket.close(4400, "Unrecognised frame");
            return;
        }
        const message = parsed.data as {
            channel: string;
            type: string;
            containerId?: string;
            kind?: DocKind;
            version?: string;
            since?: number;
        };

        if (message.type === "hello" && this.refuseHellos) {
            subscriber.socket.close(4002, "Invalid access token");
            return;
        }
        if (message.type === "hello") {
            subscriber.socket.send(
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
        if (message.type === "ping") {
            subscriber.socket.send(JSON.stringify({ channel: "system", type: "pong" }));
            return;
        }
        if (message.type === "request") {
            // A container operation (ADR 0138), answered as its HTTP route would answer it here.
            const call = parsed.data as ClientRequest;
            if (this.refuseOperationsWith) {
                subscriber.socket.send(
                    JSON.stringify({
                        channel: "system",
                        type: "error",
                        code: this.refuseOperationsWith,
                        message: "Refused",
                        replyTo: call.id,
                        ...(this.refuseOperationsWith === "rate_limited" && { rate: this.rate })
                    })
                );
                return;
            }
            const route = routes[call.op];
            const query = call.query ? `?${new URLSearchParams(call.query).toString()}` : "";
            const path = route.pattern.replace(":id", encodeURIComponent(call.params?.id ?? "")) + query;
            const raw = call.body === undefined ? "" : JSON.stringify(call.body);
            const answer = this.answer(route.method, path, call.idempotencyKey ?? null, raw, "socket");
            subscriber.socket.send(
                JSON.stringify({
                    channel: "system",
                    type: "response",
                    replyTo: call.id,
                    status: answer.status,
                    body: answer.body,
                    rate: this.rate
                })
            );
            return;
        }
        if (message.type === "containersSince") {
            subscriber.socket.send(
                JSON.stringify({
                    channel: "sync",
                    type: "containers",
                    rows: [],
                    removed: [],
                    documents: this.documentsToAnnounce,
                    watermark: 1,
                    complete: true
                })
            );
            return;
        }
        if (message.type === "subscribe" && message.containerId) {
            const kind = message.kind ?? "content";
            subscriber.subscriptions.add(docKey(message.containerId, kind));
            const doc = this.doc(message.containerId, kind);
            let from: VersionVector | undefined;
            if (message.version) {
                try {
                    from = VersionVector.decode(Buffer.from(message.version, "base64"));
                } catch {
                    from = undefined;
                }
            }
            subscriber.socket.send(
                encodeBinaryFrame(
                    {
                        channel: "sync",
                        type: "snapshot",
                        containerId: message.containerId,
                        kind,
                        version: encodeVersion(doc.oplogVersion().encode())
                    },
                    from ? doc.export({ mode: "update", from }) : doc.export({ mode: "snapshot" })
                ),
                { binary: true }
            );
            subscriber.socket.send(
                JSON.stringify({
                    channel: "sync",
                    type: "subscribed",
                    containerId: message.containerId,
                    kind,
                    permission: "edit",
                    version: encodeVersion(doc.oplogVersion().encode())
                })
            );
            return;
        }
        if (message.type === "unsubscribe" && message.containerId) {
            subscriber.subscriptions.delete(docKey(message.containerId, message.kind ?? "content"));
        }
    }
}

export interface AppParts {
    session: Session;
    store: LocalStore;
    documents: LocalDocuments;
    gateway: SyncGateway;
    outbox: Outbox;
    courier: Courier;
    containers: OfflineContainers;
    origin: LocalOrigin;
    running: RunningOrigin;
}

/**
 * The desktop app over one directory, launchable more than once.
 *
 * {@link crash} is the interesting half. It takes the process away **without** the two things a
 * clean exit does — `documents.flush()` and a negotiated close — so what a relaunch finds is whatever
 * was actually written down at the time, which is the only honest way to ask whether an edit was
 * durable.
 */
export class App {
    private constructor(
        readonly dir: string,
        private parts: AppParts
    ) {}

    static async launch(dir: string, serverUrl: string | undefined, push = false): Promise<App> {
        const app = new App(dir, await App.build(dir, serverUrl, push));
        app.push = push;
        return app;
    }

    /** Whether this installation keeps a copy, and so asks for the container push. */
    private push = false;

    private static async build(dir: string, serverUrl: string | undefined, push = false): Promise<AppParts> {
        mkdirSync(join(dir, "bundled"), { recursive: true });
        writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");
        const session = new Session(join(dir, "session.json"), box, log);
        // Always a URL, even for the offline tests: `connectUpstream` does nothing without one, and
        // an app that can never dial is not the app being tested. A port with nothing on it is what
        // "no server" means here, which is what it means on a train.
        session.setServerUrl(serverUrl ?? "http://127.0.0.1:1");
        const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
        const store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
        const documents = new LocalDocuments(store, log);
        const outbox = new Outbox(join(dir, "outbox.sqlite"), sealer, log);
        const gateway: SyncGateway = new SyncGateway({
            session,
            documents,
            log,
            /*
             * The container read path, wired the way `main.ts` wires it (ADR 0103) — but only when a
             * test asks for it, because most of them are about the socket rather than the copy.
             *
             * The half that matters here is the last line: a document the server names is one this
             * peer adopts, which is how a machine that made no offline changes of its own comes to
             * watch a tree document at all.
             */
            ...(push && {
                containers: {
                    since: () => Number(store.meta("push.watermark") ?? 0),
                    apply: async (batch) => {
                        for (const document of batch.documents) {
                            gateway.adopt(document.containerId, document.kind);
                        }
                        store.setMeta("push.watermark", String(batch.watermark));
                        await Promise.resolve();
                    }
                }
            })
        });
        // The app's socket for container operations, wired as `core.ts` wires it (ADR 0138).
        const upstream = socketCaller(() => gateway);
        const courier = new Courier({
            session,
            outbox,
            log,
            token: () => gateway.token ?? "token",
            store,
            upstream
        });
        const containers = new OfflineContainers(store, documents, outbox, log);
        const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
        const origin = new LocalOrigin({ session, shell, log, store, gateway, containers, upstream });
        const running = await origin.start();
        return { session, store, documents, gateway, outbox, courier, containers, origin, running };
    }

    get session(): Session {
        return this.parts.session;
    }
    get store(): LocalStore {
        return this.parts.store;
    }
    get documents(): LocalDocuments {
        return this.parts.documents;
    }
    get origin(): LocalOrigin {
        return this.parts.origin;
    }

    get gateway(): SyncGateway {
        return this.parts.gateway;
    }
    get outbox(): Outbox {
        return this.parts.outbox;
    }
    get courier(): Courier {
        return this.parts.courier;
    }
    get containers(): OfflineContainers {
        return this.parts.containers;
    }
    get port(): number {
        return this.parts.running.port;
    }
    get secret(): string {
        return this.parts.running.secret;
    }

    text(containerId: string): string {
        return this.documents.open(containerId, "content").getText("content").toString();
    }

    /** Quit: what `main.ts` does on `before-quit`, flush included. */
    async quit(): Promise<void> {
        this.parts.courier.stop();
        this.parts.documents.flush();
        this.parts.gateway.close();
        await this.parts.origin.stop();
        this.parts.outbox.close();
        this.parts.store.close();
    }

    /** Power cut: nothing is flushed and nothing is negotiated. */
    async crash(): Promise<void> {
        this.parts.courier.stop();
        this.parts.gateway.close();
        await this.parts.origin.stop();
        this.parts.outbox.close();
        this.parts.store.close();
    }

    /** The same machine, started again over the same files. */
    async relaunch(serverUrl: string | undefined): Promise<void> {
        this.parts = await App.build(this.dir, serverUrl, this.push);
    }
}

/**
 * A window, which is a Loro peer in a tab.
 *
 * It does what the shell does and nothing more: hello, subscribe, send what it typed, fold in what
 * arrives. Its document is the third peer, and the one whose text a person would be looking at.
 */
export class Win {
    readonly docs = new Map<string, LoroDoc>();
    private readonly sent = new Map<string, VersionVector>();
    readonly subscribed = new Set<string>();

    private constructor(readonly socket: WebSocket) {}

    static async open(app: App, token = "token", clientId = "window-1"): Promise<Win> {
        const socket = new WebSocket(`ws://127.0.0.1:${app.port}/api/ws`, {
            headers: { [launchHeader]: app.secret }
        });
        socket.binaryType = "nodebuffer";
        await new Promise<void>((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", reject);
        });
        const win = new Win(socket);
        socket.on("error", () => undefined);
        socket.on("message", (data: Buffer, isBinary: boolean) => {
            if (!isBinary) {
                return;
            }
            const frame = decodeBinaryFrame(new Uint8Array(data));
            // A blob piece is file bytes for the app's copy, never something a window folds into a
            // document (and it has no `kind`).
            if (!frame || frame.header.type === "blob") {
                return;
            }
            const { containerId, kind } = frame.header;
            try {
                win.doc(containerId, kind).import(frame.payload);
            } catch {
                // The shell logs and carries on; so does this.
            }
        });
        const welcomed = new Promise<void>((resolve) => {
            const listener = (data: Buffer, isBinary: boolean): void => {
                if (isBinary) {
                    return;
                }
                const message = JSON.parse(data.toString("utf8")) as { type?: string };
                if (message.type === "welcome") {
                    socket.off("message", listener);
                    resolve();
                }
            };
            socket.on("message", listener);
        });
        socket.send(JSON.stringify({ channel: "system", type: "hello", accessToken: token, clientId }));
        await welcomed;
        return win;
    }

    doc(containerId: string, kind: DocKind = "content"): LoroDoc {
        const key = docKey(containerId, kind);
        let doc = this.docs.get(key);
        if (!doc) {
            doc = new LoroDoc();
            this.docs.set(key, doc);
        }
        return doc;
    }

    text(containerId: string): string {
        return this.doc(containerId).getText("content").toString();
    }

    async subscribe(containerId: string, kind: DocKind = "content"): Promise<void> {
        const acknowledged = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("no subscribed frame arrived")), 10_000);
            const listener = (data: Buffer, isBinary: boolean): void => {
                if (isBinary) {
                    return;
                }
                const message = JSON.parse(data.toString("utf8")) as { type?: string; containerId?: string };
                if (message.type === "subscribed" && message.containerId === containerId) {
                    clearTimeout(timer);
                    this.socket.off("message", listener);
                    resolve();
                }
            };
            this.socket.on("message", listener);
        });
        this.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId, kind }));
        await acknowledged;
        this.subscribed.add(docKey(containerId, kind));
    }

    /** Types, and sends exactly what has not been sent — the shell's own flush, without the debounce. */
    write(containerId: string, mutate: (doc: LoroDoc) => void, kind: DocKind = "content"): void {
        const key = docKey(containerId, kind);
        const doc = this.doc(containerId, kind);
        const base = this.sent.get(key) ?? doc.oplogVersion();
        mutate(doc);
        doc.commit();
        if (!beyond(doc, base)) {
            return;
        }
        const payload = doc.export({ mode: "update", from: base });
        this.sent.set(key, doc.oplogVersion());
        this.socket.send(encodeBinaryFrame({ channel: "sync", type: "update", containerId, kind }, payload), {
            binary: true
        });
    }

    close(): void {
        this.socket.close();
    }
}

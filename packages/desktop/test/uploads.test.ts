import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { Outbox } from "../src/store/outbox.js";
import { contentPath, LocalUploads, rowPath } from "../src/store/uploads.js";
import { Courier } from "../src/sync/courier.js";
import { tempDir } from "./harness/tmp.js";

/**
 * A file taken by this machine at once and delivered from it (ADR 0227).
 *
 * What is pinned here is the whole of what a person is promised: a picture pasted into a page is
 * answered and readable before the server has a byte of it, it gets there afterwards — after a
 * restart and with no network in between — and anything that needs the server to hold it, a chat
 * message carrying it above all, goes after it and never before.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};
const registry = JSON.stringify([{ id: "dev.note.rocketchat", deferrable: ["send"] }]);

const containerId = "01a12345-0000-7000-8000-00000000c0de";
const bytes = Buffer.from("a picture, as far as anybody here can tell");
const sha256 = createHash("sha256").update(bytes).digest("hex");

let dir: string;
let session: Session;
let store: LocalStore;
let outbox: Outbox;
let uploads: LocalUploads;
let courier: Courier;
let origin: LocalOrigin;
let running: RunningOrigin;
let upstream: Server | undefined;

/** What the stand-in platform received, in order. */
let received: { method: string; path: string; body: Buffer }[] = [];
/** Set to hold the platform's answer to a file's bytes until the test lets it go. */
let holdBytes: Promise<void> | undefined;

function serverBlob(id: string, status: "pending" | "ready") {
    return {
        id,
        sha256,
        size: bytes.byteLength,
        contentType: "image/png",
        status,
        safety: "safe",
        extractionStatus: "pending",
        createdAt: "2026-10-09T00:00:00.000Z"
    };
}

async function startServer(port: number): Promise<void> {
    received = [];
    upstream = createServer((request: IncomingMessage, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            void (async () => {
                const body = Buffer.concat(chunks);
                const path = request.url ?? "";
                received.push({ method: request.method ?? "GET", path, body });
                response.setHeader("content-type", "application/json");
                if (request.method === "POST" && path === "/api/blobs") {
                    const asked = JSON.parse(body.toString("utf8")) as { id?: string };
                    const id = asked.id ?? "01a12345-0000-7000-8000-0000000b10b0";
                    response.writeHead(201);
                    response.end(
                        JSON.stringify({
                            blob: serverBlob(id, "pending"),
                            upload: { url: `/api/blobs/${id}/content`, method: "PUT", headers: {} }
                        })
                    );
                    return;
                }
                if (request.method === "PUT" && path.startsWith("/api/blobs/")) {
                    await holdBytes;
                    const id = /^\/api\/blobs\/([^/]+)\/content/.exec(path)![1]!;
                    response.writeHead(200);
                    response.end(JSON.stringify(serverBlob(id, "ready")));
                    return;
                }
                if (path.endsWith("/rpc")) {
                    response.writeHead(200);
                    response.end(JSON.stringify({ result: { sent: true } }));
                    return;
                }
                response.writeHead(404);
                response.end(JSON.stringify({ error: { code: "not_found", message: "No such thing" } }));
            })();
        });
    });
    await new Promise<void>((resolve) => upstream!.listen(port, "127.0.0.1", resolve));
}

async function reservePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
}

/** The parts of the copy, opened over `dir` — again, for the case about a restart. */
async function open(): Promise<void> {
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    store.put("/api/plugins", { status: 200, contentType: "application/json", body: Buffer.from(registry) });
    outbox = new Outbox(join(dir, "outbox.sqlite"), sealer, log);
    uploads = new LocalUploads(store, outbox, log);
    store.keepWhile(() => uploads.keptPaths());
    courier = new Courier({
        session,
        outbox,
        log,
        token: () => "a-token",
        store,
        delivered: (item, answer) => item.method === "PUT" && uploads.delivered(item.path, answer)
    });
    const delivering = courier;
    uploads.connect(() => delivering.drain());
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({
        session,
        shell,
        log,
        store,
        uploads,
        outbox: {
            queue: outbox,
            deferrable: (pluginId, action) =>
                (JSON.parse(registry) as { id: string; deferrable: string[] }[])
                    .find((plugin) => plugin.id === pluginId)
                    ?.deferrable.includes(action) ?? false
        }
    });
    running = await origin.start();
}

async function close(): Promise<void> {
    courier.stop();
    await origin?.stop();
    outbox?.close();
    store?.close();
}

beforeEach(async () => {
    holdBytes = undefined;
    dir = tempDir("note-uploads-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");
    session = new Session(join(dir, "session.json"), box, log);
    await open();
});

afterEach(async () => {
    await close();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
    upstream = undefined;
});

const at = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, {
        ...init,
        headers: { [launchHeader]: running.secret, ...(init.headers as Record<string, string>) }
    });

/** The window's half of an upload (`lib/blobs.ts`): the ticket, then the bytes. */
async function upload(): Promise<{ id: string; put: Response }> {
    const ticket = await at("/api/blobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            containerId,
            sha256,
            size: bytes.byteLength,
            contentType: "image/png",
            role: "content",
            safety: "safe"
        })
    });
    expect(ticket.status).toBe(201);
    const { upload: target } = (await ticket.json()) as { upload: { url: string } };
    const id = /^\/api\/blobs\/([^/]+)\/content$/.exec(target.url)![1]!;
    const put = await at(`${target.url}?containerId=${containerId}`, {
        method: "PUT",
        headers: { "content-type": "image/png" },
        body: new Uint8Array(bytes)
    });
    return { id, put };
}

const send = (blobId: string): Promise<Response> =>
    at("/api/plugins/dev.note.rocketchat/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            containerId: "01a12345-0000-7000-8000-0000000000aa",
            action: "send",
            payload: { markdown: "look", attachments: [{ blobId, containerId }] }
        })
    });

describe("a file, with a server", () => {
    it("is answered and readable before the server has its bytes, and delivered after", async () => {
        const port = await reservePort();
        await startServer(port);
        session.setServerUrl(`http://127.0.0.1:${port}`);
        let release!: () => void;
        holdBytes = new Promise((resolve) => (release = resolve));

        const { id, put } = await upload();

        // Answered by this machine while the server is still being handed the bytes.
        expect(put.status).toBe(200);
        expect(((await put.json()) as { id: string; sha256: string }).sha256).toBe(sha256);
        const content = await at(`/api/blobs/${id}/content?containerId=${containerId}`);
        expect(Buffer.from(await content.arrayBuffer())).toEqual(bytes);
        const row = await at(`/api/blobs/${id}?containerId=${containerId}`);
        expect(((await row.json()) as { status: string }).status).toBe("pending");

        release();
        await courier.drain();
        const puts = received.filter((call) => call.method === "PUT");
        expect(puts).toHaveLength(1);
        expect(puts[0]!.body).toEqual(bytes);
        expect(outbox.count()).toEqual({ waiting: 0, failed: 0 });
        // The server's row is what the copy keeps from then on, for the offline read of it.
        const kept = store.get(rowPath(id, containerId));
        expect((JSON.parse(kept!.body.toString("utf8")) as { status: string }).status).toBe("ready");
    });

    it("holds a send that names the file until the file is there", async () => {
        const port = await reservePort();
        await startServer(port);
        session.setServerUrl(`http://127.0.0.1:${port}`);
        let release!: () => void;
        holdBytes = new Promise((resolve) => (release = resolve));

        const { id } = await upload();
        const sending = send(id);
        // The bytes are on their way and held there; the send must not have overtaken them.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(received.some((call) => call.path.endsWith("/rpc"))).toBe(false);

        release();
        expect((await sending).status).toBe(200);
        const order = received.map((call) => `${call.method} ${call.path.split("?")[0]}`);
        expect(order.indexOf(`PUT /api/blobs/${id}/content`)).toBeLessThan(
            order.indexOf("POST /api/plugins/dev.note.rocketchat/rpc")
        );
    });

    it("does not hold a send that names nothing on its way", async () => {
        const port = await reservePort();
        await startServer(port);
        session.setServerUrl(`http://127.0.0.1:${port}`);

        expect((await send(randomUUID())).status).toBe(200);
    });
});

describe("a file, with no server", () => {
    it("is given an id here and goes up later, ticket first, under that id", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);

        const { id, put } = await upload();
        expect(put.status).toBe(200);
        const content = await at(`/api/blobs/${id}/content?containerId=${containerId}`);
        expect(Buffer.from(await content.arrayBuffer())).toEqual(bytes);

        await startServer(port);
        await courier.drain();

        const ticket = received.find((call) => call.method === "POST" && call.path === "/api/blobs");
        expect(JSON.parse(ticket!.body.toString("utf8"))).toMatchObject({ id, containerId, sha256 });
        const order = received.map((call) => `${call.method} ${call.path.split("?")[0]}`);
        expect(order).toEqual(["POST /api/blobs", `PUT /api/blobs/${id}/content`]);
        expect(outbox.count()).toEqual({ waiting: 0, failed: 0 });
    });

    it("queues a send that names it behind it", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);

        const { id } = await upload();
        const queued = await send(id);
        expect(queued.status).toBe(202);

        await startServer(port);
        await courier.drain();
        const order = received.map((call) => `${call.method} ${call.path.split("?")[0]}`);
        expect(order).toEqual([
            "POST /api/blobs",
            `PUT /api/blobs/${id}/content`,
            "POST /api/plugins/dev.note.rocketchat/rpc"
        ]);
    });

    it("survives a restart, and the copy's size limit does not take it", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const { id } = await upload();

        // A limit nothing fits under: every answer may go, the file may not.
        store.enforce({ mode: "recent", limitBytes: 1 });
        expect(store.has(contentPath(id, containerId))).toBe(true);

        await close();
        await open();
        await startServer(port);
        await courier.drain();

        const put = received.find((call) => call.method === "PUT");
        expect(put?.body).toEqual(bytes);
    });

    it("refuses bytes that are not what the server's ticket was asked for", async () => {
        const port = await reservePort();
        await startServer(port);
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const ticket = await at("/api/blobs", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ containerId, sha256, size: bytes.byteLength, contentType: "image/png" })
        });
        const { upload: target } = (await ticket.json()) as { upload: { url: string } };

        const put = await at(`${target.url}?containerId=${containerId}`, {
            method: "PUT",
            headers: { "content-type": "image/png" },
            body: new Uint8Array(Buffer.from("something else entirely"))
        });

        expect(put.status).toBe(400);
        expect(outbox.count().waiting).toBe(0);
    });
});

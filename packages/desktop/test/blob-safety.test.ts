import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { offlineHeader } from "../src/origin/headers.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { ContainerModel } from "../src/store/model.js";
import { Outbox } from "../src/store/outbox.js";
import { Projection } from "../src/store/projection.js";
import { LocalStore } from "../src/store/store.js";
import { rowPath } from "../src/store/uploads.js";
import { Courier } from "../src/sync/courier.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { mintedOfflineToken } from "./harness/offline-token.js";
import { tempDir } from "./harness/tmp.js";

/**
 * "Mark safe" on a file, with no server (ADR 0042).
 *
 * Reported as "clicking on a pdf 'mark it safe' got me an 'this needs the server' error, this should
 * obviously not be the case". The PDF was in the copy in full, the viewer had drawn its gate from the
 * copy's row, and the one call that would have opened it was classified `server`: refused, with
 * nothing changed and nothing kept to send later. These are the three halves of the fix — the row
 * changed here, the call queued, and the queue delivered — and the online path it must not disturb.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const fileId = "01a00000-0000-7000-8000-00000000f11e";
const otherFileId = "01a00000-0000-7000-8000-00000000f11f";

/** A received PDF, as `GET /api/containers/:id/blobs` lists it: nobody has vouched for it. */
const pdf = {
    id: "01a00000-0000-7000-8000-000000000b0b",
    sha256: "a".repeat(64),
    size: 16,
    contentType: "application/pdf",
    status: "ready",
    safety: "unsafe",
    extractionStatus: "ready",
    createdAt: "2026-10-01T10:00:00.000Z"
};

const rowUrl = `/api/blobs/${pdf.id}?containerId=${fileId}`;

let dir: string;
let upstream: Server;
let answering = true;
let patches: { url: string | undefined; body: unknown; key: string | undefined }[] = [];
let session: Session;
let store: LocalStore;
let database: LocalDatabase;
let projection: Projection;
let outbox: Outbox;
let courier: Courier;
let origin: LocalOrigin;
let running: RunningOrigin;

beforeEach(async () => {
    answering = true;
    patches = [];
    upstream = createServer((request, response) => {
        if (!answering) {
            request.socket.destroy();
            return;
        }
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            response.setHeader("content-type", "application/json");
            if (request.method === "PATCH" && request.url === rowUrl) {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { safety: string };
                patches.push({
                    url: request.url,
                    body,
                    key: request.headers["idempotency-key"] as string | undefined
                });
                response.end(JSON.stringify({ ...pdf, safety: body.safety }));
                return;
            }
            if (request.url === `/api/containers/${fileId}/blobs`) {
                response.end(JSON.stringify([pdf]));
                return;
            }
            response.statusCode = 404;
            response.end(JSON.stringify({ error: { code: "not_found", message: "Not found" } }));
        });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    const upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    dir = tempDir("note-blob-safety-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");

    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    database = new LocalDatabase(dir, sealer, log);
    await database.open();
    projection = new Projection(database, store, new LocalDocuments(store, log), log);
    outbox = new Outbox(join(dir, "outbox.sqlite"), sealer, log);
    courier = new Courier({ session, outbox, log, token: () => "a-token", store });
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({
        session,
        shell,
        log,
        store,
        projection,
        model: new ContainerModel(database),
        outbox: { queue: outbox, deferrable: () => false }
    });
    running = await origin.start();
});

afterEach(async () => {
    courier.stop();
    await origin?.stop();
    await database?.close();
    outbox?.close();
    store?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

const call = (method: string, path: string, body?: unknown, bearer?: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, {
        method,
        headers: {
            [launchHeader]: running.secret,
            "content-type": "application/json",
            ...(bearer && { authorization: `Bearer ${bearer}` })
        },
        ...(body !== undefined && { body: JSON.stringify(body) })
    });

/** The file's listing copied the way the walk copies it, and then no server. */
async function copyTheFileAndDisconnect(): Promise<void> {
    expect((await call("GET", `/api/containers/${fileId}/blobs`)).status).toBe(200);
    await projection.flush();
    answering = false;
}

const safetyOf = async (path: string): Promise<unknown> =>
    ((await (await call("GET", path)).json()) as { safety: unknown }).safety;

describe("marking a file safe with no server", () => {
    it("answers with the row changed, as the server would", async () => {
        await copyTheFileAndDisconnect();

        const answer = await call("PATCH", rowUrl, { safety: "safe" });

        // A 200 and the row: the client announces `blob.safetyChanged` from exactly this, as it does
        // online, so every view of the file stops asking.
        expect(answer.status).toBe(200);
        expect(answer.headers.get(offlineHeader)).toBe("1");
        expect(await answer.json()).toEqual({ ...pdf, safety: "safe" });
    });

    it("changes the copy, so the file opens from it and goes on opening after a reload", async () => {
        await copyTheFileAndDisconnect();

        await call("PATCH", rowUrl, { safety: "safe" });

        expect(await safetyOf(rowUrl)).toBe("safe");
        const listing = (await (await call("GET", `/api/containers/${fileId}/blobs`)).json()) as { safety: string }[];
        expect(listing.map((blob) => blob.safety)).toEqual(["safe"]);
    });

    it("queues the call, and delivers it once there is a server", async () => {
        await copyTheFileAndDisconnect();

        await call("PATCH", rowUrl, { safety: "safe" });

        const queued = outbox.pending();
        expect(queued).toHaveLength(1);
        expect(queued[0]).toMatchObject({
            method: "PATCH",
            path: rowUrl,
            payload: { safety: "safe" },
            containerId: fileId
        });
        expect(patches).toHaveLength(0);

        answering = true;
        expect(await courier.drain()).toBe(true);

        expect(patches).toEqual([{ url: rowUrl, body: { safety: "safe" }, key: queued[0]!.key }]);
        expect(outbox.pending()).toHaveLength(0);
    });

    it("changes it back the same way, in order", async () => {
        await copyTheFileAndDisconnect();

        await call("PATCH", rowUrl, { safety: "safe" });
        const again = await call("PATCH", rowUrl, { safety: "unsafe" });

        expect(((await again.json()) as { safety: string }).safety).toBe("unsafe");
        expect(await safetyOf(rowUrl)).toBe("unsafe");
        expect(outbox.pending().map((item) => item.payload)).toEqual([{ safety: "safe" }, { safety: "unsafe" }]);
    });

    it("changes a file still on its way, whose row no listing has yet (ADR 0227)", async () => {
        answering = false;
        const waiting = { ...pdf, id: "01a00000-0000-7000-8000-000000000b0c", status: "pending" };
        const path = rowPath(waiting.id, fileId);
        store.put(path, { status: 200, contentType: "application/json", body: Buffer.from(JSON.stringify(waiting)) });

        const answer = await call("PATCH", path, { safety: "safe" });

        expect(answer.status).toBe(200);
        expect(await safetyOf(path)).toBe("safe");
        expect(outbox.pending()).toHaveLength(1);
    });

    it("does it with an invented session too, without asking the server it must not show that to", async () => {
        await copyTheFileAndDisconnect();
        // Up, but the window holds a token this process made: it is offline by definition (ADR 0002).
        answering = true;

        const answer = await call("PATCH", rowUrl, { safety: "safe" }, await mintedOfflineToken(session, running));

        expect(answer.status).toBe(200);
        expect(patches).toHaveLength(0);
        expect(outbox.pending()).toHaveLength(1);
    });
});

describe("what it still refuses", () => {
    it("says the copy has not got a file it has never seen, and queues nothing", async () => {
        await copyTheFileAndDisconnect();

        const answer = await call("PATCH", `/api/blobs/${pdf.id}?containerId=${otherFileId}`, { safety: "safe" });

        expect(answer.status).toBe(503);
        // Not "This needs the server", and not the `outbox` sentence either, which says it was queued.
        expect((await answer.json()) as unknown).toMatchObject({
            error: { code: "offline", message: "There is no server, and this machine has no copy of that file." },
            copyable: true
        });
        expect(outbox.pending()).toHaveLength(0);
    });

    it("refuses a body the platform would refuse, now rather than from the queue", async () => {
        await copyTheFileAndDisconnect();

        const answer = await call("PATCH", rowUrl, { safety: "maybe" });

        expect(answer.status).toBe(400);
        expect(outbox.pending()).toHaveLength(0);
        expect(await safetyOf(rowUrl)).toBe("unsafe");
    });
});

describe("when the server is there", () => {
    it("forwards the call and queues nothing, because a reachable server decides", async () => {
        await call("GET", `/api/containers/${fileId}/blobs`);

        const answer = await call("PATCH", rowUrl, { safety: "safe" });

        expect(answer.status).toBe(200);
        expect(answer.headers.get(offlineHeader)).toBeNull();
        expect(await answer.json()).toEqual({ ...pdf, safety: "safe" });
        expect(patches).toHaveLength(1);
        expect(outbox.pending()).toHaveLength(0);
    });

    it("keeps the server's answer in the copy, so the file is still safe offline (ADR 0103)", async () => {
        await call("GET", `/api/containers/${fileId}/blobs`);
        await call("PATCH", rowUrl, { safety: "safe" });
        answering = false;

        expect(await safetyOf(rowUrl)).toBe("safe");
    });
});

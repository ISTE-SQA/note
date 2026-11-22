import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ViewGroup } from "@note/protocol";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { offlineHeader } from "../src/origin/headers.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { Outbox } from "../src/store/outbox.js";
import { LocalStore } from "../src/store/store.js";
import { Courier } from "../src/sync/courier.js";
import { tempDir } from "./harness/tmp.js";

/**
 * Opening and closing a **saved workspace** with no server (ADRs 0008 and 0042).
 *
 * The bug this is for was visible and quiet at the same time. `state/layout.ts` applies every change
 * to a workspace locally before it sends — a rail that waits for a round trip before it redraws is a
 * rail that lags the click — so with no server the workspace opened, the window redrew, and a toast
 * arrived on top of it saying "This needs the server" about something that had just happened. That
 * is the half somebody reports.
 *
 * The half nobody sees is the one these tests are mostly about: the patch went nowhere. The copy
 * still held the listing as the last pass from the server left it, so a relaunch still offline drew
 * the workspace that had been closed as open, and the change was gone for good — there was nothing
 * holding it to send when a server came back.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const savedId = "01a00000-0000-7000-8000-00000000d0d0";
const otherId = "01a00000-0000-7000-8000-00000000d0d1";

let dir: string;
let session: Session;
let store: LocalStore;
let outbox: Outbox;
let origin: LocalOrigin;
let running: RunningOrigin;
let courier: Courier;
let upstream: Server | undefined;
let port: number;
let seen: { method: string | undefined; url: string | undefined; body: unknown }[] = [];

/** One saved workspace, as `GET /api/view-groups` answers it, open and empty. */
function group(id: string, name: string, open: boolean): ViewGroup {
    return {
        id,
        name,
        icon: null,
        color: null,
        pinned: true,
        open,
        sortKey: "a0",
        folder: null,
        layout: {
            nodes: [{ id: "n1", parentId: null, direction: null, size: 1, tabs: [], activeTabId: null }],
            activeNodeId: "n1"
        },
        lastActiveAt: "2026-09-01T10:00:00.000Z",
        createdAt: "2026-09-01T09:00:00.000Z",
        updatedAt: "2026-09-01T10:00:00.000Z"
    };
}

/** The listing as the walk left it in the copy, both workspaces open. */
function listingIs(groups: ViewGroup[]): void {
    store.put("/api/view-groups", {
        status: 200,
        contentType: "application/json",
        body: Buffer.from(JSON.stringify(groups))
    });
}

async function reservePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const reserved = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return reserved;
}

/** A server that records what reached it and answers every patch with the row it was sent. */
async function startServer(): Promise<void> {
    seen = [];
    upstream = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            seen.push({ method: request.method, url: request.url, body: body ? JSON.parse(body) : null });
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ ...group(savedId, "Saved", false), name: "from-the-server" }));
        });
    });
    await new Promise<void>((resolve) => upstream!.listen(port, "127.0.0.1", resolve));
}

beforeEach(async () => {
    dir = tempDir("note-workspaces-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");

    port = await reservePort();
    session = new Session(join(dir, "session.json"), box, log);
    // Configured and not listening, which is the state the app is in on a train.
    session.setServerUrl(`http://127.0.0.1:${port}`);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    outbox = new Outbox(join(dir, "outbox.sqlite"), sealer, log);
    courier = new Courier({ session, outbox, log, token: () => "a-token", store });

    listingIs([group(savedId, "Saved", true), group(otherId, "Other", true)]);

    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({
        session,
        shell,
        log,
        store,
        outbox: { queue: outbox, deferrable: () => false }
    });
    running = await origin.start();
});

afterEach(async () => {
    courier.stop();
    await origin?.stop();
    outbox?.close();
    store?.close();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
    upstream = undefined;
});

const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, {
        method,
        headers: { [launchHeader]: running.secret, "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) })
    });

const held = async (): Promise<ViewGroup[]> => (await (await call("GET", "/api/view-groups")).json()) as ViewGroup[];

describe("closing a saved workspace with no server", () => {
    it("answers the patched workspace rather than the 503 that produced the toast", async () => {
        const answer = await call("PATCH", `/api/view-groups/${savedId}`, { open: false });

        expect(answer.status).toBe(200);
        expect(answer.headers.get(offlineHeader)).toBe("1");
        const patched = (await answer.json()) as ViewGroup;
        expect(patched.id).toBe(savedId);
        expect(patched.open).toBe(false);
        // Untouched by a patch that did not mention them, which is what a PATCH means.
        expect(patched.name).toBe("Saved");
        expect(patched.pinned).toBe(true);
    });

    it("writes it into the copy, so a relaunch still offline does not find it open again", async () => {
        await call("PATCH", `/api/view-groups/${savedId}`, { open: false });

        const listing = await held();
        expect(listing.map((entry) => [entry.id, entry.open])).toEqual([
            [savedId, false],
            [otherId, true]
        ]);
    });

    it("queues it, so the server learns when there is one", async () => {
        await call("PATCH", `/api/view-groups/${savedId}`, { open: false });

        const queued = outbox.pending();
        expect(queued).toHaveLength(1);
        expect(queued[0]!.method).toBe("PATCH");
        expect(queued[0]!.path).toBe(`/api/view-groups/${savedId}`);
        expect(queued[0]!.payload).toEqual({ open: false });

        await startServer();
        await courier.drain();

        expect(seen).toEqual([{ method: "PATCH", url: `/api/view-groups/${savedId}`, body: { open: false } }]);
        expect(outbox.pending()).toHaveLength(0);
    });
});

describe("opening a saved workspace with no server", () => {
    it("stamps the one being looked at, which is how a relaunch picks the workspace to restore", async () => {
        const before = (await held()).find((entry) => entry.id === otherId)!.lastActiveAt;

        const answer = await call("PATCH", `/api/view-groups/${otherId}`, { open: true, active: true });
        const patched = (await answer.json()) as ViewGroup;

        expect(patched.open).toBe(true);
        // `active` is an instruction rather than a field: what it writes is `lastActiveAt`.
        expect(Object.keys(patched)).not.toContain("active");
        expect(Date.parse(patched.lastActiveAt)).toBeGreaterThan(Date.parse(before));
    });

    it("files it under a folder, and takes it out of one, the way the server would", async () => {
        const filed = (await (
            await call("PATCH", `/api/view-groups/${savedId}`, { folder: "  Client work  " })
        ).json()) as ViewGroup;
        expect(filed.folder).toBe("Client work");

        // Empty is not a folder name: clearing the box files the group under nothing, not under "".
        const cleared = (await (
            await call("PATCH", `/api/view-groups/${savedId}`, { folder: "" })
        ).json()) as ViewGroup;
        expect(cleared.folder).toBeNull();
    });
});

describe("what it still refuses", () => {
    it("says the copy has not got it rather than inventing a workspace it has never seen", async () => {
        const answer = await call("PATCH", `/api/view-groups/${otherId.replace(/1$/, "9")}`, { open: false });

        expect(answer.status).toBe(503);
        expect(outbox.pending()).toHaveLength(0);
        /*
         * **The sentence, not just the number.** The route is `outbox`, so the table's own words for
         * it are "This was queued and will be sent when there is one" — which is true of a patch that
         * was queued and a lie about this one. A refusal that claims to have queued something is the
         * fault this whole table exists to make impossible, one classification along.
         */
        const body = (await answer.json()) as { error: { message: string } };
        expect(body.error.message).toBe("There is no server, and this machine has no copy of that workspace.");
    });

    it("leaves creating and reordering to the server, which is where a new row is decided", async () => {
        const created = await call("POST", "/api/view-groups", { name: "New", pinned: true });
        const reordered = await call("POST", `/api/view-groups/${savedId}/reorder`, { afterId: null });

        expect(created.status).toBe(503);
        expect(reordered.status).toBe(503);
        expect(outbox.pending()).toHaveLength(0);
    });
});

describe("when the server is there", () => {
    it("forwards the patch and queues nothing, because a reachable server decides", async () => {
        await startServer();

        const answer = await call("PATCH", `/api/view-groups/${savedId}`, { open: false });

        expect(answer.status).toBe(200);
        expect(answer.headers.get(offlineHeader)).toBeNull();
        expect(((await answer.json()) as ViewGroup).name).toBe("from-the-server");
        expect(seen).toHaveLength(1);
        expect(outbox.pending()).toHaveLength(0);
    });
});

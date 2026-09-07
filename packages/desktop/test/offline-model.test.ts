import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Container } from "@note/protocol";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, offlineHeader, type RunningOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { ContainerModel } from "../src/store/model.js";
import { Projection } from "../src/store/projection.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";

/**
 * The questions the copy could never answer, asked of the copy (ADR 0061).
 *
 * This is the suite that would have caught the bug the whole change is for, so every case below is
 * one the response cache is **structurally** unable to pass: the level is copied exactly once, by the
 * URL the walk uses, and then asked for in the shapes the product actually asks in. Under URL keying
 * each of those is a different key, so each was a 503 on a machine holding every row involved.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const parent = "01a00000-0000-7000-8000-00000000cccc";
const id = (n: number) => `01a00000-0000-7000-8000-0000000000${String(n).padStart(2, "0")}`;

function container(overrides: Partial<Container> & { id: string }): Container {
    return {
        type: "document",
        pluginId: "document",
        parentId: parent,
        sortKey: "a0",
        title: "",
        icon: null,
        color: null,
        ownerId: "01a00000-0000-7000-8000-0000000000aa",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: "2026-08-17T10:00:00.000Z",
        updatedAt: "2026-08-18T10:00:00.000Z",
        deletedAt: null,
        ...overrides
    };
}

const children = [
    container({ id: id(1), title: "Bread", sortKey: "a1" }),
    container({ id: id(2), title: "apricot", sortKey: "a2" }),
    container({ id: id(3), title: "Cider", sortKey: "a3" })
];

let dir: string;
let upstream: Server;
let origin: LocalOrigin;
let running: RunningOrigin;
let store: LocalStore;
let database: LocalDatabase;
let projection: Projection;
let answering = true;

beforeEach(async () => {
    answering = true;
    upstream = createServer((request, response) => {
        if (!answering) {
            request.socket.destroy();
            return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        // The **one** URL the walk uses, and the only one this server ever answers. Everything the
        // tests ask for afterwards is a different key, which is the point.
        if (request.url === `/api/containers/${parent}/children?limit=200`) {
            response.end(JSON.stringify({ items: children, nextCursor: null }));
            return;
        }
        if (request.url === `/api/containers/${id(1)}/text`) {
            response.end(JSON.stringify({ text: "a loaf", source: "document", truncated: false }));
            return;
        }
        response.writeHead(404);
        response.end("{}");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    const upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    dir = mkdtempSync(join(tmpdir(), "note-offline-model-"));
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");

    const session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    database = new LocalDatabase(join(dir, "index.pglite"), sealer, log);
    await database.open();
    projection = new Projection(database, store, new LocalDocuments(store, log), log);
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({
        session,
        shell,
        log,
        store,
        projection,
        model: new ContainerModel(database)
    });
    running = await origin.start();
});

afterEach(async () => {
    await origin?.stop();
    await database?.close();
    store?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

const ask = (path: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, { headers: { [launchHeader]: running.secret } });

/** Copies the level exactly as the walk does — one URL, one `limit`, once — and goes offline. */
async function copyTheLevelAndDisconnect(): Promise<void> {
    const warmed = await ask(`/api/containers/${parent}/children?limit=200`);
    expect(warmed.status).toBe(200);
    // The proxy hands the response back before it writes the projection; the model is asked next.
    await projection.flush();
    answering = false;
}

describe("a level copied once", () => {
    it("answers a listing asked for with a different limit", async () => {
        await copyTheLevelAndDisconnect();

        // `?limit=500` is what mediawiki's page, rocketchat's conversation and literature's index
        // ask with. Under URL keying this key was never written by anything and never could be.
        const page = await ask(`/api/containers/${parent}/children?limit=500`);
        expect(page.status).toBe(200);
        expect(page.headers.get(offlineHeader)).toBe("1");
        expect(((await page.json()) as { items: Container[] }).items.map((item) => item.id)).toEqual([
            id(1),
            id(2),
            id(3)
        ]);
    });

    it("answers a listing asked for in an order it was never copied in", async () => {
        await copyTheLevelAndDisconnect();

        const page = await ask(`/api/containers/${parent}/children?limit=200&sort=title&dir=asc`);
        expect(page.status).toBe(200);
        expect(((await page.json()) as { items: Container[] }).items.map((item) => item.title)).toEqual([
            "apricot",
            "Bread",
            "Cider"
        ]);
    });

    it("answers a filtered listing, which is a question nothing ever copied", async () => {
        await copyTheLevelAndDisconnect();

        const page = await ask(`/api/containers/${parent}/children?limit=200&query=cid`);
        expect(((await page.json()) as { items: Container[] }).items.map((item) => item.id)).toEqual([id(3)]);
    });

    it("pages it in a size nobody fetched, cursor and all", async () => {
        await copyTheLevelAndDisconnect();

        const first = (await (await ask(`/api/containers/${parent}/children?limit=2`)).json()) as {
            items: Container[];
            nextCursor: string | null;
        };
        expect(first.items.map((item) => item.id)).toEqual([id(1), id(2)]);
        expect(first.nextCursor).toBe(id(2));

        const second = (await (
            await ask(`/api/containers/${parent}/children?limit=2&after=${first.nextCursor!}`)
        ).json()) as { items: Container[]; nextCursor: string | null };
        expect(second.items.map((item) => item.id)).toEqual([id(3)]);
        expect(second.nextCursor).toBeNull();
    });

    it("answers a batch read, whose URL no walk can ever have fetched", async () => {
        await copyTheLevelAndDisconnect();

        // The ids are assembled at render time. There is no key here that could have been filled,
        // which is why this route spent a release as a guaranteed 503 wearing the words "not copied
        // yet" — a mail's attachment cards, a whole RocketChat conversation.
        const batch = await ask(`/api/containers/batch?ids=${id(3)},${id(1)}`);
        expect(batch.status).toBe(200);
        expect(((await batch.json()) as { items: Container[] }).items.map((item) => item.id)).toEqual([id(3), id(1)]);
    });

    it("answers for one container the walk never fetched on its own", async () => {
        await copyTheLevelAndDisconnect();

        // It arrived inside its parent's listing and nowhere else, which is true of nearly every
        // container in a copy.
        const one = await ask(`/api/containers/${id(2)}`);
        expect(one.status).toBe(200);
        expect((await one.json()) as Container).toEqual(children[1]);
    });

    it("still says it cannot when it has not seen the level to its end", async () => {
        // Nothing was copied at all: no listing, no rows.
        answering = false;

        const page = await ask(`/api/containers/${parent}/children?limit=200`);
        expect(page.status).toBe(503);
        expect(page.headers.get(offlineHeader)).toBe("1");
        // "Not copied yet" and "this needs the server" are different sentences, and only one of them
        // is worth waiting on. See `store/offline.ts`.
        expect((await page.json()) as { copyable: boolean }).toMatchObject({ copyable: true });
    });

    it("answers with what has arrived, not with what has been written down", async () => {
        /*
         * **No `projection.flush()` anywhere in this test**, and that is the whole assertion.
         *
         * The projection batches on a 750 ms timer, because PGlite is single-connection. That was
         * free while it only fed search and stopped being free when it started answering reads: a
         * pass finishes, the window reloads, and the sidebar draws the level as it was *before* the
         * pass, because its rows are still in the queue. Caught in `e2e-offline`, where the listing
         * was answered 320 ms before the drain that would have put the new container in it — and the
         * response cache never had the problem, because `store.put` is synchronous.
         */
        const warmed = await ask(`/api/containers/${parent}/children?limit=200`);
        expect(warmed.status).toBe(200);
        answering = false;

        const page = await ask(`/api/containers/${parent}/children?limit=500`);
        expect(page.status).toBe(200);
        expect(((await page.json()) as { items: Container[] }).items).toHaveLength(3);
    });

    it("keeps the platform's own text projection for a container", async () => {
        await ask(`/api/containers/${id(1)}/text`);
        await projection.flush();
        answering = false;

        const text = await ask(`/api/containers/${id(1)}/text`);
        expect(text.status).toBe(200);
        expect(await text.json()).toEqual({ text: "a loaf", source: "document", truncated: false });
    });
});

import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ContainerTree } from "@note/container-model";
import { LoroDoc } from "loro-crdt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { copyFirstHeader, fromCopyHeader, offlineHeader } from "../src/origin/headers.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { OfflineContainers } from "../src/store/containers.js";
import { forgetContainer } from "../src/store/forget.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { ContainerModel } from "../src/store/model.js";
import { Projection } from "../src/store/projection.js";
import { Outbox } from "../src/store/outbox.js";
import { LocalStore } from "../src/store/store.js";
import { Courier } from "../src/sync/courier.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { mintedOfflineToken } from "./harness/offline-token.js";
import { tempDir } from "./harness/tmp.js";

/**
 * Making, renaming, moving and deleting a container with no server (ADR 0042).
 *
 * The hole this closes is a specific one: before it, somebody offline could write *in* a note and
 * could not make one. What makes it possible is two things built for other reasons — the tree is a
 * CRDT (ADR 0003) and a caller may choose a container's id (ADR 0045) — so what is queued is not an
 * intent but the call itself, with the id already decided.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const rootId = "01a00000-0000-7000-8000-0000000000ff";
const folderId = "01a00000-0000-7000-8000-00000000aaaa";

let dir: string;
let session: Session;
let store: LocalStore;
let documents: LocalDocuments;
let outbox: Outbox;
let origin: LocalOrigin;
let running: RunningOrigin;
let courier: Courier;
let database: LocalDatabase;
let projection: Projection;
let upstream: Server | undefined;
let made: unknown[] = [];

async function startServer(port: number): Promise<void> {
    made = [];
    upstream = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            made.push({ method: request.method, url: request.url, body: body ? JSON.parse(body) : null });
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ id: "made-by-the-server" }));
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

beforeEach(async () => {
    dir = tempDir("note-structure-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");

    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl("http://127.0.0.1:1");
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    documents = new LocalDocuments(store, log);
    outbox = new Outbox(join(dir, "outbox.sqlite"), sealer, log);
    courier = new Courier({ session, outbox, log, token: () => "a-token", store });

    // The tree document this peer holds, as the server would have handed it over.
    const peer = new LoroDoc();
    const tree = new ContainerTree(peer, rootId);
    tree.root();
    tree.place(folderId, rootId);
    peer.commit();
    documents.apply(rootId, "tree", peer.export({ mode: "snapshot" }));

    // The registry the shell fetched while there was a server, so a container made offline knows
    // which plugin owns its type.
    store.put("/api/container-types", {
        status: 200,
        contentType: "application/json",
        body: Buffer.from(JSON.stringify([{ type: "document", pluginId: "dev.note.document" }]))
    });

    store.put(`/api/containers/${folderId}`, {
        status: 200,
        contentType: "application/json",
        body: Buffer.from(
            JSON.stringify({ id: folderId, type: "directory", title: "Project", parentId: rootId, ownerId: "me" })
        )
    });

    /*
     * The database, the projection and the model — because `main.ts` never builds one of these
     * without the others. They are all inside the block that constructs the local copy, so a test
     * that left them out would be exercising a wiring the product does not ship, and would have gone
     * on passing after container reads moved off the URL key. See `store/model.ts`.
     */
    database = new LocalDatabase(dir, sealer, log);
    await database.open();
    projection = new Projection(database, store, documents, log);

    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    const model = new ContainerModel(database);
    origin = new LocalOrigin({
        session,
        shell,
        log,
        store,
        projection,
        model,
        // The rows as well as the cache: since ADR 0135 the shell no longer fetches a container, so
        // for anything this machine did not itself make, the cache holds nothing to read a parent from.
        containers: new OfflineContainers(store, documents, outbox, log, projection, model),
        // As `core.ts` wires them: the same queue the offline writes go into, and the same forget.
        outbox: { queue: outbox, deferrable: () => false },
        forget: (id) => forgetContainer(id, store, projection, documents)
    });
    running = await origin.start();
});

afterEach(async () => {
    courier.stop();
    await origin?.stop();
    await database?.close();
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

interface Container {
    id: string;
    title: string;
    parentId: string | null;
    sortKey: string;
}

/**
 * The sidebar's own question, which is not "did that work" but "what is in here now".
 *
 * Making a container offline used to write it under its own path and stop there, so the very next
 * thing the tree does — refetch the parent's children, which is how a new row is drawn at all — was
 * answered out of the copy with the listing from **before**, and the row was simply not there. With
 * no server there is nothing that would ever have corrected it. What it looked like from outside was
 * a create that had silently failed, on the one code path where a person cannot try again.
 */
describe("the level a container was made in", () => {
    /** What the walk kept while there was a server: the folder, listed, empty. */
    /**
     * A level in the copy, put there **the way one gets there**: through the projection.
     *
     * This used to write straight into the response cache, under the path with `limit` stripped out
     * of it, because that was the key the copy used. Nothing in the product ever writes that way —
     * a listing reaches the copy by being absorbed on its way through the proxy — and once container
     * reads moved onto rows (`store/model.ts`) the difference stopped being cosmetic: a level the
     * cache holds and the model has never seen is a level the model correctly declines to answer.
     * So the fixture goes in as the walk's own answer, at the walk's own URL, and both halves of the
     * copy learn it.
     */
    async function listingIs(items: unknown[]): Promise<void> {
        const path = `/api/containers/${folderId}/children?limit=200`;
        const body = Buffer.from(JSON.stringify({ items, nextCursor: null }));
        store.put(path, { status: 200, contentType: "application/json", body });
        projection.absorb("application/json", body, path);
        await projection.flush();
    }

    /**
     * **Asked the way the product asks it.** Every real caller sends a `limit`, and they do not agree
     * on the number: the sidebar and the directory plugin page with 200, while `editor-document`'s
     * block source and three plugin views ask for 500. A test that asked with a bare
     * `/children` — as this one did at first — passes against a copy no reader can actually use, and
     * that is exactly what shipped: a directory made offline whose contents came back 503.
     */
    const childrenOf = async (id: string, limit = 500): Promise<{ items: Container[] }> =>
        (await (await call("GET", `/api/containers/${id}/children?limit=${limit}`)).json()) as {
            items: Container[];
        };

    it("lists what was just made in it", async () => {
        await listingIs([]);
        const made = (await (
            await call("POST", "/api/containers", { type: "document", parentId: folderId, title: "Offline note" })
        ).json()) as Container;

        const page = await childrenOf(folderId);
        expect(page.items.map((item) => item.id)).toEqual([made.id]);
        expect(page.items[0]?.title).toBe("Offline note");
    });

    it("keeps the listing when the parent has never been listed", async () => {
        const made = (await (
            await call("POST", "/api/containers", { type: "document", parentId: folderId, title: "First one" })
        ).json()) as Container;

        expect((await childrenOf(folderId)).items.map((item) => item.id)).toEqual([made.id]);
    });

    it("says the parent has something in it, so the row gets a chevron", async () => {
        await listingIs([]);
        store.put(`/api/containers/${folderId}`, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify({ id: folderId, type: "directory", title: "Project", hasChildren: false }))
        });

        await call("POST", "/api/containers", { type: "document", parentId: folderId, title: "Something" });

        const parent = (await (await call("GET", `/api/containers/${folderId}`)).json()) as {
            hasChildren: boolean;
        };
        expect(parent.hasChildren).toBe(true);
    });

    it("shows the new title after a rename, not the one it was made with", async () => {
        await listingIs([]);
        const made = (await (
            await call("POST", "/api/containers", { type: "document", parentId: folderId, title: "New Document" })
        ).json()) as Container;

        await call("PATCH", `/api/containers/${made.id}`, { title: "The one I meant" });

        expect((await childrenOf(folderId)).items[0]?.title).toBe("The one I meant");
    });

    it("stops listing one that was deleted", async () => {
        const made = (await (
            await call("POST", "/api/containers", { type: "document", parentId: folderId, title: "Gone" })
        ).json()) as Container;
        // Stated rather than inherited from the create above, so that this is a test about the
        // delete: the row is in the level, and the question is whether taking it away takes it out.
        await listingIs([made]);

        expect((await call("DELETE", `/api/containers/${made.id}`)).status).toBe(204);

        expect((await childrenOf(folderId)).items).toEqual([]);
    });

    /** A server that has none of the containers it is asked about. */
    async function serverWithNothing(): Promise<void> {
        const port = await reservePort();
        upstream = createServer((request, response) => {
            request.resume();
            request.on("end", () => {
                response.writeHead(404, { "content-type": "application/json" });
                response.end(JSON.stringify({ error: { code: "not_found", message: "Container not found" } }));
            });
        });
        await new Promise<void>((resolve) => upstream!.listen(port, "127.0.0.1", resolve));
        session.setServerUrl(`http://127.0.0.1:${port}`);
    }

    /**
     * A chat draft the server had already deleted stayed in this machine's copy (2026-11-06), so the
     * room's composer bound to it on every visit and the room never worked again. Deleting it was
     * answered 404 and changed nothing here.
     */
    it("stops listing one the server says does not exist", async () => {
        const made = (await (
            await call("POST", "/api/containers", { type: "document", parentId: folderId, title: "Gone upstream" })
        ).json()) as Container;
        // Its create went out, and the server has since let go of it without this machine hearing.
        for (const item of outbox.pending()) {
            outbox.remove(item.id);
        }

        await serverWithNothing();
        expect((await call("DELETE", `/api/containers/${made.id}`)).status).toBe(404);
        await projection.flush();

        // Read back out of the copy, which is where the windows read it.
        session.setServerUrl("http://127.0.0.1:1");
        expect((await childrenOf(folderId)).items).toEqual([]);
    });

    it("keeps one this machine made and has not delivered yet, whatever the server says", async () => {
        const made = (await (
            await call("POST", "/api/containers", { type: "document", parentId: folderId, title: "Not there yet" })
        ).json()) as Container;

        await serverWithNothing();
        expect((await call("PATCH", `/api/containers/${made.id}`, { title: "Renamed" })).status).toBe(404);
        await projection.flush();

        session.setServerUrl("http://127.0.0.1:1");
        expect((await childrenOf(folderId)).items.map((item) => item.id)).toEqual([made.id]);
    });

    /**
     * A directory made offline opened a pane that said it could not load its contents: the emptiest
     * container there is, reporting a failure to be empty. Nothing had ever answered for a listing of
     * something that did not exist a moment ago, so the copy said 503 — which is the honest answer for
     * a container it has never seen, and the wrong one for the container it has just made.
     */
    it("answers for the new container's own contents instead of failing", async () => {
        const made = (await (
            await call("POST", "/api/containers", { type: "directory", parentId: folderId, title: "Offline dir" })
        ).json()) as Container;

        // Every limit any caller in the product actually uses, and the bare form as well. The first
        // version of this asked only the bare form, which is the one shape nothing in the product
        // sends: the pane that opens on a new directory asks with a limit and was told 503.
        for (const query of ["", "?limit=200", "?limit=500", "?limit=1"]) {
            const response = await call("GET", `/api/containers/${made.id}/children${query}`);
            expect(response.status, `children${query} should be answered from the copy`).toBe(200);
            expect(((await response.json()) as { items: Container[] }).items).toEqual([]);
        }
    });

    /**
     * The same question asked with two different page sizes is one row, not two.
     *
     * This is the whole of the bug the first version of this shipped with. `limit` is the caller's
     * preference and says nothing about the answer, so keying on it meant the sidebar (200) filling a
     * row that `editor-document` (500) would never read — and offline a miss is not a re-fetch, it is
     * "this machine does not have a copy of this" under a container the person is looking at.
     */
    it("answers whatever limit the caller asks with, from the one stored level", async () => {
        await listingIs([]);
        const made = (await (
            await call("POST", "/api/containers", { type: "document", parentId: folderId, title: "Either way" })
        ).json()) as Container;

        for (const limit of [1, 200, 500]) {
            const page = await childrenOf(folderId, limit);
            expect(
                page.items.map((item) => item.id),
                `limit=${limit}`
            ).toEqual([made.id]);
        }
    });
});

describe("making a container with no server", () => {
    it("answers with a container the shell cannot tell from the server's", async () => {
        const response = await call("POST", "/api/containers", {
            type: "document",
            parentId: folderId,
            title: "On the train"
        });

        expect(response.status).toBe(200);
        expect(response.headers.get(offlineHeader)).toBe("1");
        const made = (await response.json()) as Container;
        expect(made.title).toBe("On the train");
        expect(made.parentId).toBe(folderId);
        expect(made.id).toMatch(/^[0-9a-f-]{36}$/);
        expect((made as unknown as { pluginId: string }).pluginId).toBe("dev.note.document");

        // And it is readable, because it was written where the server's answer would have been.
        const read = await call("GET", `/api/containers/${made.id}`);
        expect(((await read.json()) as Container).title).toBe("On the train");
    });

    /**
     * The id is decided here, so what is queued is the **call** rather than an intent. When it is
     * finally made, the row appears where the tree document already says it is.
     */
    it("puts it in the tree document and queues the call that makes the row", async () => {
        const made = (await (
            await call("POST", "/api/containers", {
                type: "document",
                parentId: folderId,
                title: "Queued"
            })
        ).json()) as Container;

        const placement = new ContainerTree(documents.open(rootId, "tree"), rootId).placementOf(made.id);
        expect(placement?.parentId).toBe(folderId);
        expect(made.sortKey).toBe(placement?.sortKey);

        const queued = outbox.pending();
        expect(queued).toHaveLength(1);
        expect(queued[0]).toMatchObject({ method: "POST", path: "/api/containers" });
        expect(queued[0]?.payload).toMatchObject({ id: made.id, title: "Queued" });
    });

    /**
     * A create that carries its document (ADR 0223) — a table pasted on a train. The bytes go into
     * this peer's copy as its own work, so the table opens filled and the update travels once there
     * is a server; the queued call is the row and nothing else.
     */
    it("keeps the document a create carries, and does not queue it twice", async () => {
        const doc = new LoroDoc();
        doc.getText("content").insert(0, "| a | b |");
        doc.commit();
        const made = (await (
            await call("POST", "/api/containers", {
                type: "document",
                parentId: folderId,
                title: "Carried",
                crdt: Buffer.from(doc.export({ mode: "update" })).toString("base64")
            })
        ).json()) as Container;

        expect(documents.text(made.id)).toBe("| a | b |");
        expect(documents.unsent().some((held) => held.containerId === made.id)).toBe(true);
        expect(outbox.pending().at(-1)?.payload).not.toHaveProperty("crdt");
    });

    it("makes the row when there is a server again, with the id it already had", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        const container = (await (
            await call("POST", "/api/containers", {
                type: "document",
                parentId: folderId,
                title: "Later"
            })
        ).json()) as Container;

        await startServer(port);
        await courier.drain();

        expect(made).toHaveLength(1);
        expect(made[0]).toMatchObject({ method: "POST", url: "/api/containers" });
        expect((made[0] as { body: { id: string } }).body.id).toBe(container.id);
        expect(outbox.count().waiting).toBe(0);
    });
});

describe("changing one with no server", () => {
    it("renames it, and queues the rename", async () => {
        const response = await call("PATCH", `/api/containers/${folderId}`, { title: "Renamed" });
        expect(response.status).toBe(200);
        expect(((await response.json()) as Container).title).toBe("Renamed");
        expect(outbox.pending()[0]).toMatchObject({ method: "PATCH", label: "Rename" });
    });

    /**
     * A move is written to the tree document and **not** queued: the document is what decides where a
     * container sits (ADR 0003), and the server's mirror writes the columns from it on reconnect.
     * Queueing a move as well would be the same change made twice by two mechanisms that can disagree.
     */
    it("moves it in the document, and queues nothing", async () => {
        const child = (await (
            await call("POST", "/api/containers", {
                type: "document",
                parentId: folderId,
                title: "Moves"
            })
        ).json()) as Container;
        const before = outbox.pending().length;

        const response = await call("POST", `/api/containers/${child.id}/move`, { parentId: rootId });
        expect(response.status).toBe(200);

        expect(new ContainerTree(documents.open(rootId, "tree"), rootId).placementOf(child.id)?.parentId).toBe(rootId);
        expect(outbox.pending()).toHaveLength(before);
    });

    it("puts one in the trash in the document, and queues nothing", async () => {
        const before = outbox.pending().length;
        const response = await call("DELETE", `/api/containers/${folderId}`);
        expect(response.status).toBe(204);

        expect(new ContainerTree(documents.open(rootId, "tree"), rootId).placementOf(folderId)?.deletedAt).toBeTruthy();
        expect(outbox.pending()).toHaveLength(before);
    });

    it("says so plainly for a container it has never seen", async () => {
        const response = await call("PATCH", "/api/containers/01a00000-0000-7000-8000-0000000cafe0", {
            title: "Nope"
        });
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: "offline" });
    });
});

describe("when there is a server", () => {
    it("lets it decide, and queues nothing at all", async () => {
        const port = await reservePort();
        await startServer(port);
        session.setServerUrl(`http://127.0.0.1:${port}`);

        const response = await call("POST", "/api/containers", { type: "document", parentId: folderId });
        expect(response.status).toBe(200);
        expect(((await response.json()) as { id: string }).id).toBe("made-by-the-server");
        expect(outbox.count().waiting).toBe(0);
    });
});

/**
 * A window let in without a server holds a token this process invented (ADR 0002), and that token
 * must never be forwarded. The writes were answered like the reads — out of the copy or a 503 — so a
 * page made in such a window was refused with a sentence saying it had been queued, while nothing
 * was. The server here is up and would answer, which is the point: the token alone must keep the
 * write on this machine.
 */
describe("a write carrying the token this machine invented", () => {
    const offline = async (method: string, path: string, body?: unknown): Promise<Response> =>
        fetch(`http://127.0.0.1:${running.port}${path}`, {
            method,
            headers: {
                [launchHeader]: running.secret,
                "content-type": "application/json",
                authorization: `Bearer ${await mintedOfflineToken(session, running)}`
            },
            ...(body !== undefined && { body: JSON.stringify(body) })
        });

    it("makes the container here and queues it, without asking the server", async () => {
        const port = await reservePort();
        await startServer(port);
        session.setServerUrl(`http://127.0.0.1:${port}`);

        const response = await offline("POST", "/api/containers", {
            type: "document",
            parentId: folderId,
            title: "Invented"
        });
        expect(response.status).toBe(200);
        const container = (await response.json()) as Container;
        expect(container.title).toBe("Invented");

        const queued = outbox.pending();
        expect(queued).toHaveLength(1);
        expect(queued[0]).toMatchObject({ method: "POST", path: "/api/containers" });
        expect(made).toHaveLength(0);
    });

    it("renames one here and queues it, without asking the server", async () => {
        const port = await reservePort();
        await startServer(port);
        session.setServerUrl(`http://127.0.0.1:${port}`);

        const response = await offline("PATCH", `/api/containers/${folderId}`, { title: "Renamed offline" });
        expect(response.status).toBe(200);
        expect(outbox.pending()[0]).toMatchObject({ method: "PATCH", label: "Rename" });
        expect(made).toHaveLength(0);
    });
});

/**
 * The batched reads, with no server (ADR 0059).
 *
 * These were the last routes declared copyable that nothing could ever copy: their subjects are in
 * the query string, so the URL a view asks with is composed at render time out of whatever it happens
 * to be drawing. The copy is keyed by that URL, so every one of them was a miss — reported, honestly
 * and uselessly, as "this has not been copied to this machine yet". What it cost was a mail whose
 * attachment cards all read "Request failed with 503" and a RocketChat conversation with no message
 * text in it, on a machine holding every row and every document they were asking about.
 */
describe("reading many at once with no server", () => {
    /** A container in the copy and, when it has one, a document in the peer holding its markdown. */
    function hold(id: string, title: string, text?: string): void {
        store.put(`/api/containers/${id}`, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify({ id, type: "document", title, parentId: folderId, ownerId: "me" }))
        });
        if (text === undefined) {
            return;
        }
        const doc = new LoroDoc();
        doc.getText("content").insert(0, text);
        doc.commit();
        documents.apply(id, "content", doc.export({ mode: "snapshot" }));
    }

    const one = "01a00000-0000-7000-8000-00000000b001";
    const two = "01a00000-0000-7000-8000-00000000b002";
    const unknown = "01a00000-0000-7000-8000-00000000b0ff";

    beforeEach(() => {
        hold(one, "First", "the first message");
        hold(two, "Second", "the second message");
    });

    it("assembles a batch of containers out of the rows it holds one by one", async () => {
        const response = await call("GET", `/api/containers/batch?ids=${one},${two}`);
        expect(response.status).toBe(200);
        expect(response.headers.get(offlineHeader)).toBe("1");
        const { items } = (await response.json()) as { items: { id: string; title: string }[] };
        expect(items.map((item) => item.title).sort()).toEqual(["First", "Second"]);
    });

    it("assembles a page of bodies out of the documents this peer holds", async () => {
        const response = await call("GET", `/api/containers/contents?ids=${one},${two}`);
        expect(response.status).toBe(200);
        const { items } = (await response.json()) as { items: { id: string; text: string }[] };
        expect(new Map(items.map((item) => [item.id, item.text])).get(two)).toBe("the second message");
    });

    it("answers one body the same way", async () => {
        const response = await call("GET", `/api/containers/${one}/content`);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ text: "the first message" });
    });

    /*
     * The half that is not a convenience: the route's contract is that an id the caller may not read
     * is **absent from the answer**, not an error status. That is what lets a partial copy draw the
     * part it has instead of failing the whole screen — and it is why the shell needs no branch here.
     */
    it("leaves out what it does not hold rather than failing the request", async () => {
        const containers = await call("GET", `/api/containers/batch?ids=${one},${unknown}`);
        expect(containers.status).toBe(200);
        expect(((await containers.json()) as { items: unknown[] }).items).toHaveLength(1);

        const bodies = await call("GET", `/api/containers/contents?ids=${one},${unknown}`);
        expect(bodies.status).toBe(200);
        expect(((await bodies.json()) as { items: unknown[] }).items).toHaveLength(1);
    });

    /*
     * The other half of the same rule. A partial answer is the route's own contract; an empty one for
     * a set of which nothing is held would be this app asserting that none of them exist — which is
     * the one thing it is in no position to say. Offline is the true statement, so it makes it.
     */
    it("says it is offline rather than answering that nothing was found", async () => {
        for (const path of [`/api/containers/batch?ids=${unknown}`, `/api/containers/contents?ids=${unknown}`]) {
            const response = await call("GET", path);
            expect(response.status).toBe(503);
            expect(await response.json()).toMatchObject({ code: "offline" });
        }
    });

    /*
     * A container whose document has never been here is `undefined`, not `""`. The difference is the
     * whole point: an empty string is the answer for a container somebody emptied, and answering it
     * for one that was simply never copied is this app inventing a fact about somebody's work.
     */
    it("says it cannot answer for a single body it has never held", async () => {
        const response = await call("GET", `/api/containers/${unknown}/content`);
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: "offline" });
    });

    /**
     * The same bodies, with a server that is perfectly reachable (ADR 0135).
     *
     * A transcript is a level of children and then the text of everything on it, and the text is the
     * half that is not rows: it is composed from the content documents this peer holds. Behind a slow
     * link that was a round trip per screen of messages for words already on this disk. Asked
     * copy-first, the app answers with them and the shell asks the platform behind it.
     */
    describe("asked copy-first while the server is reachable", () => {
        const early = (path: string): Promise<Response> =>
            fetch(`http://127.0.0.1:${running.port}${path}`, {
                headers: { [launchHeader]: running.secret, [copyFirstHeader]: "1" }
            });

        beforeEach(async () => {
            const port = await reservePort();
            await startServer(port);
            session.setServerUrl(`http://127.0.0.1:${port}`);
        });

        it("hands over a page of bodies without asking the server", async () => {
            const response = await early(`/api/containers/contents?ids=${one},${two}`);
            expect(response.status).toBe(200);
            expect(response.headers.get(fromCopyHeader)).toBe("1");
            // Early, not offline: the window must not conclude the server has gone.
            expect(response.headers.get(offlineHeader)).toBeNull();
            const { items } = (await response.json()) as { items: { id: string; text: string }[] };
            expect(new Map(items.map((item) => [item.id, item.text])).get(one)).toBe("the first message");
            expect(made).toEqual([]);
        });

        it("hands over one body the same way", async () => {
            const response = await early(`/api/containers/${one}/content`);
            expect(response.headers.get(fromCopyHeader)).toBe("1");
            expect(await response.json()).toEqual({ text: "the first message" });
            expect(made).toEqual([]);
        });

        it("answers the same read without the header from the copy, and asks nobody (ADR 0135)", async () => {
            const token = await mintedOfflineToken(session, running);
            const response = await fetch(`http://127.0.0.1:${running.port}/api/containers/contents?ids=${one},${two}`, {
                headers: { [launchHeader]: running.secret, authorization: `Bearer ${token}` }
            });
            expect(response.status).toBe(200);
            expect(response.headers.get(fromCopyHeader)).toBeNull();
            expect(made).toEqual([]);
        });

        it("goes to the server without the header when it holds only some of the bodies", async () => {
            // Partial is the right offline answer and the wrong connected one: an id this machine does
            // not hold may be one it has not been sent yet, and only the server can say which.
            const response = await call("GET", `/api/containers/contents?ids=${one},${unknown}`);
            expect(response.headers.get(fromCopyHeader)).toBeNull();
            expect(made).toHaveLength(1);
        });

        it("falls through to the server for a body it does not hold", async () => {
            const response = await early(`/api/containers/${unknown}/content`);
            expect(response.headers.get(fromCopyHeader)).toBeNull();
            expect(made).toHaveLength(1);
        });
    });
});

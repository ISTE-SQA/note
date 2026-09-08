import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContainerTree } from "@note/container-model";
import { LoroDoc } from "loro-crdt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App, FakeServer, Win, box, delay, log, reservePort, until } from "./harness/peers.js";
import { Session } from "../src/session.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";

/**
 * Does the offline half **converge** (ADR 0042, 0046)?
 *
 * `sync.test.ts` asks whether an offline edit reaches a server that comes back, which it does. This
 * file asks the harder question the same design makes: after any interruption at all — a network
 * that goes, a socket that dies without saying so, a process that is killed with work in it, a
 * relaunch that finds a store somebody else's process wrote — does every peer end up holding the
 * same thing, and is nothing that was accepted lost?
 *
 * Three peers and three ways to interrupt them is a space no story-shaped test covers, so half of
 * this is a seeded random walk (`convergence-random.test.ts`). What is here is the named cases,
 * each of which is a fault that walk found or that reading the code predicted.
 */

const alpha = "01a00000-0000-7000-8000-000000000001";
const beta = "01a00000-0000-7000-8000-000000000002";
const rootId = "01a00000-0000-7000-8000-0000000000ff";

let dir: string;
let app: App | undefined;
let server: FakeServer | undefined;
let port: number;
let stores = 0;
let opened: LocalStore[] = [];

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "note-convergence-"));
    port = await reservePort();
    stores = 0;
    opened = [];
});

afterEach(async () => {
    await app?.quit().catch(() => undefined);
    app = undefined;
    await server?.stop();
    server = undefined;
    for (const store of opened) {
        store.close();
    }
    opened = [];
});

const url = (): string => `http://127.0.0.1:${port}`;

/** Somewhere with nothing on it, which is what "no server" means to a peer that keeps dialling. */
const nowhere = "http://127.0.0.1:1";

async function startServer(): Promise<FakeServer> {
    server = new FakeServer(port);
    await server.start();
    return server;
}

/**
 * What a peer has to be able to say about a version vector, and cannot say about a byte length.
 *
 * `export({ mode: "update", from })` never answers with nothing: an update carrying no operations is
 * still twenty-two bytes of framing. So `payload.length > 0` is `true` for every export there has
 * ever been, and every question asked with it has been answered "yes, something changed" whether or
 * not anything did. The client's own peer has `beyond()` for exactly this and gets it right; the
 * desktop's did not.
 */
describe("telling an echo from an edit", () => {
    it("says nothing changed when the same bytes arrive twice", () => {
        const app = freshDocuments();
        const peer = new LoroDoc();
        peer.getText("content").insert(0, "hello");
        peer.commit();
        const snapshot = peer.export({ mode: "snapshot" });

        expect(app.apply(alpha, "content", snapshot)).toBe(true);
        expect(app.apply(alpha, "content", snapshot)).toBe(false);
    });

    it("has nothing to send when the server's version already covers everything it holds", () => {
        const documents = freshDocuments();
        const peer = new LoroDoc();
        peer.getText("content").insert(0, "hello");
        peer.commit();
        documents.apply(alpha, "content", peer.export({ mode: "snapshot" }));

        // The server answering a subscribe with the very version this peer just reported.
        expect(documents.reconcile(alpha, "content", documents.version(alpha, "content"))).toBeUndefined();
    });

    it("still sends what the server is missing", () => {
        const documents = freshDocuments();
        const server = new LoroDoc();
        server.getText("content").insert(0, "theirs");
        server.commit();
        const serverVersion = server.oplogVersion().encode();

        documents.apply(alpha, "content", server.export({ mode: "snapshot" }));
        const peer = new LoroDoc();
        peer.import(server.export({ mode: "snapshot" }));
        peer.getText("content").insert(0, "mine ");
        peer.commit();
        documents.apply(alpha, "content", peer.export({ mode: "update", from: server.oplogVersion() }));

        const missing = documents.reconcile(alpha, "content", serverVersion);
        expect(missing).toBeDefined();
        const rebuilt = new LoroDoc();
        rebuilt.import(server.export({ mode: "snapshot" }));
        rebuilt.import(missing!);
        expect(rebuilt.getText("content").toString()).toBe("mine theirs");
    });

    it("says nothing changed for an unreadable payload rather than claiming one did", () => {
        const documents = freshDocuments();
        expect(documents.apply(alpha, "content", new Uint8Array([1, 2, 3, 4]))).toBe(false);
    });
});

/**
 * The same fault as it shows on the wire: a reconnect that has nothing to say says something anyway.
 *
 * Every one of those is a row in `crdt_update` on the server, a fan-out to everybody else watching
 * the document, and a settle that re-derives the text projection and re-indexes it. A laptop whose
 * network flaps therefore re-indexes its whole working set on the instance, repeatedly, for nothing.
 */
describe("what a reconnect puts on the wire", () => {
    it("sends no update at all when nothing was written while it was away", async () => {
        const server = await startServer();
        app = await App.launch(dir, url());
        const win = await Win.open(app);
        await win.subscribe(alpha);
        win.write(alpha, (doc) => doc.getText("content").insert(0, "one"));
        await until(() => server.text(alpha) === "one", "the first edit to reach the server");

        for (let round = 0; round < 3; round += 1) {
            server.dropSockets();
            await until(() => !app!.gateway.online, "the app to notice the socket died");
            await until(() => app!.gateway.online, "the app to reconnect");
            await delay(150);
        }

        expect(server.pointlessUpdates).toEqual([]);
        win.close();
    });

    it("does not hand the window back its own bytes as though they were news", async () => {
        const server = await startServer();
        app = await App.launch(dir, url());
        const win = await Win.open(app);
        await win.subscribe(alpha);

        let changes = 0;
        app.documents.onChanged(() => {
            changes += 1;
        });

        win.write(alpha, (doc) => doc.getText("content").insert(0, "typed"));
        await until(() => server.text(alpha) === "typed", "the edit to reach the server");
        const afterTyping = changes;

        // A reconnect: the server answers the subscribe with a snapshot that is entirely this peer's
        // own work. Folding it in changes nothing, so nothing downstream should be told it did.
        server.dropSockets();
        await until(() => !app!.gateway.online, "the app to notice the socket died");
        await until(() => app!.gateway.online, "the app to reconnect");
        await delay(200);

        expect(changes).toBe(afterTyping);
        win.close();
    });
});

/**
 * **Work that has not reached the server must be sent, and nothing was arranging that after a
 * relaunch.**
 *
 * Upstream subscriptions live in memory in the gateway. A window subscribing is what puts one there,
 * so while the app runs, an offline edit is reconciled the moment the server comes back. A relaunch
 * starts with none — and nothing at startup looks at the documents on disk to see which of them hold
 * work the server has never been told about.
 *
 * So: type on a train, close the laptop, land, open the app, and unless somebody opens *that
 * document* again the edit sits in the copy for ever. The tree document is the worse half, because
 * no window ever subscribes to one: a move and a delete made offline (ADR 0046 writes both there and
 * queues neither) had no path back to the server at all across a restart.
 */
describe("work that outlives the process", () => {
    it("sends an edit made offline after the app has been quit and started again", async () => {
        app = await App.launch(dir, nowhere);
        const win = await Win.open(app);
        await win.subscribe(alpha);
        win.write(alpha, (doc) => doc.getText("content").insert(0, "written on a train"));
        await until(() => app!.text(alpha) === "written on a train", "the edit to reach the peer");
        win.close();
        await app.quit();

        const server = await startServer();
        await app.relaunch(url());
        // A window opens — the app needs a token from one — but it never looks at that document.
        const next = await Win.open(app);
        await until(() => app!.gateway.online, "the app to reach the server");

        await until(() => server.text(alpha) === "written on a train", "the offline edit to be sent");
        next.close();
    });

    it("sends a move made offline, which no window ever subscribes to", async () => {
        app = await App.launch(dir, nowhere);
        // The tree document as the server would have handed it over.
        const seed = new LoroDoc();
        const tree = new ContainerTree(seed, rootId);
        tree.root();
        tree.place(alpha, rootId);
        tree.place(beta, rootId);
        seed.commit();
        app.documents.apply(rootId, "tree", seed.export({ mode: "snapshot" }));
        app.store.put(`/api/containers/${alpha}`, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify({ id: alpha, type: "document", title: "A", parentId: rootId }))
        });
        app.store.put(`/api/containers/${beta}`, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify({ id: beta, type: "directory", title: "B", parentId: rootId }))
        });

        expect(await app.containers.move(alpha, beta, undefined)).toBeDefined();
        await app.quit();

        const server = await startServer();
        // The server holds the tree as it was before the move.
        server.doc(rootId, "tree").import(seed.export({ mode: "snapshot" }));
        await app.relaunch(url());
        const win = await Win.open(app);
        await until(() => app!.gateway.online, "the app to reach the server");

        await until(
            () => new ContainerTree(server.doc(rootId, "tree"), rootId).placementOf(alpha)?.parentId === beta,
            "the offline move to reach the server"
        );
        win.close();
    });

    /**
     * The other half of the same gap, and the one a reconnection does not paper over.
     *
     * `LocalOrigin` reaches the offline write path whenever the request **could not be made** — which
     * is a refused connection, a timeout, or a proxy hiccup, none of which needs the socket to have
     * noticed anything. The change is then written to the tree document and marked, and the only
     * thing that has ever put a tree document on the wire is the reconcile that follows a subscribe:
     * so with the socket sitting there open, the move waited for a reconnection that was not coming.
     *
     * A random walk found it as two machines that agreed about their whole history and disagreed
     * about where a container was.
     */
    it("sends a move made through the offline path while the socket is up", async () => {
        const server = await startServer();
        app = await App.launch(dir, url());
        const seed = new LoroDoc();
        const tree = new ContainerTree(seed, rootId);
        tree.root();
        tree.place(alpha, rootId);
        tree.place(beta, rootId);
        seed.commit();
        app.documents.apply(rootId, "tree", seed.export({ mode: "snapshot" }));
        server.doc(rootId, "tree").import(seed.export({ mode: "snapshot" }));
        app.store.put(`/api/containers/${alpha}`, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify({ id: alpha, type: "document", title: "A", parentId: rootId }))
        });

        const win = await Win.open(app);
        await until(() => app!.gateway.online, "the app to reach the server");
        // No disconnection anywhere: this is the socket working perfectly throughout.
        expect(await app.containers.move(alpha, beta, undefined)).toBeDefined();

        await until(
            () => new ContainerTree(server.doc(rootId, "tree"), rootId).placementOf(alpha)?.parentId === beta,
            "the move to reach the server over the socket that was already open"
        );
        win.close();
    });

    it("survives a crash with the edit already acknowledged by this process", async () => {
        app = await App.launch(dir, nowhere);
        const win = await Win.open(app);
        await win.subscribe(alpha);
        win.write(alpha, (doc) => doc.getText("content").insert(0, "not flushed"));
        await until(() => app!.text(alpha) === "not flushed", "the edit to reach the peer");
        win.close();
        // No flush, no negotiated close: the process is simply gone.
        await app.crash();

        const server = await startServer();
        await app.relaunch(url());
        expect(app.text(alpha)).toBe("not flushed");
        const next = await Win.open(app);
        await until(() => app!.gateway.online, "the app to reach the server");
        await until(() => server.text(alpha) === "not flushed", "the edit that survived the crash to be sent");
        next.close();
    });

    it("keeps sending until the server has actually had it, over several crashes", async () => {
        app = await App.launch(dir, nowhere);
        const win = await Win.open(app);
        await win.subscribe(alpha);
        win.write(alpha, (doc) => doc.getText("content").insert(0, "one "));
        await until(() => app!.text(alpha).includes("one"), "the first edit");
        win.close();
        await app.crash();

        await app.relaunch(nowhere);
        const second = await Win.open(app);
        await second.subscribe(alpha);
        second.write(alpha, (doc) => doc.getText("content").insert(doc.getText("content").length, "two"));
        await until(() => app!.text(alpha).includes("two"), "the second edit");
        second.close();
        await app.crash();

        const server = await startServer();
        await app.relaunch(url());
        const third = await Win.open(app);
        await until(() => app!.gateway.online, "the app to reach the server");
        await until(() => server.text(alpha) === "one two", "both edits to reach the server");
        third.close();
    });
});

/**
 * A document is not a cached response, and the size limit used to treat it as one.
 *
 * Everything in the store is keyed by a path and evicted least-recently-used — which is right for
 * `GET /api/containers/…`, because the answer can be fetched again. A `crdt:` value cannot: on the
 * default policy ("recent", up to a limit) a document holding an edit that has never reached the
 * server was an ordinary eviction candidate, and dropping it is losing somebody's work with no
 * failure anywhere.
 */
describe("what the size limit may throw away", () => {
    it("never evicts a document, however long ago it was last read", async () => {
        app = await App.launch(dir, nowhere);
        const win = await Win.open(app);
        await win.subscribe(alpha);
        win.write(alpha, (doc) => doc.getText("content").insert(0, "unsent work"));
        await until(() => app!.text(alpha) === "unsent work", "the edit to reach the peer");
        win.close();
        app.documents.flush();

        // Enough cached responses to blow any limit, all of them used after the document was.
        for (let index = 0; index < 40; index += 1) {
            app.store.put(`/api/containers/pad-${index}`, {
                status: 200,
                contentType: "application/json",
                body: Buffer.alloc(4096, 1)
            });
        }
        app.store.enforce({ mode: "recent", limitBytes: 8 * 1024 });

        expect(app.documents.has(alpha, "content")).toBe(true);
        const reopened = new LocalDocuments(app.store, log);
        expect(reopened.open(alpha, "content").getText("content").toString()).toBe("unsent work");
    });
});

/**
 * The outbox across a crash (ADR 0043).
 *
 * The queue is durable and the key is generated once, so a replay interrupted half way is a replay
 * rather than a second send. This is that claim with the interruption actually applied.
 */
describe("the queue across a crash", () => {
    it("makes each queued call exactly once, however many times it is replayed", async () => {
        app = await App.launch(dir, nowhere);
        app.outbox.add({
            method: "POST",
            path: "/api/containers",
            payload: { id: alpha, type: "document", parentId: rootId, title: "A" },
            label: "New document",
            containerId: alpha
        });
        app.outbox.add({
            method: "PATCH",
            path: `/api/containers/${alpha}`,
            payload: { title: "A renamed" },
            label: "Rename",
            containerId: alpha
        });
        const keys = app.outbox.pending().map((item) => item.key);
        expect(new Set(keys).size).toBe(2);
        await app.crash();

        const server = await startServer();
        await app.relaunch(url());
        await app.courier.drain();
        // And again, as a relaunch that raced the first drain would.
        await app.relaunch(url());
        await app.courier.drain();

        expect(app.outbox.pending()).toEqual([]);
        // Two distinct calls, whatever the number of attempts, because the platform's memo answers
        // the repeat.
        expect(new Set(server.calls.map((call) => call.key))).toEqual(new Set(keys));
        expect(server.calls.map((call) => call.method).filter((method) => method === "POST")).toHaveLength(
            server.calls.filter((call) => call.method === "POST").length
        );
    });

    it("keeps the order it was written in, per container", async () => {
        const server = await startServer();
        app = await App.launch(dir, url());
        for (const title of ["first", "second", "third"]) {
            app.outbox.add({
                method: "PATCH",
                path: `/api/containers/${alpha}`,
                payload: { title },
                label: "Rename",
                containerId: alpha
            });
        }
        await app.courier.drain();
        expect(server.calls.map((call) => (call.body as { title: string }).title)).toEqual([
            "first",
            "second",
            "third"
        ]);
    });
});

/** A peer over a store of its own, for the cases that need neither an origin nor a socket. */
function freshDocuments(): LocalDocuments {
    const session = new Session(join(dir, `session-${stores}.json`), box, log);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    const store = new LocalStore(join(dir, `documents-${stores++}.sqlite`), sealer, log);
    opened.push(store);
    return new LocalDocuments(store, log);
}

import { decodeBinaryFrame, encodeBinaryFrame, encodeVersion } from "@note/protocol";
import { LoroDoc, VersionVector } from "loro-crdt";
import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import type { ContainerService } from "../src/containers/service.js";
import { CrdtService } from "../src/crdt/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { crdtSnapshots, crdtUpdates, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * CRDT persistence and live synchronisation. The two properties that matter:
 *
 * 1. a document reloaded from the update log and its snapshots is byte-for-byte the same document;
 * 2. two clients that edit concurrently converge, whatever order their updates arrive in.
 *
 * The second is checked both directly against the service and end to end over a real WebSocket, so a
 * regression in the framing is caught as well as a regression in the merge.
 */
const prefix = `crdt-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let containers: ContainerService;
let port = 0;

const user = { id: uuidv7(), email: `${prefix}@example.test`, token: "" };
let rootId = "";

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });

    await db.insert(users).values({
        id: user.id,
        email: user.email,
        displayName: "CRDT tester",
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });

    containers = app.server.containerService;
    rootId = (await containers.ensureUserRoot(user.id)).id;

    const login = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: user.email, password }
    });
    user.token = login.json().accessToken as string;

    // A real listener, because `inject` cannot upgrade a connection.
    await app.server.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.server.address();
    port = typeof address === "object" && address ? address.port : 0;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(
            sql`delete from crdt_update where container_id in (select id from container where owner_id in ${ids})`
        );
        await db.execute(
            sql`delete from crdt_snapshot where container_id in (select id from container where owner_id in ${ids})`
        );
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

async function newContainer(title: string): Promise<string> {
    const container = await containers.create(user.id, {
        type: "directory",
        parentId: rootId,
        title,
        icon: null,
        config: null
    });
    return container.id;
}

/** A client-side document that produces updates the way a browser would. */
function clientDoc(peer: number): { doc: LoroDoc; update: (text: string) => Uint8Array } {
    const doc = new LoroDoc();
    doc.setPeerId(peer);
    return {
        doc,
        update(text: string) {
            const before = doc.oplogVersion();
            doc.getText("body").insert(doc.getText("body").length, text);
            doc.commit();
            return doc.export({ mode: "update", from: before });
        }
    };
}

describe("CRDT persistence", () => {
    it("reloads a document from its update log", async () => {
        const containerId = await newContainer("Persisted");
        const service = new CrdtService(db, app.server.log);
        const client = clientDoc(1);

        await service.applyUpdate(containerId, "content", client.update("hello "), "peer-1");
        await service.applyUpdate(containerId, "content", client.update("world"), "peer-1");

        const fresh = new CrdtService(db, app.server.log);
        const reloaded = await fresh.document(containerId, "content");
        expect(reloaded.getText("body").toString()).toBe("hello world");
    });

    /**
     * The held view (`CrdtService.view`) is what stops every structural write from re-indexing the
     * whole tree, and its only safety property is that an import throws it away. A view kept
     * across somebody else's update is an index that has never seen their nodes — the write after it
     * would place a container under a node that is not there any more, and nothing would say so.
     *
     * So this asserts the contract in both directions: held across the server's own mutation, gone
     * after anything arrives from outside.
     */
    it("keeps a derived view across its own writes and drops it when an update arrives", async () => {
        const containerId = await newContainer("Viewed");
        const service = new CrdtService(db, app.server.log);
        const built: number[] = [];
        let generation = 0;
        const derive = (): number => {
            const mine = generation++;
            built.push(mine);
            return mine;
        };

        // Two server-side mutations in a row: the second must be handed the first one's view.
        await service.mutate(containerId, "content", (doc) => {
            expect(service.view(containerId, "content", derive)).toBe(0);
            doc.getText("body").insert(0, "a");
        });
        await service.mutate(containerId, "content", (doc) => {
            expect(service.view(containerId, "content", derive)).toBe(0);
            doc.getText("body").insert(0, "b");
        });
        expect(built).toEqual([0]);

        // A client's update lands. The next write must build a new one.
        const client = clientDoc(7);
        await service.applyUpdate(containerId, "content", client.update("c"), "peer-7");
        await service.mutate(containerId, "content", (doc) => {
            expect(service.view(containerId, "content", derive)).toBe(1);
            doc.getText("body").insert(0, "d");
        });

        // A catch-up that finds nothing changed the document, so the view is still good.
        await service.catchUp(containerId, "content");
        await service.mutate(containerId, "content", () => {
            expect(service.view(containerId, "content", derive)).toBe(1);
        });

        // A catch-up that finds another *instance's* write, which is what the path exists for.
        const other = new CrdtService(db, app.server.log);
        await other.mutate(containerId, "content", (doc) => {
            doc.getText("body").insert(0, "e");
        });
        await service.catchUp(containerId, "content");
        await service.mutate(containerId, "content", () => {
            expect(service.view(containerId, "content", derive)).toBe(2);
        });
        expect(built).toEqual([0, 1, 2]);
    });

    it("keeps the content across a snapshot and the compaction that follows it", async () => {
        const containerId = await newContainer("Snapshotted");
        const service = new CrdtService(db, app.server.log);
        const client = clientDoc(2);

        for (let index = 0; index < 20; index += 1) {
            await service.applyUpdate(containerId, "content", client.update(`${index} `), "peer-2");
        }
        // stop() flushes a snapshot for anything still dirty.
        await service.stop();

        const snapshots = await db
            .select({ id: crdtSnapshots.id })
            .from(crdtSnapshots)
            .where(sql`${crdtSnapshots.containerId} = ${containerId}`);
        expect(snapshots.length).toBeGreaterThan(0);

        const remaining = await db
            .select({ seq: crdtUpdates.seq })
            .from(crdtUpdates)
            .where(sql`${crdtUpdates.containerId} = ${containerId}`);
        // Everything folded into the snapshot is dropped; the log does not grow forever.
        expect(remaining).toHaveLength(0);

        const fresh = new CrdtService(db, app.server.log);
        const reloaded = await fresh.document(containerId, "content");
        expect(reloaded.getText("body").toString()).toBe(client.doc.getText("body").toString());
    });

    it("converges whatever order concurrent updates arrive in", async () => {
        // The property under test: apply the same set of concurrent updates to two servers in
        // different orders and the resulting documents must be identical.
        const containerId = await newContainer("Converging");
        const service = new CrdtService(db, app.server.log);

        const a = clientDoc(11);
        const b = clientDoc(12);
        const updates: Uint8Array[] = [];
        for (let round = 0; round < 15; round += 1) {
            updates.push(a.update(`a${round} `));
            updates.push(b.update(`b${round} `));
        }

        for (const update of updates) {
            await service.applyUpdate(containerId, "content", update, "mixed");
        }
        const forwards = (await service.document(containerId, "content")).getText("body").toString();

        const shuffled = new LoroDoc();
        // Reverse order is the harshest simple permutation: every update arrives before its cause.
        shuffled.importBatch([...updates].reverse());
        expect(shuffled.getText("body").toString()).toBe(forwards);

        // And a third peer that only ever saw the merged snapshot agrees too.
        const viaSnapshot = new LoroDoc();
        viaSnapshot.import(await service.exportFrom(containerId, "content", undefined));
        expect(viaSnapshot.getText("body").toString()).toBe(forwards);
    });

    /**
     * **A second reader of a document that is still loading waits for the load.**
     *
     * The entry is registered before the load so two callers share one query — and the second used
     * to be handed it straight away, half-built. `exportFrom` and `version` take no lock, so two tabs
     * on one instance subscribing to a document that instance had not loaded got one full snapshot
     * and one **empty** snapshot with an empty version vector. The empty one never received what the
     * load brought in, and every later update that built on it waited in Loro as pending, for good:
     * the tab showed none of anybody else's edits until it reconnected. Found by the chaos harness
     * (scenario `baseline`) on its first run, with no fault injected at all.
     */
    it("hands a concurrent reader the loaded document, not the one still loading", async () => {
        const containerId = await newContainer("Loaded twice");
        const writer = new CrdtService(db, app.server.log);
        await writer.applyUpdate(containerId, "content", clientDoc(51).update("already here"), "peer-51");

        const cold = new CrdtService(db, app.server.log);
        const [first, second, version] = await Promise.all([
            cold.exportFrom(containerId, "content", undefined),
            cold.exportFrom(containerId, "content", undefined),
            cold.version(containerId, "content")
        ]);
        for (const snapshot of [first, second]) {
            const mirror = new LoroDoc();
            mirror.import(snapshot);
            expect(mirror.getText("body").toString()).toBe("already here");
        }
        expect(VersionVector.decode(version).length()).toBe(1);
    });

    /**
     * A load that fails is not a document. The entry it registered used to stay, blank, and every
     * later caller took it for the loaded document — an instance that missed one query while the
     * database was unreachable then served an empty replica, and built new updates on top of it, until
     * the document was evicted.
     */
    it("forgets a load that failed, so the next caller loads again", async () => {
        const containerId = await newContainer("Load failed once");
        const writer = new CrdtService(db, app.server.log);
        await writer.applyUpdate(containerId, "content", clientDoc(52).update("still here"), "peer-52");

        let failNext = true;
        const flaky = new Proxy(db, {
            get(target, property, receiver) {
                if (property === "select" && failNext) {
                    failNext = false;
                    return () => {
                        throw new Error("the database went away");
                    };
                }
                return Reflect.get(target, property, receiver);
            }
        });
        const service = new CrdtService(flaky as Database, app.server.log);
        await expect(service.document(containerId, "content")).rejects.toThrow("the database went away");
        const loaded = await service.document(containerId, "content");
        expect(loaded.getText("body").toString()).toBe("still here");
    });

    /**
     * **A snapshot holds every row it deletes.** Two instances, and the bus between them dropped one
     * message: `b`'s update never reached `a`'s replica. `a` then wrote an update of its own, so its
     * watermark is above `b`'s row, and compacted. It used to export its replica and delete every row
     * up to that watermark — `b`'s included, with nothing holding it. Found by the chaos harness
     * (`bus-down` and `redis-restart`), where it lost 66 and 112 edits for good.
     */
    it("keeps another instance's update that this replica never saw through compaction", async () => {
        const containerId = await newContainer("Compacted past a gap");
        const a = new CrdtService(db, app.server.log);
        const b = new CrdtService(db, app.server.log);
        const alice = clientDoc(61);
        const bob = clientDoc(62);
        await a.applyUpdate(containerId, "content", alice.update("alice "), "peer-61");
        // `b` takes Bob's update; the bus message that would have reached `a` is lost.
        await b.applyUpdate(containerId, "content", bob.update("bob "), "peer-62");
        await a.applyUpdate(containerId, "content", alice.update("again "), "peer-61");
        // `a`'s tabs never got Bob's update either; the compaction that folds it in says so.
        const relayed = new LoroDoc();
        relayed.import(await a.exportFrom(containerId, "content", undefined));
        a.onRepaired((id, _kind, payload) => {
            if (id === containerId) {
                relayed.import(payload);
            }
        });
        await a.stop();
        expect(relayed.getText("body").toString()).toContain("bob");

        const reloaded = (await new CrdtService(db, app.server.log).document(containerId, "content"))
            .getText("body")
            .toString();
        expect(reloaded).toContain("bob");
        expect(reloaded).toContain("again");
    });

    /**
     * Nor does it delete a snapshot it has not read. `b` compacted Bob's rows into its snapshot and
     * deleted them; `a`, which never saw them, compacted after it with a higher watermark, and used to
     * delete every snapshot below its own — `b`'s, and the only copy of Bob's text with it.
     */
    it("keeps another instance's snapshot that this replica never saw through compaction", async () => {
        const containerId = await newContainer("Compacted over a snapshot");
        const a = new CrdtService(db, app.server.log);
        const b = new CrdtService(db, app.server.log);
        const alice = clientDoc(63);
        await a.applyUpdate(containerId, "content", alice.update("alice "), "peer-63");
        await b.applyUpdate(containerId, "content", clientDoc(64).update("bob "), "peer-64");
        await b.stop();
        await a.applyUpdate(containerId, "content", alice.update("again "), "peer-63");
        await a.stop();

        const reloaded = (await new CrdtService(db, app.server.log).document(containerId, "content"))
            .getText("body")
            .toString();
        expect(reloaded).toContain("bob");
        expect(reloaded).toContain("again");
        const snapshots = await db
            .select({ id: crdtSnapshots.id })
            .from(crdtSnapshots)
            .where(sql`${crdtSnapshots.containerId} = ${containerId}`);
        expect(snapshots).toHaveLength(1);
    });

    /**
     * An update the replica imported but the log refused leaves the replica holding ops nobody else
     * has, and a version vector that says so — which is exactly what the client's reconcile reads to
     * decide what to re-send. So the replica is dropped, and the next caller loads what was persisted.
     */
    it("drops a replica whose update could not be persisted", async () => {
        const containerId = await newContainer("Insert failed once");
        let failInsert = false;
        const flaky = new Proxy(db, {
            get(target, property, receiver) {
                if (property === "insert" && failInsert) {
                    failInsert = false;
                    return () => {
                        throw new Error("the database went away");
                    };
                }
                return Reflect.get(target, property, receiver);
            }
        });
        const service = new CrdtService(flaky as Database, app.server.log);
        const client = clientDoc(65);
        await service.applyUpdate(containerId, "content", client.update("kept "), "peer-65");
        failInsert = true;
        await expect(service.applyUpdate(containerId, "content", client.update("refused"), "peer-65")).rejects.toThrow(
            "the database went away"
        );
        const after = await service.document(containerId, "content");
        expect(after.getText("body").toString()).toBe("kept ");
    });

    /**
     * **A failed insert may have been stored.** The connection broke after Postgres committed the
     * row and before its answer came back, so the update was rejected and relayed to nobody, and the
     * replica was dropped. The reload reads the row back, so the client's reconcile re-sends nothing:
     * the load has to relay it, to this instance's subscribers and to the other instances. Found by
     * the chaos harness (`db-down`), where one instance and its tabs stayed 39 and 51 edits behind
     * until a restart.
     */
    it("relays a write that was stored although its answer was lost", async () => {
        const containerId = await newContainer("Stored, answer lost");
        let loseAnswer = false;
        const flaky = new Proxy(db, {
            get(target, property, receiver) {
                if (property === "insert" && loseAnswer) {
                    loseAnswer = false;
                    return (table: typeof crdtUpdates) => ({
                        values: (values: typeof crdtUpdates.$inferInsert) => ({
                            returning: async (columns: { seq: typeof crdtUpdates.seq }) => {
                                await target.insert(table).values(values).returning(columns);
                                throw new Error("the connection broke after the commit");
                            }
                        })
                    });
                }
                return Reflect.get(target, property, receiver);
            }
        });
        const service = new CrdtService(flaky as Database, app.server.log);
        const relayed: { payload: Uint8Array; everywhere: boolean }[] = [];
        service.onRepaired((id, _kind, payload, everywhere) => {
            if (id === containerId) {
                relayed.push({ payload, everywhere });
            }
        });
        const client = clientDoc(70);
        await service.applyUpdate(containerId, "content", client.update("kept "), "peer-70");
        const tab = new LoroDoc();
        tab.import(await service.exportFrom(containerId, "content", undefined));

        loseAnswer = true;
        await expect(
            service.applyUpdate(containerId, "content", client.update("stored anyway"), "peer-70")
        ).rejects.toThrow("the connection broke after the commit");
        expect(relayed).toHaveLength(0);

        // The next caller loads the document, the row included, and that load relays it.
        const reloaded = await service.document(containerId, "content");
        expect(reloaded.getText("body").toString()).toBe("kept stored anyway");
        expect(relayed).toHaveLength(1);
        expect(relayed[0]!.everywhere).toBe(true);
        tab.import(relayed[0]!.payload);
        expect(tab.getText("body").toString()).toBe("kept stored anyway");

        // Once relayed, a later load has nothing more to say.
        service.forget(containerId, "content");
        await service.document(containerId, "content");
        expect(relayed).toHaveLength(1);
    });

    /**
     * **Ops held pending mean a relay was missed.** `b` holds the document, and `a`'s first update
     * never reached it; `a`'s second builds on the first, so `b` holds it pending, and no later relay
     * would ever bring the first. `b` re-reads the log for it and relays what that added to its own
     * subscribers, who are holding the same ops pending.
     */
    it("re-reads the log for ops a replica holds pending", async () => {
        const containerId = await newContainer("Held pending");
        const a = new CrdtService(db, app.server.log);
        const b = new CrdtService(db, app.server.log);
        const client = clientDoc(71);
        await a.applyUpdate(containerId, "content", client.update("one "), "peer-71");
        await b.document(containerId, "content");
        const tab = new LoroDoc();
        tab.import(await b.exportFrom(containerId, "content", undefined));
        b.onRepaired((id, _kind, payload) => {
            if (id === containerId) {
                tab.import(payload);
            }
        });

        // `two` reaches the log, but its relay to `b` is lost; `three` builds on it and arrives.
        await a.applyUpdate(containerId, "content", client.update("two "), "peer-71");
        const three = client.update("three");
        await a.applyUpdate(containerId, "content", three, "peer-71");
        await b.absorb(containerId, "content", three);
        tab.import(three);
        expect((await b.document(containerId, "content")).getText("body").toString()).toBe("one ");

        await vi.waitFor(
            async () => {
                expect((await b.document(containerId, "content")).getText("body").toString()).toBe("one two three");
                expect(tab.getText("body").toString()).toBe("one two three");
            },
            { timeout: 5_000, interval: 100 }
        );
        await a.stop();
        await b.stop();
    });

    /**
     * What the bus calls for after it reconnects: the replica catches up from the log, and the
     * answer is the bytes its subscribers missed — below the replica's own watermark included.
     */
    it("resyncs a replica from the log and answers what it added", async () => {
        const containerId = await newContainer("Resynced");
        const a = new CrdtService(db, app.server.log);
        const b = new CrdtService(db, app.server.log);
        const alice = clientDoc(66);
        await a.applyUpdate(containerId, "content", alice.update("alice "), "peer-66");
        await b.applyUpdate(containerId, "content", clientDoc(67).update("bob "), "peer-67");
        await a.applyUpdate(containerId, "content", alice.update("again "), "peer-66");

        const tab = new LoroDoc();
        tab.import(await a.exportFrom(containerId, "content", undefined));
        expect(tab.getText("body").toString()).not.toContain("bob");

        const delta = await a.resync(containerId, "content");
        expect(delta).toBeDefined();
        tab.import(delta!);
        expect(tab.getText("body").toString()).toContain("bob");
        expect(await a.resync(containerId, "content")).toBeUndefined();
    });

    /**
     * A catch-up — the text projection's way of making sure it derives from the whole log — takes
     * in rows the bus never brought. Once the replica holds them a resync cannot see them as
     * missing, so the subscribers are told now (chaos harness, `bus-down`).
     */
    it("relays what a catch-up took in from the log", async () => {
        const containerId = await newContainer("Caught up");
        const a = new CrdtService(db, app.server.log);
        const b = new CrdtService(db, app.server.log);
        await a.applyUpdate(containerId, "content", clientDoc(68).update("alice "), "peer-68");
        await b.applyUpdate(containerId, "content", clientDoc(69).update("bob "), "peer-69");

        const relayed: Uint8Array[] = [];
        a.onRepaired((id, _kind, payload) => {
            if (id === containerId) {
                relayed.push(payload);
            }
        });
        await a.catchUp(containerId, "content");
        expect(relayed).toHaveLength(1);
        const tab = new LoroDoc();
        tab.import(relayed[0]!);
        expect(tab.getText("body").toString()).toContain("bob");
    });
});

describe("live synchronisation", () => {
    /** Opens a socket, completes the handshake, and resolves once `welcome` has arrived. */
    async function connect(token: string = user.token): Promise<{
        socket: WebSocket;
        frames: unknown[];
        binary: Uint8Array[];
        waitFor: (predicate: (frame: any) => boolean, label: string) => Promise<any>;
        waitForBinary: (predicate: (frame: any) => boolean, label: string) => Promise<Uint8Array>;
        close: () => void;
    }> {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
        // Without this the runtime hands back a Blob and every binary frame is silently missed.
        socket.binaryType = "arraybuffer";
        const frames: any[] = [];
        const binary: Uint8Array[] = [];
        const binaryHeaders: any[] = [];

        await new Promise<void>((resolve, reject) => {
            socket.addEventListener("error", () => reject(new Error("socket error")));
            socket.addEventListener("open", () => {
                socket.send(
                    JSON.stringify({
                        channel: "system",
                        type: "hello",
                        accessToken: token,
                        clientId: `test-${Math.random().toString(36).slice(2, 10)}`
                    })
                );
            });
            socket.addEventListener("message", (event: MessageEvent) => {
                if (typeof event.data === "string") {
                    const frame = JSON.parse(event.data);
                    frames.push(frame);
                    if (frame.type === "welcome") {
                        resolve();
                    }
                } else {
                    const bytes = new Uint8Array(event.data as ArrayBuffer);
                    const decoded = decodeBinaryFrame(bytes);
                    binary.push(bytes);
                    binaryHeaders.push(decoded?.header);
                }
            });
            setTimeout(() => reject(new Error("handshake timed out")), 5000);
        });

        const poll = async <T>(get: () => T | undefined, label: string): Promise<T> => {
            const deadline = Date.now() + 5000;
            for (;;) {
                const found = get();
                if (found !== undefined) {
                    return found;
                }
                if (Date.now() > deadline) {
                    throw new Error(`timed out waiting for ${label}`);
                }
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
        };

        return {
            socket: socket as unknown as WebSocket,
            frames,
            binary,
            waitFor: (predicate, label) => poll(() => frames.find(predicate), label),
            waitForBinary: (predicate, label) =>
                poll(() => {
                    const index = binaryHeaders.findIndex((header) => header && predicate(header));
                    return index >= 0 ? decodeBinaryFrame(binary[index]!)!.payload : undefined;
                }, label),
            close: () => socket.close()
        };
    }

    it("delivers a snapshot on subscribe and relays updates between two clients", async () => {
        const containerId = await newContainer("Live");
        const first = await connect();
        const second = await connect();

        try {
            for (const client of [first, second]) {
                client.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId }));
                const subscribed = await client.waitFor(
                    (frame) => frame.type === "subscribed" && frame.containerId === containerId,
                    "subscribed"
                );
                expect(subscribed.permission).toBe("admin");
                await client.waitForBinary((header) => header.type === "snapshot", "snapshot");
            }

            const author = clientDoc(21);
            first.socket.send(
                encodeBinaryFrame({ channel: "sync", type: "update", containerId }, author.update("shared text"))
            );

            const relayed = await second.waitForBinary(
                (header) => header.type === "update" && header.containerId === containerId,
                "relayed update"
            );
            const receiver = new LoroDoc();
            receiver.import(relayed);
            expect(receiver.getText("body").toString()).toBe("shared text");

            // The sender must not get its own bytes back — an echo would be applied twice.
            const echoes = first.binary
                .map((bytes) => decodeBinaryFrame(bytes)?.header)
                .filter((header) => header?.type === "update");
            expect(echoes).toHaveLength(0);
        } finally {
            first.close();
            second.close();
        }
    });

    /**
     * **A socket's frames take effect in the order they were sent.**
     *
     * The shell lets a document's lease go and takes it again when the container drawing it is
     * remounted — a table on a page whose line above it was just deleted — and on the way out it
     * flushes the last edit, so one socket sends `update`, `unsubscribe`, `subscribe` in three
     * consecutive frames. The gateway used to start a task per frame: the update waited on two
     * database round trips before it applied, the subscribe on one before it exported, and about one
     * time in eight the snapshot went out without the edit. The sender is excluded from the fan-out of
     * its own update, so nothing ever brought it back. Measured on 2026-09-02 as a card dropped into a
     * table cell that left the page and arrived nowhere (`e2e/documents.spec.ts`).
     */
    it("answers a re-subscribe with the update sent just before it on the same socket", async () => {
        const containerId = await newContainer("Reopened");
        const client = await connect();
        try {
            client.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId }));
            await client.waitFor(
                (frame) => frame.type === "subscribed" && frame.containerId === containerId,
                "subscribed"
            );
            await client.waitForBinary((header) => header.type === "snapshot", "first snapshot");

            // Back to back, with nothing awaited between them: exactly what the shell sends.
            const author = clientDoc(31);
            client.socket.send(
                encodeBinaryFrame({ channel: "sync", type: "update", containerId }, author.update("kept"))
            );
            client.socket.send(JSON.stringify({ channel: "sync", type: "unsubscribe", containerId }));
            client.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId }));

            const snapshots = () =>
                client.binary
                    .map((bytes) => decodeBinaryFrame(bytes))
                    .filter((frame) => frame?.header.type === "snapshot");
            const deadline = Date.now() + 5000;
            while (snapshots().length < 2) {
                if (Date.now() > deadline) {
                    throw new Error("timed out waiting for the second snapshot");
                }
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            const mirror = new LoroDoc();
            mirror.import(snapshots()[1]!.payload);
            expect(mirror.getText("body").toString()).toBe("kept");
        } finally {
            client.close();
        }
    });

    it("tells a new subscriber who is already in the document", async () => {
        /**
         * ADR 0075. Presence was a pure relay, so a peer who had opened a document and stopped moving
         * was invisible to anybody who arrived afterwards — their cursor appeared the moment they next
         * typed and not before. Nothing in a test noticed, because a test always moves.
         */
        const containerId = await newContainer("Who is here");
        const early = await connect();
        try {
            early.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId }));
            await early.waitFor((frame) => frame.type === "subscribed", "subscribed");
            early.socket.send(
                // `awareness` is what a client sends; `state` is what the server relays.
                JSON.stringify({
                    channel: "presence",
                    type: "awareness",
                    containerId,
                    state: { anchor: 3, head: 3 }
                })
            );
            // Nothing observable follows a publish with nobody listening, so the only way to know it
            // has been retained is to wait for it to have been handled at all.
            await new Promise((resolve) => setTimeout(resolve, 100));

            const late = await connect();
            try {
                late.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId }));
                const seen = await late.waitFor(
                    (frame) => frame.channel === "presence" && frame.type === "state",
                    "the peer who was already here"
                );
                expect(seen.containerId).toBe(containerId);
                expect(seen.state).toEqual({ anchor: 3, head: 3 });
                // After `subscribed`, so a client keying its peer list by subscription has one.
                const order = late.frames.map((frame: any) => frame.type);
                expect(order.indexOf("subscribed")).toBeLessThan(order.indexOf("state"));

                // And nobody is told about themselves.
                expect(seen.clientId).not.toBe(undefined);
                const own = late.frames.filter(
                    (frame: any) => frame.type === "state" && frame.clientId === seen.clientId
                );
                expect(own).toHaveLength(1);
            } finally {
                late.close();
            }
        } finally {
            early.close();
        }
    });

    it("forgets a peer who has left, rather than announcing a ghost", async () => {
        const containerId = await newContainer("Nobody here");
        const early = await connect();
        early.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId }));
        await early.waitFor((frame) => frame.type === "subscribed", "subscribed");
        early.socket.send(
            JSON.stringify({ channel: "presence", type: "awareness", containerId, state: { anchor: 1 } })
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        early.close();
        // The socket closing is what announces the departure; give it a moment to be noticed.
        await new Promise((resolve) => setTimeout(resolve, 200));

        const late = await connect();
        try {
            late.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId }));
            await late.waitFor((frame) => frame.type === "subscribed", "subscribed");
            await new Promise((resolve) => setTimeout(resolve, 150));
            expect(late.frames.filter((frame: any) => frame.channel === "presence")).toEqual([]);
        } finally {
            late.close();
        }
    });

    it("refuses to subscribe to a container the user cannot see", async () => {
        const otherId = uuidv7();
        await db.insert(users).values({
            id: otherId,
            email: `${prefix}-other@example.test`,
            displayName: "Someone else",
            role: "member",
            passwordHash: await hashPassword(password)
        });
        const otherService = app.server.containerService;
        const otherRoot = await otherService.ensureUserRoot(otherId);

        const client = await connect();
        try {
            client.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId: otherRoot.id }));
            const error = await client.waitFor((frame) => frame.type === "syncError", "syncError");
            expect(error.code).toBe("forbidden");
        } finally {
            client.close();
        }
    });

    it("closes a subscription when the grant it was inheriting is revoked further up", async () => {
        // The shape that matters: the grant is on the folder, the subscription is on the document
        // inside it. Revalidating only the container the change landed on left this open, and a live
        // subscription is a feed of every edit — so revocation meant nothing until the tab was closed.
        const collaboratorId = uuidv7();
        const collaboratorEmail = `${prefix}-collab@example.test`;
        await db.insert(users).values({
            id: collaboratorId,
            email: collaboratorEmail,
            displayName: "Collaborator",
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({
            id: uuidv7(),
            userId: collaboratorId,
            provider: "local",
            subject: collaboratorId
        });
        const collaboratorLogin = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: collaboratorEmail, password }
        });

        const folder = await app.server.containerService.create(user.id, {
            type: "directory",
            parentId: rootId,
            title: "Shared folder",
            icon: null,
            config: null
        });
        const document = await app.server.containerService.create(user.id, {
            type: "directory",
            parentId: folder.id,
            title: "Nested document",
            icon: null,
            config: null
        });
        const granted = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${folder.id}/acl`,
            headers: { authorization: `Bearer ${user.token}` },
            payload: { grants: [{ subjectType: "user", subjectId: collaboratorId, level: "edit" }] }
        });
        expect(granted.statusCode).toBe(204);

        const collaborator = await connect(collaboratorLogin.json().accessToken as string);
        try {
            collaborator.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId: document.id }));
            await collaborator.waitFor(
                (frame) => frame.type === "subscribed" && frame.containerId === document.id,
                "subscribed"
            );

            const revoked = await app.server.inject({
                method: "PUT",
                url: `/api/containers/${folder.id}/acl`,
                headers: { authorization: `Bearer ${user.token}` },
                payload: { grants: [] }
            });
            expect(revoked.statusCode).toBe(204);

            const closed = await collaborator.waitFor(
                (frame) => frame.type === "unsubscribed" && frame.containerId === document.id,
                "the revoked subscription closing"
            );
            expect(closed.reason).toBe("forbidden");
        } finally {
            collaborator.close();
        }
    });

    it("refuses to re-authenticate a socket as a different account", async () => {
        // The registry files a connection under the account that said hello. Letting the principal
        // become somebody else leaves it in the first account's bucket, receiving that account's
        // notifications while authenticated as the second.
        const otherId = uuidv7();
        const otherEmail = `${prefix}-swap@example.test`;
        await db.insert(users).values({
            id: otherId,
            email: otherEmail,
            displayName: "Another account",
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({ id: uuidv7(), userId: otherId, provider: "local", subject: otherId });
        const otherLogin = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: otherEmail, password }
        });

        const client = await connect();
        try {
            client.socket.send(
                JSON.stringify({
                    channel: "system",
                    type: "reauth",
                    accessToken: otherLogin.json().accessToken as string
                })
            );
            await client.waitFor((frame) => frame.type === "error", "the refusal");
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(client.socket.readyState).not.toBe(1);
        } finally {
            client.close();
        }
    });

    it("rejects an update for a container that was never subscribed to", async () => {
        const containerId = await newContainer("Unsubscribed");
        const client = await connect();
        try {
            const author = clientDoc(31);
            client.socket.send(
                encodeBinaryFrame({ channel: "sync", type: "update", containerId }, author.update("nope"))
            );
            const error = await client.waitFor((frame) => frame.type === "syncError", "syncError");
            expect(error.code).toBe("rejected");
        } finally {
            client.close();
        }
    });

    it("does not announce a container change to someone who cannot see it", async () => {
        const outsiderId = uuidv7();
        const outsiderEmail = `${prefix}-outsider@example.test`;
        await db.insert(users).values({
            id: outsiderId,
            email: outsiderEmail,
            displayName: "Outsider",
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({
            id: uuidv7(),
            userId: outsiderId,
            provider: "local",
            subject: outsiderId
        });
        const outsiderLogin = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: outsiderEmail, password }
        });
        const outsider = await connect(outsiderLogin.json().accessToken as string);
        const insider = await connect();

        try {
            // The owner creates something in their own tree. The outsider has no grant anywhere near
            // it, so the id must not reach their socket at all.
            // The app's own service instance, because that is the one wired to the socket gateway.
            const created = await app.server.containerService.create(user.id, {
                type: "directory",
                parentId: rootId,
                title: "Private",
                icon: null,
                config: null
            });

            await insider.waitFor(
                (frame) => frame.type === "containerChanged" && frame.containerId === created.id,
                "the owner's own change frame"
            );
            expect(outsider.frames.filter((frame) => frame.type === "containerChanged")).toHaveLength(0);
        } finally {
            outsider.close();
            insider.close();
        }
    });

    it("sends only the delta when the client presents a version vector", async () => {
        const containerId = await newContainer("Resuming");
        const service = new CrdtService(db, app.server.log);
        const author = clientDoc(41);
        await service.applyUpdate(containerId, "content", author.update("first half "), "peer-41");

        const client = await connect();
        try {
            // Pretend the client already has everything up to this point.
            const known = encodeVersion(author.doc.oplogVersion().encode());
            client.socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId, version: known }));
            const payload = await client.waitForBinary((header) => header.type === "snapshot", "delta");

            // The delta for a document it is already caught up with carries no new content.
            const mirror = new LoroDoc();
            mirror.import(author.doc.export({ mode: "snapshot" }));
            mirror.import(payload);
            expect(mirror.getText("body").toString()).toBe("first half ");
        } finally {
            client.close();
        }
    });
});

/**
 * The route the desktop app's "Everything" walk copies documents with (ADR 0041).
 *
 * It was a plugin service's alone, on the reasoning that a browser has the document over the sync
 * socket and no business with somebody else's bytes. The desktop app is neither: it has no socket to
 * subscribe on behalf of a container nobody has opened, and its walk carries the window's own user
 * bearer. So every snapshot request it made was answered `401 Invalid service token`, the walk
 * swallowed it, and a copy that reported itself complete had rows, listings, projections and blobs in
 * it and not one document. Opening a page offline that you had not already opened showed an empty
 * document.
 *
 * The desktop tests could not catch this — they drive a fake server, and the fake answered 200. This
 * is the claim about the platform, against the real ACL.
 */
describe("reading a container's snapshot as the person who owns it", () => {
    const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };

    beforeAll(async () => {
        await db.insert(users).values({
            id: stranger.id,
            email: stranger.email,
            displayName: "Somebody else",
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db
            .insert(identities)
            .values({ id: uuidv7(), userId: stranger.id, provider: "local", subject: stranger.id });
        await containers.ensureUserRoot(stranger.id);
        const login = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: stranger.email, password }
        });
        stranger.token = login.json().accessToken as string;
    });

    /** Asked for exactly as `Backfill.document` asks for it, query and all. */
    function ask(containerId: string, kind: "content" | "tree", token: string) {
        return app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/crdt?kind=${kind}`,
            headers: { authorization: `Bearer ${token}` }
        });
    }

    it("hands over the content a walk needs to open it offline", async () => {
        const containerId = await newContainer("Never opened");
        const service = new CrdtService(db, app.server.log);
        const author = clientDoc(77);
        await service.applyUpdate(containerId, "content", author.update("what was written here"), "peer-77");

        const read = await ask(containerId, "content", user.token);
        expect(read.statusCode).toBe(200);

        // Not merely a 200: the bytes have to be the document, because a snapshot that decoded to an
        // empty doc would produce exactly the symptom this route was fixed for.
        const copy = new LoroDoc();
        copy.import(Uint8Array.from(Buffer.from(read.json().snapshot as string, "base64")));
        expect(copy.getText("body").toString()).toBe("what was written here");
    });

    it("hands over the tree document too, which is what a directory holds", async () => {
        const read = await ask(rootId, "tree", user.token);
        expect(read.statusCode).toBe(200);
        expect(typeof read.json().snapshot).toBe("string");
    });

    /**
     * The exposure is unchanged, which is the whole argument for opening the route: `ws/sync.ts`
     * hands the same bytes to anyone `acl.resolve` answers for, so this is the same door with the
     * same guard. Somebody with no grant gets 404 — not 403 — because "you may not read this" and
     * "this does not exist" must stay indistinguishable to anyone probing for ids.
     */
    it("tells somebody with no grant that there is nothing there", async () => {
        const containerId = await newContainer("Private");
        const refused = await ask(containerId, "content", stranger.token);
        expect(refused.statusCode).toBe(404);
    });

    it("still refuses a request with no credential at all", async () => {
        const containerId = await newContainer("Unauthenticated");
        const refused = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/crdt?kind=content`
        });
        expect(refused.statusCode).toBe(401);
    });
});

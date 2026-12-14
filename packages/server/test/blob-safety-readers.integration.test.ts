import type { BlobSafetyChanged } from "@note/protocol";
import { inArray } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import pino from "pino";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthPrincipal } from "../src/auth/principal.js";
import { readersOfBlob, safetyFanOutHomes } from "../src/blobs/readers.js";
import { loadConfig } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { blobReferences, blobs, containers, users } from "../src/db/schema.js";
import type { Logger } from "../src/logger.js";
import type { BusListener, BusMessage } from "../src/ws/bus.js";
import type { Connection, ConnectionRegistry } from "../src/ws/gateway.js";
import { NotifyHub, type BlobReaders } from "../src/ws/notify.js";

/**
 * A file's safety change reaches everybody who may read a container holding it (2026-12-14) — and
 * nobody who may not. The guard and the references are real (Postgres); the sockets and the bus are
 * fakes, because what is under test is who is addressed.
 */
const prefix = `blob-safety-readers-${Date.now()}`;

let db: Database;
let close: () => Promise<void>;
let acl: AclService;
const log = pino({ level: "silent" }) as unknown as Logger;

const person = (name: string) => ({ id: uuidv7(), email: `${prefix}-${name}@example.test` });
const actor = person("actor");
const reader = person("reader");
const stranger = person("stranger");
/** Holds an upload ticket's unverified claim on the file in a container of their own: not possession. */
const claimant = person("claimant");

let homeA = "";
let blobId = "";
let sortKey = 0;

async function newContainer(ownerId: string, parentId: string | null, rootId?: string): Promise<string> {
    const id = uuidv7();
    sortKey += 1;
    await db.insert(containers).values({
        id,
        type: "directory",
        pluginId: "note.core",
        parentId,
        rootId: rootId ?? id,
        sortKey: `a${String(sortKey).padStart(6, "0")}`,
        title: `${prefix} ${sortKey}`,
        ownerId
    });
    return id;
}

async function newBlob(): Promise<string> {
    const id = uuidv7();
    const sha256 = randomBytes(32).toString("hex");
    await db.insert(blobs).values({
        id,
        sha256,
        size: 10,
        contentType: "application/pdf",
        storageKey: `${prefix}/${sha256}`,
        status: "ready",
        refcount: 1,
        uploadedBy: actor.id
    });
    return id;
}

interface FakeConnection {
    sent: unknown[];
}

function connection(userId: string): FakeConnection & Connection {
    const sent: unknown[] = [];
    const principal: AuthPrincipal = { userId, role: "member", familyId: "f" };
    return { sent, principal, sendRaw: (message: unknown) => sent.push(message) } as unknown as FakeConnection &
        Connection;
}

function registry(sockets: readonly Connection[]): ConnectionRegistry {
    return {
        all: () => sockets,
        forUser: (userId: string) => sockets.filter((socket) => socket.principal.userId === userId)
    } as unknown as ConnectionRegistry;
}

class FakeBus {
    readonly published: BusMessage[] = [];
    private listener: BusListener | undefined;

    publish(topic: string, header: Record<string, unknown>): void {
        this.published.push({ origin: "here", topic, header });
    }

    subscribe(listener: BusListener): () => void {
        this.listener = listener;
        return () => {
            this.listener = undefined;
        };
    }

    arrive(message: BusMessage): void {
        this.listener?.(message);
    }
}

const readers: BlobReaders = {
    readersAmong: (blob, userIds) => readersOfBlob(db, acl, log, blob, userIds)
};

beforeAll(async () => {
    const config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        REDIS_URL: "redis://127.0.0.1:6399"
    } as NodeJS.ProcessEnv);
    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    acl = new AclService(db);

    for (const user of [actor, reader, stranger, claimant]) {
        await db.insert(users).values({ id: user.id, email: user.email, displayName: user.email, role: "member" });
    }
    const actorRoot = await newContainer(actor.id, null);
    homeA = await newContainer(actor.id, actorRoot, actorRoot);
    // A second home the reader cannot see: being told through one readable home is enough.
    const homeB = await newContainer(actor.id, actorRoot, actorRoot);
    const claimantRoot = await newContainer(claimant.id, null);
    await newContainer(stranger.id, null);
    await acl.replaceGrants(homeA, actor.id, [{ subjectType: "user", subjectId: reader.id, level: "view" }]);

    blobId = await newBlob();
    await db.insert(blobReferences).values([
        { id: uuidv7(), blobId, containerId: homeA, role: "attachment" },
        { id: uuidv7(), blobId, containerId: homeB, role: "attachment" },
        { id: uuidv7(), blobId, containerId: claimantRoot, role: "attachment", verified: false }
    ]);
});

afterAll(async () => {
    if (db) {
        const ids = [actor.id, reader.id, stranger.id, claimant.id];
        await db.delete(containers).where(inArray(containers.ownerId, ids));
        await db.delete(blobs).where(inArray(blobs.uploadedBy, ids));
        await db.delete(users).where(inArray(users.id, ids));
    }
    await close?.();
});

const frameFor = (safety: BlobSafetyChanged["safety"]): BlobSafetyChanged => ({
    channel: "notify",
    type: "blobSafetyChanged",
    blobId,
    safety
});

describe("a file's safety change", () => {
    it("reaches the actor and every reader of a home, and nobody without one", async () => {
        const sockets = {
            actor: connection(actor.id),
            reader: connection(reader.id),
            stranger: connection(stranger.id),
            claimant: connection(claimant.id)
        };
        const bus = new FakeBus();
        const hub = new NotifyHub(registry(Object.values(sockets)), bus, readers);

        hub.blobSafetyChanged(actor.id, blobId, "unsafe");

        // The actor's windows at once, as before; nobody else's until the guard has answered.
        expect(sockets.actor.sent).toEqual([frameFor("unsafe")]);
        await vi.waitFor(() => expect(sockets.reader.sent).toEqual([frameFor("unsafe")]));
        // Once, not again as one of the readers.
        expect(sockets.actor.sent).toEqual([frameFor("unsafe")]);
        expect(sockets.stranger.sent).toEqual([]);
        expect(sockets.claimant.sent).toEqual([]);
        expect(bus.published.map((message) => message.header)).toEqual([
            { userId: actor.id, frame: frameFor("unsafe") },
            { frame: frameFor("unsafe"), exceptUserId: actor.id }
        ]);
    });

    it("reaches the readers connected to another instance, through the bus", async () => {
        const sockets = {
            actor: connection(actor.id),
            reader: connection(reader.id),
            stranger: connection(stranger.id)
        };
        const bus = new FakeBus();
        const hub = new NotifyHub(registry(Object.values(sockets)), bus, readers);
        hub.start();
        try {
            bus.arrive({
                origin: "elsewhere",
                topic: "notify.blobSafetyReaders",
                header: { frame: frameFor("safe"), exceptUserId: actor.id }
            });
            await vi.waitFor(() => expect(sockets.reader.sent).toEqual([frameFor("safe")]));
            // The actor's own frame travels on its own topic; this one must not tell them twice.
            expect(sockets.actor.sent).toEqual([]);
            expect(sockets.stranger.sent).toEqual([]);
            expect(bus.published).toEqual([]);
        } finally {
            hub.stop();
        }
    });

    it("asks nothing when nobody but the actor is connected", async () => {
        const asked = vi.fn(readers.readersAmong);
        const hub = new NotifyHub(registry([connection(actor.id)]), new FakeBus(), { readersAmong: asked });
        hub.blobSafetyChanged(actor.id, blobId, "safe");
        await Promise.resolve();
        expect(asked).not.toHaveBeenCalled();
    });

    it(`asks about the newest ${safetyFanOutHomes} homes only, and says so`, async () => {
        const root = await newContainer(actor.id, null);
        const homes: string[] = [];
        for (let index = 0; index <= safetyFanOutHomes; index += 1) {
            homes.push(uuidv7());
        }
        await db.insert(containers).values(
            homes.map((id, index) => ({
                id,
                type: "directory",
                pluginId: "note.core",
                parentId: root,
                rootId: root,
                sortKey: `b${String(index).padStart(6, "0")}`,
                title: `${prefix} fan-out ${index}`,
                ownerId: actor.id
            }))
        );
        const crowded = await newBlob();
        await db
            .insert(blobReferences)
            .values(homes.map((containerId) => ({ id: uuidv7(), blobId: crowded, containerId, role: "attachment" })));
        // The reader sees only the oldest home, which is past the cap; the stranger only the newest.
        await acl.replaceGrants(homes[0]!, actor.id, [{ subjectType: "user", subjectId: reader.id, level: "view" }]);
        await acl.replaceGrants(homes.at(-1)!, actor.id, [
            { subjectType: "user", subjectId: stranger.id, level: "view" }
        ]);
        const warned = vi.spyOn(log, "warn");

        const told = await readersOfBlob(db, acl, log, crowded, [reader.id, stranger.id, claimant.id]);

        expect([...told]).toEqual([stranger.id]);
        expect(warned).toHaveBeenCalledTimes(1);
        warned.mockRestore();
    });
});

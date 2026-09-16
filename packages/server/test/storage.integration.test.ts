import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import type { ContainerService } from "../src/containers/service.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import {
    blobReferences,
    blobs,
    containers,
    crdtSnapshots,
    crdtUpdates,
    identities,
    storageUsageDeltas,
    users
} from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import type { StorageService } from "../src/storage/service.js";

/**
 * Storage accounting (ADR 0163), against a real Postgres.
 *
 * The counting is done by triggers, so there is nothing here a mock could stand in for: every test
 * performs a write the way the platform performs it and then asks the one question that matters —
 * **does what the triggers kept equal a count taken from scratch?** `note_storage_counted` is that
 * count, and it is also what the migration backfilled with, so agreement is the whole contract.
 */
const prefix = `storagetest-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let storage: StorageService;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };
const other = { id: uuidv7(), email: `${prefix}-other@example.test` };

interface Bucket {
    type: string;
    trashed: boolean;
    containers: number;
    documentBytes: number;
    fileBytes: number;
}

/** What a from-scratch count says, in the shape the maintained counts are compared in. */
async function counted(userId: string): Promise<Bucket[]> {
    const rows = await db.execute<Record<string, string | boolean>>(
        sql`select * from note_storage_counted(${userId}) order by type, trashed`
    );
    return rows.map((row) => ({
        type: String(row.type),
        trashed: Boolean(row.trashed),
        containers: Number(row.containers),
        documentBytes: Number(row.document_bytes),
        fileBytes: Number(row.file_bytes)
    }));
}

/** What the triggers kept: folded counts plus pending deltas, without the empty buckets. */
async function maintained(userId: string): Promise<Bucket[]> {
    const rows = await db.execute<Record<string, string | boolean>>(sql`
        select type, trashed, sum(containers) as containers, sum(document_bytes) as document_bytes,
               sum(file_bytes) as file_bytes
        from (
            select type, trashed, containers, document_bytes, file_bytes from storage_usage where user_id = ${userId}
            union all
            select type, trashed, containers, document_bytes, file_bytes from storage_usage_delta where user_id = ${userId}
        ) as both_halves
        group by type, trashed
        having sum(containers) <> 0 or sum(document_bytes) <> 0 or sum(file_bytes) <> 0
        order by type, trashed
    `);
    return rows.map((row) => ({
        type: String(row.type),
        trashed: Boolean(row.trashed),
        containers: Number(row.containers),
        documentBytes: Number(row.document_bytes),
        fileBytes: Number(row.file_bytes)
    }));
}

async function expectInStep(userId: string): Promise<void> {
    expect(await maintained(userId)).toEqual(await counted(userId));
}

async function document(parentId: string, title: string) {
    return service.create(owner.id, { type: "document", parentId, title, icon: null, config: null });
}

/** Document bytes written the way the CRDT service writes them: an update row per change. */
async function writeUpdate(containerId: string, size: number): Promise<void> {
    await db.insert(crdtUpdates).values({ containerId, docKind: "content", payload: new Uint8Array(size) });
}

/** A file of `size` bytes, attached to a container, verified or still a claim. */
async function attach(containerId: string, size: number, verified = true): Promise<string> {
    const id = uuidv7();
    await db.insert(blobs).values({
        id,
        sha256: `${prefix}-${id}`,
        size,
        contentType: "application/octet-stream",
        storageKey: `test/${id}`,
        status: "ready"
    });
    await db.insert(blobReferences).values({ id: uuidv7(), blobId: id, containerId, role: "content", verified });
    return id;
}

async function login(user: { email: string }): Promise<string> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: user.email, password }
    });
    expect(response.statusCode).toBe(200);
    return response.json().accessToken as string;
}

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
    service = app.server.containerService;
    storage = app.server.storage;

    for (const user of [owner, other]) {
        await db.insert(users).values({
            id: user.id,
            email: user.email,
            displayName: user.email,
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
    }
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from storage_usage_delta where user_id in ${ids}`);
        await db.execute(sql`delete from blob where sha256 like ${`${prefix}%`}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("the triggers keep the count a recount would take", () => {
    it("counts containers by type as they are created", async () => {
        const root = await service.ensureUserRoot(owner.id);
        await document(root.id, "one");
        await document(root.id, "two");

        const types = (await counted(owner.id)).filter((bucket) => bucket.type === "document");
        expect(types).toEqual([expect.objectContaining({ containers: 2, trashed: false })]);
        await expectInStep(owner.id);
    });

    it("follows document bytes through an update, a snapshot and the compaction that drops them", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const page = await document(root.id, "compacted");
        await writeUpdate(page.id, 1000);
        await writeUpdate(page.id, 500);
        await expectInStep(owner.id);

        // What `CrdtService.writeSnapshot` does, in its own shape: one snapshot in, the updates out.
        await db.transaction(async (tx) => {
            await tx.insert(crdtSnapshots).values({
                id: uuidv7(),
                containerId: page.id,
                docKind: "content",
                payload: new Uint8Array(1200),
                version: new Uint8Array(1),
                throughSeq: 0n
            });
            await tx.delete(crdtUpdates).where(eq(crdtUpdates.containerId, page.id));
        });

        const [bucket] = (await maintained(owner.id)).filter((one) => one.type === "document" && !one.trashed);
        expect(bucket?.documentBytes).toBeGreaterThanOrEqual(1200);
        await expectInStep(owner.id);
    });

    it("counts a file only once its bytes are verified, and uncounts it when the reference goes", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const page = await document(root.id, "with a file");
        const before = await maintained(owner.id);

        const blobId = await attach(page.id, 4096, false);
        expect(await maintained(owner.id)).toEqual(before);

        await db.update(blobReferences).set({ verified: true }).where(eq(blobReferences.blobId, blobId));
        await expectInStep(owner.id);
        const fileBytes = (buckets: Bucket[]) => buckets.reduce((sum, bucket) => sum + bucket.fileBytes, 0);
        expect(fileBytes(await maintained(owner.id)) - fileBytes(before)).toBe(4096);

        await db.delete(blobReferences).where(eq(blobReferences.blobId, blobId));
        expect(fileBytes(await maintained(owner.id))).toBe(fileBytes(before));
        await expectInStep(owner.id);
    });

    it("moves a subtree's bytes into the trash and back out on restore", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const page = await document(root.id, "trashed");
        await writeUpdate(page.id, 777);
        await attach(page.id, 2048);

        await service.remove(owner.id, page.id);
        const trashed = (await maintained(owner.id)).find((bucket) => bucket.type === "document" && bucket.trashed);
        expect(trashed).toEqual(expect.objectContaining({ containers: 1, fileBytes: 2048 }));
        expect(trashed?.documentBytes).toBeGreaterThanOrEqual(777);
        await expectInStep(owner.id);

        await service.restore(owner.id, page.id);
        expect((await maintained(owner.id)).some((bucket) => bucket.trashed)).toBe(false);
        await expectInStep(owner.id);
    });

    /**
     * The cascade is the case the design turns on: the container's rows go with it, and by the time a
     * trigger on those tables runs there is no container to say whose they were. Counted once, before.
     */
    it("takes everything off when a container is deleted for good, and not twice", async () => {
        const root = await service.ensureUserRoot(owner.id);
        // Documents only: placing the page writes the root's tree document, and that grows for good.
        const pages = async () => (await maintained(owner.id)).filter((bucket) => bucket.type === "document");
        const before = await pages();
        const page = await document(root.id, "purged");
        await writeUpdate(page.id, 3000);
        await attach(page.id, 1024);

        await db.delete(containers).where(eq(containers.id, page.id));

        expect(await pages()).toEqual(before);
        await expectInStep(owner.id);
    });

    it("moves a container to its new owner when ownership changes", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const page = await document(root.id, "given away");
        await writeUpdate(page.id, 900);

        await db.update(containers).set({ ownerId: other.id }).where(eq(containers.id, page.id));

        await expectInStep(owner.id);
        await expectInStep(other.id);
        expect(await maintained(other.id)).toEqual([
            expect.objectContaining({ type: "document", containers: 1, documentBytes: 900 })
        ]);

        await db.delete(containers).where(eq(containers.id, page.id));
        await expectInStep(other.id);
    });

    it("costs a rename nothing", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const page = await document(root.id, "renamed");
        // This owner's rows and not the table's, because the table is the whole instance's: a dev
        // stack on the same database, or any other suite in the same run, appends rows of its own
        // between these two reads, and a global `max(id)` then moves for reasons this test is not
        // about. It said "expected 95023 to be 95020" in a full run on 2026-09-16 and passed alone.
        const deltasHere = async (): Promise<string | null> => {
            const [row] = await db.execute<{ last: string | null }>(
                sql`select max(id)::text as last from storage_usage_delta where user_id = ${owner.id}`
            );
            return row!.last;
        };
        const last = await deltasHere();

        await db.update(containers).set({ title: "renamed again" }).where(eq(containers.id, page.id));

        expect(await deltasHere()).toBe(last);
    });
});

describe("folding and recounting", () => {
    it("folds the deltas into the counts without changing the answer", async () => {
        const before = await maintained(owner.id);
        await storage.fold();

        const pending = await db.select().from(storageUsageDeltas).where(eq(storageUsageDeltas.userId, owner.id));
        expect(pending).toEqual([]);
        expect(await maintained(owner.id)).toEqual(before);
        await expectInStep(owner.id);
    });

    it("repairs a count the triggers got wrong", async () => {
        await db.insert(storageUsageDeltas).values({
            userId: owner.id,
            type: "document",
            trashed: false,
            documentBytes: 123_456
        });
        expect(await maintained(owner.id)).not.toEqual(await counted(owner.id));

        await storage.recount(owner.id);

        await expectInStep(owner.id);
    });
});

describe("GET /api/storage", () => {
    /**
     * Through the route and not the service, because the response schema is read in both directions
     * (CLAUDE.md) and a reply that does not encode is a 500 the service's own test cannot see.
     */
    it("answers the account's own storage by type, with the trash and the files once each", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const page = await document(root.id, "reported");
        const shared = await attach(page.id, 10_000);
        // The same file in a second container: two attachments by type, one object in the bucket.
        const second = await document(root.id, "reported twice");
        await db.insert(blobReferences).values({ id: uuidv7(), blobId: shared, containerId: second.id });

        const token = await login(owner);
        const response = await app.server.inject({
            method: "GET",
            url: "/api/storage",
            headers: { authorization: `Bearer ${token}` }
        });

        expect(response.statusCode).toBe(200);
        const body = response.json();
        const documents = body.types.find((entry: { type: string }) => entry.type === "document");
        expect(documents.fileBytes).toBeGreaterThanOrEqual(20_000);
        expect(body.files.bytes).toBeLessThan(documents.fileBytes);
        expect(body.files.count).toBeGreaterThanOrEqual(1);
        expect(Date.parse(body.measuredAt)).not.toBeNaN();

        // Nothing of somebody else's: the other account's answer has none of this.
        const theirs = await app.server.inject({
            method: "GET",
            url: "/api/storage",
            headers: { authorization: `Bearer ${await login(other)}` }
        });
        expect(theirs.json().files.bytes).toBe(0);
    });

    it("refuses an anonymous caller", async () => {
        const response = await app.server.inject({ method: "GET", url: "/api/storage" });
        expect(response.statusCode).toBe(401);
    });
});

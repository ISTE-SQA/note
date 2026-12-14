import { eq, inArray, sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config.js";
import type { ContainerChangeEvent } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { blobs, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * Bytes the platform stores itself — a render's output, through `BlobService.store` — are a change to
 * the container that now lists them, as an upload is (ADR 0103). Until 2026-12-14 this was the one
 * path that added a reference without touching the container, so its `rev` stayed put and no socket
 * or change feed ever said the export was there.
 *
 * The bucket is the real rustfs from `infra/docker-compose.yaml`, as in `blobs.integration.test.ts`.
 */
const prefix = `blobstore-${Date.now()}`;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let app: App;
let db: Database;
let close: () => Promise<void>;
let rootId = "";

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };

async function newContainer(title: string): Promise<string> {
    const id = uuidv7();
    await db.insert(containers).values({
        id,
        type: "directory",
        pluginId: "note.core",
        parentId: rootId,
        rootId,
        sortKey: `a${Date.now()}`,
        title,
        ownerId: owner.id
    });
    return id;
}

async function rev(containerId: string): Promise<bigint> {
    const [row] = await db.execute<{ rev: string }>(sql`select rev from container where id = ${containerId}`);
    return BigInt(row!.rev);
}

beforeAll(async () => {
    const config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        // Nothing listens here, so the queue runs extraction in this process rather than on the stack's.
        REDIS_URL: "redis://127.0.0.1:6399",
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID ?? "noteaccess",
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY ?? "notesecret"
    } as NodeJS.ProcessEnv);
    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
    await db.insert(users).values({
        id: owner.id,
        email: owner.email,
        displayName: owner.email,
        role: "member",
        passwordHash: await hashPassword("test-password-not-secret")
    });
    await db.insert(identities).values({ id: uuidv7(), userId: owner.id, provider: "local", subject: owner.id });
    rootId = (await app.server.containerService.ensureUserRoot(owner.id)).id;
});

afterAll(async () => {
    if (db) {
        const mine = await db
            .select({ id: blobs.id, storageKey: blobs.storageKey })
            .from(blobs)
            .where(eq(blobs.uploadedBy, owner.id));
        for (const row of mine) {
            await app?.server.blobStorage.delete(row.storageKey).catch(() => undefined);
        }
        if (mine.length > 0) {
            await db.delete(blobs).where(
                inArray(
                    blobs.id,
                    mine.map((row) => row.id)
                )
            );
        }
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("bytes the platform stores itself", () => {
    it("move the container's rev and announce it once the reference is written", async () => {
        const containerId = await newContainer("exported");
        const before = await rev(containerId);
        const heard: ContainerChangeEvent[] = [];
        const stop = app.server.containerService.onChange((event) => heard.push(event));
        try {
            await app.server.blobService.store(randomBytes(64), "application/pdf", {
                containerId,
                role: "export",
                uploadedBy: owner.id
            });
        } finally {
            stop();
        }

        expect(await rev(containerId)).toBeGreaterThan(before);
        expect(heard.filter((event) => event.containerId === containerId)).toEqual([
            { containerId, parentId: rootId, change: "updated" }
        ]);
    });
});

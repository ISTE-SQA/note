import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config.js";
import type { ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, notifications, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import type { NotificationService } from "../src/shell/notifications.js";

/**
 * A container destroyed for good takes the notifications about it with it — `notification.container_id`
 * is `on delete cascade` — and since 2026-12-14 their recipients are told, with the frame a dismissal
 * sends. Before, the rows vanished in silence and every open centre and unread badge kept them until
 * a reload.
 */
const prefix = `notecascade-${Date.now()}`;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let centre: NotificationService;
let rootId = "";

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };

type ReadEvent = Parameters<NonNullable<NotificationService["onRead"]>>[0];

async function folder(parentId: string, title: string): Promise<string> {
    return (await service.create(owner.id, { type: "directory", parentId, title, icon: null, config: null })).id;
}

/** A notification for the owner about `containerId`, as a workflow's notify step would store it. */
async function notifyAbout(containerId: string, read = false): Promise<string> {
    const id = uuidv7();
    await db.insert(notifications).values({
        id,
        userId: owner.id,
        source: `workflow:${uuidv7()}`,
        kind: "test",
        containerId,
        title: "about a container",
        readAt: read ? new Date() : null
    });
    return id;
}

/** Runs `action` and answers every read event the centre raised meanwhile, passing each on as before. */
async function readsDuring(action: () => Promise<unknown>): Promise<ReadEvent[]> {
    const seen: ReadEvent[] = [];
    const original = centre.onRead;
    centre.onRead = (event) => {
        seen.push(event);
        original?.(event);
    };
    try {
        await action();
    } finally {
        centre.onRead = original;
    }
    return seen;
}

beforeAll(async () => {
    const config = loadConfig({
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
    centre = app.server.notifications;
    // What the app's wiring does (core-services.ts); repeated so this suite says what it depends on.
    service.attachNotifications(centre);
    await db.insert(users).values({
        id: owner.id,
        email: owner.email,
        displayName: owner.email,
        role: "member",
        passwordHash: await hashPassword("test-password-not-secret")
    });
    await db.insert(identities).values({ id: uuidv7(), userId: owner.id, provider: "local", subject: owner.id });
    rootId = (await service.ensureUserRoot(owner.id)).id;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from notification where user_id in ${ids}`);
        const owned = sql`(select id from container where owner_id in ${ids})`;
        await db.execute(sql`delete from crdt_update where container_id in ${owned}`);
        await db.execute(sql`delete from crdt_snapshot where container_id in ${owned}`);
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("a purge", () => {
    it("tells the recipient that notifications about what it destroyed are gone", async () => {
        const doomed = await folder(rootId, "doomed");
        const child = await folder(doomed, "child");
        const keeps = await folder(rootId, "keeps");
        const aboutDoomed = await notifyAbout(doomed);
        const aboutChild = await notifyAbout(child, true);
        const aboutKept = await notifyAbout(keeps);
        await service.remove(owner.id, doomed);

        const seen = await readsDuring(() => service.purgeSubtree(doomed));

        expect(seen).toHaveLength(1);
        expect(seen[0]!.userId).toBe(owner.id);
        expect(seen[0]!.removed).toBe(true);
        expect(seen[0]!.all).toBe(false);
        expect(new Set(seen[0]!.ids)).toEqual(new Set([aboutDoomed, aboutChild]));
        // Counted after the delete: the unread one about the kept folder is all that is left.
        expect(seen[0]!.unreadCount).toBe(1);
        const left = await db
            .select({ id: notifications.id })
            .from(notifications)
            .where(eq(notifications.userId, owner.id));
        expect(left.map((row) => row.id)).toEqual([aboutKept]);
    });

    it("says nothing when nothing destroyed had a notification", async () => {
        const doomed = await folder(rootId, "quiet");
        await service.remove(owner.id, doomed);

        expect(await readsDuring(() => service.purgeSubtree(doomed))).toEqual([]);
    });
});

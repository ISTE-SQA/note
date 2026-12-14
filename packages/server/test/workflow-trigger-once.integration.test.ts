import { sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config.js";
import type { ContainerChangeEvent, ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import type { Logger } from "../src/logger.js";
import { WorkflowSubscriptions, type DeliveryRequest, type SubscriptionsDeps } from "../src/workflows/subscriptions.js";

/**
 * One person's action starts one `container.changed` run (2026-12-14). A re-homing restore announces
 * `moved` and then `restored`, a restore announces the links and grants it brings back, and a page's
 * settle announces the embeds it re-keyed — every one of them needed by a reader, and none of them a
 * second action. The events say so (`ContainerChangeEvent.incidental`) and the trigger skips them.
 *
 * What the service actually emits for each action is fed to a `WorkflowSubscriptions` whose
 * `deliver` is a spy: the delivery itself (matching, ACL, runs) is `workflows.integration.test.ts`'s.
 */
const prefix = `wftrigger-${Date.now()}`;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let subscriptions: WorkflowSubscriptions;
let rootId = "";

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };

async function folder(parentId: string, title: string): Promise<string> {
    return (await service.create(owner.id, { type: "directory", parentId, title, icon: null, config: null })).id;
}

/** A row living inside the page, which the page's embeds may therefore place (ADR 0011). */
async function inside(pageId: string, title: string): Promise<string> {
    const id = uuidv7();
    await db.insert(containers).values({
        id,
        type: "directory",
        pluginId: "note.core",
        parentId: pageId,
        rootId,
        sortKey: `a${title}`,
        title,
        ownerId: owner.id
    });
    return id;
}

/** Runs `action`, hands every event it raised to the triggers, and answers what they delivered. */
async function deliveredBy(action: () => Promise<unknown>): Promise<DeliveryRequest[]> {
    const heard: ContainerChangeEvent[] = [];
    const stop = service.onChange((event) => heard.push(event));
    try {
        await action();
    } finally {
        stop();
    }
    const deliver = vi.spyOn(subscriptions, "deliver").mockResolvedValue(0);
    try {
        for (const event of heard) {
            await subscriptions.onContainerChanged(event);
        }
        return deliver.mock.calls.map(([request]) => request);
    } finally {
        deliver.mockRestore();
    }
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
    const log = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as unknown as Logger;
    // Only `db` and `log` are reached: `deliver`, which uses the rest, is a spy in every test.
    subscriptions = new WorkflowSubscriptions({ db, log } as unknown as SubscriptionsDeps);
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

describe("a restore", () => {
    it("fires once, as `restored`, when it re-homes the container", async () => {
        const parent = await folder(rootId, "goes first");
        const child = await folder(parent, "comes back alone");
        await service.remove(owner.id, child);
        await service.remove(owner.id, parent);

        const delivered = await deliveredBy(() => service.restore(owner.id, child));

        expect(delivered.map((request) => [request.containerId, request.payload.change])).toEqual([
            [child, "restored"]
        ]);
    });

    it("fires once for the subject, not again for a link it brings back", async () => {
        const subject = await folder(rootId, "linked to");
        const elsewhere = await folder(rootId, "elsewhere");
        await service.create(owner.id, {
            type: "link",
            parentId: elsewhere,
            title: "link",
            icon: null,
            config: null,
            linkTo: subject
        });
        await service.remove(owner.id, subject);

        const delivered = await deliveredBy(() => service.restore(owner.id, subject));

        expect(delivered.map((request) => [request.containerId, request.payload.change])).toEqual([
            [subject, "restored"]
        ]);
    });
});

describe("a reorder", () => {
    it("fires nothing within the same folder, and `moved` into another", async () => {
        const parent = await folder(rootId, "siblings");
        await folder(parent, "first");
        const second = await folder(parent, "second");
        const other = await folder(rootId, "other");

        expect(await deliveredBy(() => service.move(owner.id, second, { parentId: parent, index: 0 }))).toEqual([]);
        const moved = await deliveredBy(() => service.move(owner.id, second, { parentId: other }));
        expect(moved.map((request) => [request.containerId, request.payload.change])).toEqual([[second, "moved"]]);
    });

    it("fires nothing when a page's settle only swaps its embeds", async () => {
        const page = uuidv7();
        await db.insert(containers).values({
            id: page,
            type: "document",
            pluginId: "dev.note.document",
            parentId: rootId,
            rootId,
            sortKey: `a${Date.now()}`,
            title: "a page of embeds",
            ownerId: owner.id
        });
        const first = await inside(page, "first embed");
        const second = await inside(page, "second embed");
        const doc = new LoroDoc();
        doc.setPeerId(7201);
        const embed = (id: string) => `!embed[${id}]{mode=embed}`;
        const settle = async (source: string): Promise<void> => {
            const before = doc.oplogVersion();
            const text = doc.getText("content");
            text.delete(0, text.length);
            text.insert(0, source);
            doc.commit();
            const crdt = app.server.crdtService;
            await crdt.applyUpdate(page, "content", doc.export({ mode: "update", from: before }), `peer-${prefix}`);
            await crdt.settleNow(page, "content");
        };
        await settle(`${embed(first)}\n\n${embed(second)}\n`);

        const delivered = await deliveredBy(() => settle(`${embed(second)}\n\n${embed(first)}\n`));

        expect(delivered.filter((request) => [first, second].includes(request.containerId!))).toEqual([]);
    });
});

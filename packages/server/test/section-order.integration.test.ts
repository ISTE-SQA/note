import { and, eq, isNull, sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config.js";
import type { ContainerChangeEvent, ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * A settle that only **reorders** a page's children announces the rows it moved (2026-12-14).
 *
 * Open views answer from pushed rows (ADR 0103, ADR 0135), and the projection used to rewrite a sort
 * key in silence when nothing else about the row changed — so a heading moved above another stayed
 * below it in every other sidebar. The other half is that typing must not become an event storm: a
 * settle that moved nothing announces nothing, though the projection rewrites every key of every
 * level on every settle and the tree document puts its own back.
 *
 * The page is inserted as a row rather than created, as `projection.integration.test.ts` does: the
 * `document` type comes from a plugin, and the row is all the projection reads.
 */
const prefix = `secorder-${Date.now()}`;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let rootId = "";

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };

async function newPage(): Promise<string> {
    const id = uuidv7();
    await db.insert(containers).values({
        id,
        type: "document",
        pluginId: "dev.note.document",
        parentId: rootId,
        rootId,
        sortKey: `a${Date.now()}`,
        title: "a page with an outline",
        ownerId: owner.id
    });
    return id;
}

/** Replaces the page's text as a browser would, settles it, and answers the events the settle raised. */
async function settle(pageId: string, doc: LoroDoc, source: string): Promise<ContainerChangeEvent[]> {
    const before = doc.oplogVersion();
    const text = doc.getText("content");
    text.delete(0, text.length);
    text.insert(0, source);
    doc.commit();
    const heard: ContainerChangeEvent[] = [];
    const stop = service.onChange((event) => heard.push(event));
    try {
        const crdt = app.server.crdtService;
        await crdt.applyUpdate(pageId, "content", doc.export({ mode: "update", from: before }), `peer-${prefix}`);
        await crdt.settleNow(pageId, "content");
    } finally {
        stop();
    }
    return heard;
}

/** A container living inside the page, which the page's embeds may therefore place (ADR 0011). */
async function childOf(pageId: string, title: string): Promise<string> {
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

/** The page's live children, in the order the columns hold them. */
async function children(pageId: string): Promise<{ id: string; title: string }[]> {
    return db
        .select({ id: containers.id, title: containers.title })
        .from(containers)
        .where(and(eq(containers.parentId, pageId), isNull(containers.deletedAt)))
        .orderBy(containers.sortKey, containers.id);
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

describe("reordering what a page embeds", () => {
    /**
     * A section's `config.path` is its index, so a heading that moves is rewritten — and announced —
     * anyway. An embed carries no such thing: dragging one below the next changed its sort key and
     * nothing else, and that was the rewrite nobody heard.
     */
    it("announces each embed whose place changed, once, and nothing for a settle that moved none", async () => {
        const page = await newPage();
        const first = await childOf(page, "first");
        const second = await childOf(page, "second");
        const doc = new LoroDoc();
        doc.setPeerId(7001);
        const embed = (id: string) => `!embed[${id}]{mode=embed}`;

        await settle(page, doc, `${embed(first)}\n\n${embed(second)}\n`);
        expect((await children(page)).map((row) => row.id)).toEqual([first, second]);

        // Typing around them: every key is rewritten in the pass and the tree document's put back.
        const typing = await settle(page, doc, `Intro.\n\n${embed(first)}\n\n${embed(second)}\n`);
        expect(typing.filter((event) => event.parentId === page)).toEqual([]);

        const swapped = await settle(page, doc, `Intro.\n\n${embed(second)}\n\n${embed(first)}\n`);
        expect((await children(page)).map((row) => row.id)).toEqual([second, first]);
        const told = swapped.filter((event) => event.parentId === page);
        expect(told.length).toBeGreaterThan(0);
        for (const event of told) {
            expect(event.change).toBe("updated");
        }
        const ids = told.map((event) => event.containerId);
        expect(new Set(ids).size).toBe(ids.length);
    });
});

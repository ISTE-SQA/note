import { ContainerTree } from "@note/container-model";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config.js";
import type { ContainerChangeEvent, ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { containerRemovals, containers, identities, notifications, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import type { NotificationService } from "../src/shell/notifications.js";

/**
 * A section or code block typed out of a page is destroyed like any other container (2026-12-14):
 * through `ContainerService.destroyWithin`, inside the projection's transaction. It used to be a
 * bare `delete`, so the notifications about it went by cascade with no frame to their recipients,
 * and a link to it went the same way without a `deleted` event or a detach from its own document.
 *
 * Each page opens with a line of prose: a lone heading at the top is the page's title, not a section.
 *
 * The page is inserted as a row, as `section-order.integration.test.ts` does: the `document` type
 * comes from a plugin, and the row is all the projection reads.
 */
const prefix = `secdestroy-${Date.now()}`;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let centre: NotificationService;
let rootId = "";

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };

type ReadEvent = Parameters<NonNullable<NotificationService["onRead"]>>[0];

async function newPage(): Promise<string> {
    const id = uuidv7();
    await db.insert(containers).values({
        id,
        type: "document",
        pluginId: "dev.note.document",
        parentId: rootId,
        rootId,
        sortKey: `a${Date.now()}`,
        title: "a page that loses a heading",
        ownerId: owner.id
    });
    return id;
}

/**
 * Replaces the page's text as a browser would and settles it. Answers the container events and the
 * notification read events the settle raised.
 */
async function settle(
    pageId: string,
    doc: LoroDoc,
    source: string
): Promise<{ events: ContainerChangeEvent[]; reads: ReadEvent[] }> {
    const before = doc.oplogVersion();
    const text = doc.getText("content");
    text.delete(0, text.length);
    text.insert(0, source);
    doc.commit();
    const events: ContainerChangeEvent[] = [];
    const reads: ReadEvent[] = [];
    const stop = service.onChange((event) => events.push(event));
    const original = centre.onRead;
    centre.onRead = (event) => {
        reads.push(event);
        original?.(event);
    };
    try {
        const crdt = app.server.crdtService;
        await crdt.applyUpdate(pageId, "content", doc.export({ mode: "update", from: before }), `peer-${prefix}`);
        await crdt.settleNow(pageId, "content");
    } finally {
        stop();
        centre.onRead = original;
    }
    return { events, reads };
}

/** The page's live child of `type` titled `title`. */
async function childTitled(pageId: string, type: string, title: string): Promise<string> {
    const [row] = await db
        .select({ id: containers.id })
        .from(containers)
        .where(
            and(
                eq(containers.parentId, pageId),
                eq(containers.type, type),
                eq(containers.title, title),
                isNull(containers.deletedAt)
            )
        );
    expect(row).toBeDefined();
    return row!.id;
}

/** A notification for the owner about `containerId`, as a workflow's notify step would store it. */
async function notifyAbout(containerId: string): Promise<string> {
    const id = uuidv7();
    await db.insert(notifications).values({
        id,
        userId: owner.id,
        source: `workflow:${uuidv7()}`,
        kind: "test",
        containerId,
        title: "about a heading"
    });
    return id;
}

/** The ids the owner's tree document places, detached ones left out. */
async function placed(): Promise<string[]> {
    const doc = await app.server.crdtService.document(rootId, "tree");
    return new ContainerTree(doc, rootId).placements().map((placement) => placement.containerId);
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

describe("a heading typed away", () => {
    it("tells the recipient its notifications went, and leaves the feed a tombstone", async () => {
        const page = await newPage();
        const doc = new LoroDoc();
        doc.setPeerId(7101);
        await settle(page, doc, "Intro.\n\n# Keeps\n\nOne.\n\n# Goes\n\nTwo.\n");
        const keeps = await childTitled(page, "document.section", "Keeps");
        const goes = await childTitled(page, "document.section", "Goes");
        const aboutGoes = await notifyAbout(goes);
        const aboutKeeps = await notifyAbout(keeps);

        const { events, reads } = await settle(page, doc, "Intro.\n\n# Keeps\n\nOne.\n\nTwo.\n");

        expect(events).toContainEqual({ containerId: goes, parentId: page, change: "deleted" });
        expect(reads).toHaveLength(1);
        expect(reads[0]!.userId).toBe(owner.id);
        expect(reads[0]!.removed).toBe(true);
        expect(reads[0]!.ids).toEqual([aboutGoes]);
        const left = await db
            .select({ id: notifications.id })
            .from(notifications)
            .where(eq(notifications.userId, owner.id));
        expect(left.map((row) => row.id)).toEqual([aboutKeeps]);
        // What the change feed reads a removal from (ADR 0103).
        const tombstones = await db
            .select({ containerId: containerRemovals.containerId })
            .from(containerRemovals)
            .where(eq(containerRemovals.containerId, goes));
        expect(tombstones).toHaveLength(1);
    });

    it("takes a link to it along, announced under the link's own parent", async () => {
        const page = await newPage();
        const doc = new LoroDoc();
        doc.setPeerId(7102);
        await settle(page, doc, "Intro.\n\n# Linked\n\nText.\n");
        const section = await childTitled(page, "document.section", "Linked");
        const link = await service.create(owner.id, {
            type: "link",
            parentId: rootId,
            title: "to the heading",
            icon: null,
            config: null,
            linkTo: section
        });
        expect(await placed()).toContain(link.id);

        const { events } = await settle(page, doc, "Intro.\n\nText.\n");

        expect(events).toContainEqual({ containerId: link.id, parentId: rootId, change: "deleted" });
        const rows = await db
            .select({ id: containers.id })
            .from(containers)
            .where(inArray(containers.id, [section, link.id]));
        expect(rows).toEqual([]);
        expect(await placed()).not.toContain(link.id);
    });

    it("does the same for a fenced block that is deleted", async () => {
        const page = await newPage();
        const doc = new LoroDoc();
        doc.setPeerId(7103);
        await settle(page, doc, "Intro.\n\n```ts title=gone.ts\nconst a = 1;\n```\n");
        const [block] = await db
            .select({ id: containers.id })
            .from(containers)
            .where(and(eq(containers.parentId, page), eq(containers.type, "document.code")));
        expect(block).toBeDefined();
        const aboutBlock = await notifyAbout(block!.id);

        const { reads } = await settle(page, doc, "Intro.\n");

        expect(reads.map((event) => event.ids)).toEqual([[aboutBlock]]);
    });
});

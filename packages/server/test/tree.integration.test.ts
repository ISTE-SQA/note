import { ContainerTree } from "@note/container-model";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import type { ContainerService } from "../src/containers/service.js";
import type { TreeService } from "../src/containers/tree.js";
import type { CrdtService } from "../src/crdt/service.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import { LoroDoc } from "loro-crdt";

/**
 * The containment tree as a CRDT (ADR 0040), against a real Postgres.
 *
 * What is being checked is not "does a move work" — `containers.integration.test.ts` has done that
 * since Milestone 1 — but that the **document is the authority and the columns follow it**, in both
 * directions: a REST call writes the document and then the columns, and a peer's update writes the
 * columns from the document. The last two tests are the reason the ADR exists at all: two peers that
 * cannot see each other, editing the same structure, ending up in the same place.
 */
const prefix = `treetest-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let tree: TreeService;
let crdt: CrdtService;
let rootId: string;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };

/** The document, as a fresh reader of it sees it — never a handle held across an await. */
async function placements(docId: string): Promise<Map<string, { parentId: string | null; sortKey: string }>> {
    const doc = await crdt.document(docId, "tree");
    return new Map(
        new ContainerTree(doc, docId)
            .placements()
            .map((placement) => [placement.containerId, { parentId: placement.parentId, sortKey: placement.sortKey }])
    );
}

async function columns(id: string): Promise<{ parentId: string | null; sortKey: string; deletedAt: Date | null }> {
    const [row] = await db
        .select({ parentId: containers.parentId, sortKey: containers.sortKey, deletedAt: containers.deletedAt })
        .from(containers)
        .where(eq(containers.id, id))
        .limit(1);
    return row!;
}

async function makeDirectory(parentId: string, title: string): Promise<string> {
    const created = await service.create(owner.id, {
        type: "directory",
        parentId,
        title,
        icon: null,
        config: null,
        linkTo: null
    });
    return created.id;
}

/** Children of a parent, in the order the sidebar would draw them. */
async function order(parentId: string): Promise<string[]> {
    const rows = await db.execute<{ id: string }>(sql`
        select id from ${containers}
        where parent_id = ${parentId} and deleted_at is null
        order by sort_key asc, id asc
    `);
    return rows.map((row) => row.id);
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
    tree = app.server.treeService;
    crdt = app.server.crdtService;

    await db.insert(users).values({
        id: owner.id,
        email: owner.email,
        displayName: owner.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: owner.id, provider: "local", subject: owner.id });
    rootId = (await service.ensureUserRoot(owner.id)).id;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db
            .delete(aclGrants)
            .where(sql`${aclGrants.containerId} in (select id from container where owner_id in ${ids})`);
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

describe("the document decides", () => {
    it("puts a new container in the tree document and takes its sort key from there", async () => {
        const id = await makeDirectory(rootId, "First");

        const inDocument = (await placements(rootId)).get(id);
        expect(inDocument?.parentId).toBe(rootId);
        expect((await columns(id)).sortKey).toBe(inDocument?.sortKey);
    });

    it("orders siblings by what the document says, not by insertion", async () => {
        const parent = await makeDirectory(rootId, "Ordered");
        const first = await makeDirectory(parent, "one");
        const second = await makeDirectory(parent, "two");
        expect(await order(parent)).toEqual([first, second]);

        // To the front. The index is among the siblings a person can see, which is what the sidebar
        // sends and what `TreeService` translates into an index over the document's nodes.
        await service.move(owner.id, second, { parentId: parent, index: 0 });
        expect(await order(parent)).toEqual([second, first]);
        expect((await placements(rootId)).get(second)?.sortKey).toBe((await columns(second)).sortKey);
    });

    it("moves a subtree and keeps the document and the columns saying the same thing", async () => {
        const from = await makeDirectory(rootId, "From");
        const to = await makeDirectory(rootId, "To");
        const page = await makeDirectory(from, "Page");

        await service.move(owner.id, from, { parentId: to });

        const inDocument = await placements(rootId);
        expect(inDocument.get(from)?.parentId).toBe(to);
        expect(inDocument.get(page)?.parentId).toBe(from);
        expect((await columns(from)).parentId).toBe(to);
    });

    it("refuses to move a container into its own subtree", async () => {
        const outer = await makeDirectory(rootId, "Outer");
        const inner = await makeDirectory(outer, "Inner");

        await expect(service.move(owner.id, outer, { parentId: inner })).rejects.toThrow();
        expect((await placements(rootId)).get(outer)?.parentId).toBe(rootId);
    });

    it("records the trash in the document, and takes it out again", async () => {
        const id = await makeDirectory(rootId, "Trashable");

        await service.remove(owner.id, id);
        const doc = await crdt.document(rootId, "tree");
        expect(new ContainerTree(doc, rootId).placementOf(id)?.deletedAt).not.toBeNull();

        await service.restore(owner.id, id);
        const after = await crdt.document(rootId, "tree");
        expect(new ContainerTree(after, rootId).placementOf(id)?.deletedAt).toBeNull();
    });
});

describe("a peer's structural edit", () => {
    /**
     * What the desktop app will do (phase 5 of the desktop plan) and what any second peer does today:
     * import the document, move something in it, hand the update back. Nothing here goes through
     * `ContainerService`; the columns are written by the mirror alone.
     */
    async function asPeer(mutation: (tree: ContainerTree) => void): Promise<void> {
        const snapshot = await crdt.exportFrom(rootId, "tree", undefined);
        const peer = new LoroDoc();
        peer.import(snapshot);
        const before = peer.oplogVersion();
        mutation(new ContainerTree(peer, rootId));
        peer.commit();
        await crdt.applyUpdate(rootId, "tree", peer.export({ mode: "update", from: before }), "a-peer");
        await crdt.settleNow(rootId, "tree");
    }

    it("is mirrored into the columns", async () => {
        const from = await makeDirectory(rootId, "PeerFrom");
        const to = await makeDirectory(rootId, "PeerTo");
        const page = await makeDirectory(from, "PeerPage");

        await asPeer((peerTree) => peerTree.place(page, to));

        const row = await columns(page);
        expect(row.parentId).toBe(to);
        expect(row.sortKey).toBe((await placements(rootId)).get(page)?.sortKey);
    });

    it("puts a container in the trash without a REST call", async () => {
        const id = await makeDirectory(rootId, "PeerTrash");

        await asPeer((peerTree) => peerTree.setDeleted(id, new Date().toISOString()));

        expect((await columns(id)).deletedAt).not.toBeNull();
    });

    it("converges with a move the server made at the same time", async () => {
        const left = await makeDirectory(rootId, "RaceLeft");
        const right = await makeDirectory(rootId, "RaceRight");
        const page = await makeDirectory(rootId, "RacePage");

        // The peer forks *before* the server's move, so neither has seen the other — which is the
        // situation a laptop that was closed for a week comes back in.
        const snapshot = await crdt.exportFrom(rootId, "tree", undefined);
        const peer = new LoroDoc();
        peer.import(snapshot);
        const before = peer.oplogVersion();
        new ContainerTree(peer, rootId).place(page, left);
        peer.commit();

        await service.move(owner.id, page, { parentId: right });
        await crdt.applyUpdate(rootId, "tree", peer.export({ mode: "update", from: before }), "a-peer");
        await crdt.settleNow(rootId, "tree");

        // One answer, whichever it is, in both places. There is no conflict UI in this product
        // (CLAUDE.md §4.3) and this is the case that would otherwise want one.
        const settled = (await placements(rootId)).get(page)?.parentId;
        expect([left, right]).toContain(settled);
        expect((await columns(page)).parentId).toBe(settled);
    });
});

describe("rebuilding a document from the columns", () => {
    it("is idempotent and leaves the order alone", async () => {
        const parent = await makeDirectory(rootId, "Rebuildable");
        const first = await makeDirectory(parent, "a");
        const second = await makeDirectory(parent, "b");
        const third = await makeDirectory(parent, "c");
        await service.move(owner.id, third, { parentId: parent, index: 0 });
        const expected = await order(parent);
        expect(expected).toEqual([third, first, second]);

        await tree.rebuild(rootId);
        await tree.rebuild(rootId);

        expect(await order(parent)).toEqual(expected);
        const inDocument = await placements(rootId);
        for (const id of expected) {
            expect(inDocument.get(id)?.sortKey).toBe((await columns(id)).sortKey);
        }
    });
});

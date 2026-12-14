import { ContainerTree } from "@note/container-model";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config.js";
import type { ContainerService } from "../src/containers/service.js";
import type { TreeService } from "../src/containers/tree.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * Two races between a tree document's settle (`TreeService.reconcile`) and a REST write that is half
 * done, each forced here deterministically by calling `reconcile` at the moment the settle would land.
 * Under load both happened in `tree.integration` and `trash.integration` a few times in twenty runs.
 */
const prefix = `treerace-${Date.now()}`;

let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let tree: TreeService;
const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };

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
    tree = app.server.treeService;
    await db.insert(users).values({
        id: owner.id,
        email: owner.email,
        displayName: owner.email,
        role: "member",
        passwordHash: await hashPassword("not-a-secret")
    });
    await db.insert(identities).values({ id: uuidv7(), userId: owner.id, provider: "local", subject: owner.id });
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

async function folder(parentId: string, title: string) {
    return service.create(owner.id, { type: "directory", parentId, title, icon: null, config: null });
}

async function deletedAt(id: string): Promise<Date | null | undefined> {
    const [row] = await db.select({ deletedAt: containers.deletedAt }).from(containers).where(eq(containers.id, id));
    return row?.deletedAt;
}

/**
 * `ContainerService.create` places the node first and inserts the row after it. A settle that read
 * the region before the insert, and asked about the node after it, took the new container for a
 * stray from another tree and detached it — for good, since reconcile skips rows without a node.
 */
it("keeps the node of a container created while a settle reads its region", async () => {
    const root = await service.ensureUserRoot(owner.id);
    const id = uuidv7();
    const sortKey = await tree.place(id, root.id);
    const target = tree as unknown as { region: (docId: string) => Promise<unknown[]> };
    const original = target.region.bind(tree);
    target.region = async (docId: string) => {
        const rows = await original(docId);
        await db.insert(containers).values({
            id,
            type: "directory",
            pluginId: "note.core",
            parentId: root.id,
            rootId: root.id,
            sortKey,
            title: "created during the settle",
            ownerId: owner.id
        });
        return rows;
    };
    try {
        await tree.reconcile(root.id);
    } finally {
        target.region = original;
    }

    const doc = await app.server.crdtService.document(root.id, "tree");
    expect(new ContainerTree(doc, root.id).placementOf(id)?.parentId).toBe(root.id);
});

/**
 * `ContainerService.restore` clears the flag in the document, then restores what its delete stamped.
 * A settle in between used to restore the whole subtree, bringing back a child trashed on its own
 * earlier (ADR 0123). The reconciler now takes back only the rows carrying the subject's stamp.
 */
it("a settle between a restore's flag and its SQL brings back only that delete's rows", async () => {
    const root = await service.ensureUserRoot(owner.id);
    const parent = await folder(root.id, "the folder");
    const earlier = await folder(parent.id, "trashed on its own first");
    const together = await folder(parent.id, "trashed with the folder");
    await service.remove(owner.id, earlier.id);
    await db.execute(sql`update container set deleted_at = now() - interval '1 day' where id = ${earlier.id}`);
    await service.remove(owner.id, parent.id);

    // The first step of `restore`, then the settle it schedules, landing before the second step.
    await tree.setDeleted(parent.id, null);
    await tree.reconcile(root.id);

    expect(await deletedAt(parent.id)).toBeNull();
    expect(await deletedAt(together.id)).toBeNull();
    expect(await deletedAt(earlier.id)).not.toBeNull();
});

/**
 * And a settle in between leaves the container to the write altogether (`TreeService.hold`): it used
 * to write and announce what the server was about to, so a restore fired its workflow trigger twice.
 */
it("leaves a container a server write holds to that write", async () => {
    const root = await service.ensureUserRoot(owner.id);
    const held = await folder(root.id, "held by a restore");
    await service.remove(owner.id, held.id);

    const events = await tree.hold(held.id, async () => {
        await tree.setDeleted(held.id, null);
        return tree.reconcile(root.id);
    });

    expect(events.filter((event) => event.containerId === held.id)).toEqual([]);
    expect(await deletedAt(held.id)).not.toBeNull();
});

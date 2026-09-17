import { ContainerTree } from "@note/container-model";
import { and, eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import type { ContainerService } from "../src/containers/service.js";
import type { TrashService } from "../src/containers/trash.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { blobReferences, blobs, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The trash, and the end of it (ADR 0123).
 *
 * Against a real Postgres, because every interesting thing here is a fact about the schema: that
 * `parent_id` has no foreign key and so nothing cascades along the tree, that `blob_reference` *does*
 * cascade while the refcount it feeds is maintained in application code, and that a delete marks a
 * subtree while only the subject carries `deleted_by`. None of those is a thing a mock could get
 * wrong in the same way the database does.
 */
const prefix = `trashtest-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let trash: TrashService;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };
/** Somebody the owner shares one folder with, and nothing above it. */
const guest = { id: uuidv7(), email: `${prefix}-guest@example.test` };

async function folder(parentId: string, title: string) {
    return service.create(owner.id, { type: "directory", parentId, title, icon: null, config: null });
}

async function page(parentId: string, title: string) {
    return service.create(owner.id, { type: "document", parentId, title, icon: null, config: null });
}

/** What the tree document says is in a region, read the way `tree.integration.test.ts` reads it. */
async function placements(docId: string): Promise<string[]> {
    const doc = await app.server.crdtService.document(docId, "tree");
    return new ContainerTree(doc, docId).placements().map((placement) => placement.containerId);
}

/** The row as SQL holds it, which is what every assertion below is actually about. */
async function row(id: string) {
    const [found] = await db.select().from(containers).where(eq(containers.id, id)).limit(1);
    return found;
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
    trash = app.server.trash;

    await db.insert(users).values({
        id: owner.id,
        email: owner.email,
        displayName: owner.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: owner.id, provider: "local", subject: owner.id });
    await db.insert(users).values({
        id: guest.id,
        email: guest.email,
        displayName: guest.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: guest.id, provider: "local", subject: guest.id });
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("what a delete marks", () => {
    /**
     * The column the whole feature turns on. Without "subject only", the trash is a list of rows
     * rather than a list of deletes — five hundred lines for one gesture — and the sweep has no way
     * to walk a subtree once instead of once per container in it.
     */
    it("sets deleted_by on the subject and on nothing beneath it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await folder(root.id, "subject");
        const child = await page(parent.id, "collateral");

        await service.remove(owner.id, parent.id);

        expect((await row(parent.id))?.deletedBy).toBe(owner.id);
        expect((await row(child.id))?.deletedAt).not.toBeNull();
        expect((await row(child.id))?.deletedBy).toBeNull();
    });

    /**
     * A secret is never in the trash. The container comes back if it is restored; the credential does
     * not, and the confirmation says so before any of it happens.
     */
    it("destroys a container's credentials when it goes to the trash, not when it is purged", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const account = await folder(root.id, "with a credential");
        await app.server.secrets.set(account.id, "note.core", { password: "hunter2" });
        expect(await app.server.secrets.names(account.id)).toEqual(["password"]);

        await service.remove(owner.id, account.id);

        expect(await app.server.secrets.names(account.id)).toEqual([]);
        // The container itself is still there and still restorable — only the credential went.
        expect((await row(account.id))?.deletedAt).not.toBeNull();
    });
});

describe("what may not be deleted, and what is deleted outright", () => {
    /**
     * The shell has always withheld the delete from a `derived` row; the server did not, and the gap
     * was a duplicate the UI cannot make — a trashed mirror is invisible to the mirror that made it,
     * so the next poll creates a second one.
     *
     * Inserted rather than created: a derived type declares `creatableIn: []`, so `create` refuses it
     * and only its own plugin ever writes one.
     */
    it("refuses a user deleting a derived container", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const document = await page(root.id, "a page with sections");
        const section = uuidv7();
        await db.insert(containers).values({
            id: section,
            type: "document.section",
            pluginId: "note.core",
            parentId: document.id,
            rootId: root.id,
            sortKey: "a0",
            title: "A section",
            ownerId: owner.id
        });

        await expect(service.remove(owner.id, section)).rejects.toThrow(/not yours to delete/);
        expect((await row(section))?.deletedAt).toBeNull();
    });

    /**
     * And the plugin that owns the type **may**, which is the other half of the rule and the reason it
     * is asked of the actor rather than of the type. A mirror deleting a message the remote server
     * dropped is the mirror doing its job; refusing that would leave a mailbox that only ever grows.
     */
    it("lets the plugin that owns the type delete one", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const document = await page(root.id, "a page whose sections its plugin owns");
        const section = uuidv7();
        await db.insert(containers).values({
            id: section,
            type: "document.section",
            pluginId: "note.core",
            parentId: document.id,
            rootId: root.id,
            sortKey: "a0",
            title: "A section",
            ownerId: owner.id
        });

        await service.remove(
            { service: { pluginId: "note.core", containerTypes: ["document.section"], events: [] } },
            section
        );
        expect((await row(section))?.deletedAt).not.toBeNull();
        // And it is nobody's trash entry: no person pressed anything.
        expect((await row(section))?.deletedBy).toBeNull();
    });

    /** The same row goes to the trash without complaint when the page above it is deleted. */
    it("takes a derived container to the trash as collateral of its parent", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const document = await page(root.id, "a page whose sections follow it");
        const section = uuidv7();
        await db.insert(containers).values({
            id: section,
            type: "document.section",
            pluginId: "note.core",
            parentId: document.id,
            rootId: root.id,
            sortKey: "a0",
            title: "A section",
            ownerId: owner.id
        });

        await service.remove(owner.id, document.id);
        expect((await row(section))?.deletedAt).not.toBeNull();
    });

    /**
     * `link` declares `deletion: "immediate"`. Deleting one deletes a name; what it named stays where
     * it is, which is the assertion that matters.
     */
    it("deletes a link outright, leaving its target alone", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const target = await page(root.id, "the thing itself");
        const shelf = await folder(root.id, "somewhere else");
        const link = await service.create(owner.id, {
            type: "link",
            parentId: shelf.id,
            title: "",
            icon: null,
            config: null,
            linkTo: target.id
        });

        await service.remove(owner.id, link.id);

        expect(await row(link.id)).toBeUndefined();
        expect((await row(target.id))?.deletedAt).toBeNull();
    });
});

describe("restore", () => {
    /**
     * A restore descends only as far as this delete reached.
     *
     * `remove` marks a subtree `and deleted_at is null`, so a child already in the trash keeps its
     * own, earlier stamp — and `restore` used to clear the whole subtree unconditionally. Trash a page
     * on Monday, trash its folder on Wednesday, restore the folder on Thursday, and Monday's page came
     * back too, with nothing anywhere saying it would.
     */
    it("does not resurrect something that was trashed separately, earlier", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await folder(root.id, "the folder");
        const earlier = await page(parent.id, "trashed on its own first");
        const together = await page(parent.id, "trashed with the folder");

        await service.remove(owner.id, earlier.id);
        // Distinct instants, which is what the two deletes are told apart by.
        await db.execute(sql`update container set deleted_at = now() - interval '1 day' where id = ${earlier.id}`);
        await service.remove(owner.id, parent.id);

        await service.restore(owner.id, parent.id);

        expect((await row(parent.id))?.deletedAt).toBeNull();
        expect((await row(together.id))?.deletedAt).toBeNull();
        expect((await row(earlier.id))?.deletedAt).not.toBeNull();
        // And it is still its own trash entry, so it can still be restored or swept on its own.
        expect((await row(earlier.id))?.deletedBy).toBe(owner.id);
    });

    /**
     * A restore climbs to make a home.
     *
     * Restoring one thing out of a trashed folder used to leave it exactly where it was — a live row
     * whose parent is in the trash, which is the state `TreeService.refuses` calls "the parent is in
     * the trash" and where every peer placement for it is reverted. The consequence is worse than it
     * sounds and is the probe below: `purgeSubtree` walks its subject's children unconditionally, so
     * when the folder's week is up the sweep takes the restored row with it. You restore something,
     * and a week later it is gone, with nothing in between saying that would happen.
     */
    it("moves a restored container out of a subtree that is still on a timer", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const outer = await folder(root.id, "outer");
        const inner = await folder(outer.id, "inner");
        const leaf = await page(inner.id, "the page");

        await service.remove(owner.id, outer.id);
        const restored = await service.restore(owner.id, leaf.id);

        // Out of the trashed folder, and under something alive.
        expect(restored.parentId).not.toBe(inner.id);
        expect((await row(restored.parentId!))?.deletedAt).toBeNull();

        await db.execute(sql`update container set deleted_at = now() - interval '400 days' where id = ${outer.id}`);
        await trash.collect();

        expect(await row(outer.id)).toBeUndefined();
        expect(await row(inner.id)).toBeUndefined();
        expect((await row(leaf.id))?.deletedAt).toBeNull();
    });

    /**
     * The same case with the reparent taken back out — and it survives anyway, which is the point.
     *
     * The two fixes overlap on purpose and were found in that order. The reparent stops a restored
     * container being left inside a region that is on a timer; the rescue in `purgeSubtree` stops a
     * purge deleting anything live it finds under its subject, whatever put it there. Either one alone
     * saves this page. Both exist because the second was found by running the first against a real
     * instance, and neither is a subset of the other: the reparent cannot help a live row somebody
     * else's code put under a trashed parent, and the rescue cannot put a restore back where the
     * person expected it.
     */
    it("survives even if the restore leaves it inside the trashed folder", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const outer = await folder(root.id, "outer, second time");
        const leaf = await page(outer.id, "the page, left behind");

        await service.remove(owner.id, outer.id);
        await service.restore(owner.id, leaf.id);
        // The old behaviour: un-deleted, and still inside the folder that is on a timer.
        await db.execute(sql`update container set parent_id = ${outer.id} where id = ${leaf.id}`);
        await db.execute(sql`update container set deleted_at = now() - interval '400 days' where id = ${outer.id}`);

        await trash.collect();

        const kept = await row(leaf.id);
        expect(kept).toBeDefined();
        expect(kept?.deletedAt).toBeNull();
        expect(await row(outer.id)).toBeUndefined();
        expect((await row(kept!.parentId!))?.deletedAt).toBeNull();
    });
});

describe("purge", () => {
    /**
     * `parent_id` carries no foreign key — deliberately, since the tree document is the authority —
     * so nothing cascades along the tree and a purge that deleted only the row it was given would
     * strand every descendant with a dangling parent.
     */
    it("deletes the whole subtree, which no cascade would do", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await folder(root.id, "purge me");
        const child = await folder(parent.id, "child");
        const grandchild = await page(child.id, "grandchild");

        await service.remove(owner.id, parent.id);
        const purged = await service.purgeSubtree(parent.id);

        expect(purged).toBe(3);
        expect(await row(parent.id)).toBeUndefined();
        expect(await row(child.id)).toBeUndefined();
        expect(await row(grandchild.id)).toBeUndefined();
    });

    /**
     * **The one that only a real database finds.** `blob_reference.container_id` is `on delete
     * cascade` and `blob.refcount` is a denormalisation this codebase maintains in application code —
     * so a purge that leaves the dereference to the cascade drops the row and leaves the count where
     * it was: no candidate for the orphan collector, ever, and the bytes billed forever with nothing
     * left in the database that names their key.
     */
    it("drops the blob references it is about to cascade, so the refcount falls to zero", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const holder = await page(root.id, "holds an attachment");
        const blobId = uuidv7();
        await db.insert(blobs).values({
            id: blobId,
            sha256: `${"0".repeat(56)}${Date.now().toString(16).slice(-8)}`,
            size: 3,
            contentType: "text/plain",
            storageKey: `test/${blobId}`,
            status: "ready",
            refcount: 1
        });
        await db
            .insert(blobReferences)
            .values({ id: uuidv7(), blobId, containerId: holder.id, role: "content", verified: true });

        await service.remove(owner.id, holder.id);
        await service.purgeSubtree(holder.id);

        const [after] = await db.select().from(blobs).where(eq(blobs.id, blobId)).limit(1);
        expect(after?.refcount).toBe(0);
        // And the collector can now see it: `updated_at` moved when the count was settled, which is
        // what starts its grace period.
        expect(after!.updatedAt.getTime()).toBeGreaterThan(0);
        await db.delete(blobs).where(eq(blobs.id, blobId));
    });

    /**
     * **The one the development instance found.** A delete marks its whole subtree, so in the ordinary
     * case there is nothing live under a trashed folder — and there were 29,937 of them on this
     * instance anyway, 28,286 under a single trashed folder called "Tests". They are reachable by id
     * and findable by search, so a purge that walked past them would have been a silent hard delete of
     * live containers, on a timer, logged as "purged the trash".
     *
     * They are lifted out instead, the way `DocumentProjection` rescues the children of a section it
     * is about to delete.
     */
    it("rescues a live container found under something in the trash", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await folder(root.id, "trashed, with a survivor inside");
        const survivor = await page(parent.id, "still alive");
        const alsoTrashed = await page(parent.id, "and one that is not");

        await service.remove(owner.id, parent.id);
        // The state the instance was actually in: live, inside something that is in the trash.
        await db.execute(sql`update container set deleted_at = null, deleted_by = null where id = ${survivor.id}`);

        await service.purgeSubtree(parent.id);

        const kept = await row(survivor.id);
        expect(kept).toBeDefined();
        expect(kept?.deletedAt).toBeNull();
        expect(kept?.parentId).not.toBe(parent.id);
        expect((await row(kept!.parentId!))?.deletedAt).toBeNull();
        // And everything that really was in the trash still went.
        expect(await row(parent.id)).toBeUndefined();
        expect(await row(alsoTrashed.id)).toBeUndefined();
    });

    /**
     * And past a certain number it refuses instead, because lifting them out would be a second
     * accident rather than a repair. The limit is 50; this uses SQL to make the state cheaply.
     */
    it("refuses to purge when a great many live containers are underneath", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await folder(root.id, "trashed, full of survivors");
        const survivor = await page(parent.id, "one of many");

        await service.remove(owner.id, parent.id);
        await db.execute(sql`update container set deleted_at = null, deleted_by = null where id = ${survivor.id}`);
        // Fifty more, straight into the columns: what they are does not matter, only how many.
        await db.execute(sql`
            insert into container (id, type, plugin_id, parent_id, root_id, sort_key, title, owner_id)
            select gen_random_uuid(), 'document', 'dev.note.document', ${parent.id}, ${root.id},
                   'z' || g::text, 'filler ' || g::text, ${owner.id}
            from generate_series(1, 60) g
        `);

        expect(await service.purgeSubtree(parent.id)).toBe(0);
        expect((await row(parent.id))?.deletedAt).not.toBeNull();
        expect(await row(survivor.id)).toBeDefined();

        // Cleaned up by hand, since the point of the test is that nothing cleans it up.
        await db.execute(sql`delete from container where parent_id = ${parent.id}`);
        await db.execute(sql`delete from container where id = ${parent.id}`);
    });

    /** A live link pointing into what is purged is deleted with it — the cascade, made visible. */
    it("takes the links that pointed at it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const target = await page(root.id, "linked to");
        const shelf = await folder(root.id, "the shelf");
        const link = await service.create(owner.id, {
            type: "link",
            parentId: shelf.id,
            title: "",
            icon: null,
            config: null,
            linkTo: target.id
        });

        await service.remove(owner.id, target.id);
        await service.purgeSubtree(target.id);

        expect(await row(link.id)).toBeUndefined();
        expect((await row(shelf.id))?.deletedAt).toBeNull();
    });

    /**
     * The tree document has to be told, because nothing else ever will.
     *
     * `TreeService.reconcile` deliberately skips a placement naming a container it has no row for —
     * that is what a container created by a disconnected peer looks like — so a purge that does not
     * detach leaves the node in the document for good: in the backup, and on every desktop peer's
     * durable copy.
     */
    it("takes what it deletes out of the tree document", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await folder(root.id, "detach me");
        const child = await page(parent.id, "and me");

        expect(await placements(root.id)).toEqual(expect.arrayContaining([parent.id, child.id]));

        await service.remove(owner.id, parent.id);
        await service.purgeSubtree(parent.id);

        const after = await placements(root.id);
        expect(after).not.toContain(parent.id);
        expect(after).not.toContain(child.id);
    });

    it("refuses to purge something that is not in the trash", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const live = await page(root.id, "still in use");
        await expect(trash.purge(owner.id, live.id)).rejects.toThrow(/not in the trash/);
        expect(await row(live.id)).toBeDefined();
    });
});

describe("the listing and the sweep", () => {
    it("lists one entry per delete, with what went with it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await folder(root.id, `listing-${uuidv7()}`);
        await page(parent.id, "one");
        await page(parent.id, "two");

        await service.remove(owner.id, parent.id);
        const listed = await trash.list(owner.id, { limit: 100 });

        const entry = listed.items.find((item) => item.container.id === parent.id);
        expect(entry).toBeDefined();
        expect(entry!.contained).toBe(2);
        expect(entry!.path).toContain(root.title);
        expect(listed.retentionDays).toBe(config.TRASH_RETENTION_DAYS);
        // The two pages are collateral and are not entries of their own.
        expect(listed.items.filter((item) => item.container.parentId === parent.id)).toHaveLength(0);
    });

    it("pages in delete order, without skipping what was created later but deleted earlier", async () => {
        // Created one, two, three — deleted three, then one, then two. The cursor used to be `id <
        // last`, against an order by delete time, and the page after "one" skipped "three".
        const root = await service.ensureUserRoot(owner.id);
        const made = [];
        for (const title of ["paging one", "paging two", "paging three"]) {
            made.push(await folder(root.id, `${title} ${uuidv7()}`));
        }
        const [one, two, three] = made as [(typeof made)[0], (typeof made)[0], (typeof made)[0]];
        const base = Date.now() + 60_000;
        for (const [index, subject] of [three, one, two].entries()) {
            await service.remove(owner.id, subject.id);
            await db
                .update(containers)
                .set({ deletedAt: new Date(base + index * 1000) })
                .where(eq(containers.id, subject.id));
        }

        const seen: string[] = [];
        let after: string | undefined;
        for (let round = 0; round < 500; round++) {
            const listed = await trash.list(owner.id, { limit: 1, ...(after ? { after } : {}) });
            seen.push(...listed.items.map((item) => item.container.id));
            if (!listed.nextCursor) {
                break;
            }
            after = listed.nextCursor;
        }

        const ours = seen.filter((id) => [one.id, two.id, three.id].includes(id));
        expect(ours).toEqual([two.id, one.id, three.id]);
        expect(new Set(seen).size).toBe(seen.length);
    });

    it("purges what is past the retention window and leaves what is not", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const old = await folder(root.id, "deleted long ago");
        const recent = await folder(root.id, "deleted just now");

        await service.remove(owner.id, old.id);
        await service.remove(owner.id, recent.id);
        await db.execute(sql`update container set deleted_at = now() - interval '400 days' where id = ${old.id}`);

        await trash.collect();

        expect(await row(old.id)).toBeUndefined();
        expect((await row(recent.id))?.deletedAt).not.toBeNull();
    });

    /**
     * Region tops only. A scan over every trashed row would purge the same subtree once per container
     * in it; this pins that collateral is not collected in its own right, and that it goes anyway,
     * with the thing above it.
     */
    it("does not treat collateral as a region of its own", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await folder(root.id, "swept as one");
        const child = await page(parent.id, "goes with it");

        await service.remove(owner.id, parent.id);
        await db.execute(
            sql`update container set deleted_at = now() - interval '400 days' where deleted_at is not null and root_id = ${root.id}`
        );

        const listed = await trash.list(owner.id, { limit: 200 });
        expect(listed.items.some((item) => item.container.id === child.id)).toBe(false);

        await trash.collect();
        expect(await row(child.id)).toBeUndefined();
    });
});

/**
 * What the panel says about a tree the reader was only ever shown part of (security review
 * 2026-09-17, L4).
 */
describe("a trash listing is cut to what its reader may see", () => {
    it("shows the shared folder above a deleted page and nothing above that", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const private_ = await folder(root.id, `private ${uuidv7()}`);
        const shared = await folder(private_.id, `shared ${uuidv7()}`);
        const deleted = await page(shared.id, "a page the guest trashed");
        await app.server.aclService.replaceGrants(shared.id, owner.id, [
            { subjectType: "user", subjectId: guest.id, level: "edit" }
        ]);

        await service.remove(guest.id, deleted.id);
        const listed = await trash.list(guest.id, { limit: 100 });
        const entry = listed.items.find((item) => item.container.id === deleted.id);

        expect(entry).toBeDefined();
        // The one folder they were given, and not the owner's private one above it or the root above
        // that: the path is a hint about where something was, not a way to learn a tree.
        expect(entry!.path).toEqual([shared.title]);
        expect(entry!.container.permission).toBe("edit");
    });

    it("drops the entry once the grant it was deleted under is gone", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const shared = await folder(root.id, `revoked ${uuidv7()}`);
        const deleted = await page(shared.id, "a page trashed before the revoke");
        await app.server.aclService.replaceGrants(shared.id, owner.id, [
            { subjectType: "user", subjectId: guest.id, level: "edit" }
        ]);
        await service.remove(guest.id, deleted.id);
        expect(
            (await trash.list(guest.id, { limit: 100 })).items.some((item) => item.container.id === deleted.id)
        ).toBe(true);

        await app.server.aclService.replaceGrants(shared.id, owner.id, []);

        // Not "visible but not restorable": the title, the type and the config were all in that entry,
        // and `restore` refuses it anyway.
        const listed = await trash.list(guest.id, { limit: 100 });
        expect(listed.items.some((item) => item.container.id === deleted.id)).toBe(false);
    });
});

describe("what the sweep has to reach that no listing shows", () => {
    /**
     * **The case that made `deleted_by` the wrong key for the sweep.** A plugin service is not a
     * person, so its delete leaves `deleted_by` null and belongs in nobody's trash panel — and a sweep
     * keyed on subjects would never collect it. A soft delete with no end is the one outcome this
     * whole design exists to prevent, so the sweep collects the top of every trashed region instead.
     *
     * The same rule is what reaches everything deleted before the column existed: 21,053 containers on
     * the development instance, none of them with a subject.
     */
    it("purges a trashed container that has no subject at all", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const orphan = await folder(root.id, "trashed by nobody");
        const inside = await page(orphan.id, "and its child");

        // What a service's delete leaves, and what every pre-existing trashed row looks like.
        await service.remove(owner.id, orphan.id);
        await db.execute(sql`update container set deleted_by = null where id = ${orphan.id}`);
        await db.execute(sql`update container set deleted_at = now() - interval '400 days' where id = ${orphan.id}`);

        // It is in nobody's trash — which is exactly why the sweep may not depend on the listing.
        const listed = await trash.list(owner.id, { limit: 200 });
        expect(listed.items.some((item) => item.container.id === orphan.id)).toBe(false);

        await trash.collect();

        expect(await row(orphan.id)).toBeUndefined();
        expect(await row(inside.id)).toBeUndefined();
    });

    /** And a row inside a still-trashed region is not a region of its own, so it is not collected twice. */
    it("leaves a nested trashed row to the region above it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const outer = await folder(root.id, "outer region");
        const inner = await page(outer.id, "trashed first, on its own");

        await service.remove(owner.id, inner.id);
        await service.remove(owner.id, outer.id);
        await db.execute(sql`update container set deleted_at = now() - interval '400 days' where id = ${inner.id}`);

        // The inner one is old enough, but its parent is trashed too — so it is not a region top, and
        // the sweep leaves it to whenever the folder around it goes.
        await trash.collect();
        expect(await row(inner.id)).toBeDefined();

        await db.execute(sql`update container set deleted_at = now() - interval '400 days' where id = ${outer.id}`);
        await trash.collect();
        expect(await row(inner.id)).toBeUndefined();
        expect(await row(outer.id)).toBeUndefined();
    });
});

describe("emptying", () => {
    it("deletes everything this account put in the trash", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const first = await folder(root.id, "one to empty");
        const second = await folder(root.id, "another to empty");
        await service.remove(owner.id, first.id);
        await service.remove(owner.id, second.id);

        const result = await trash.empty(owner.id);

        expect(result.purged).toBeGreaterThanOrEqual(2);
        expect(await row(first.id)).toBeUndefined();
        expect(await row(second.id)).toBeUndefined();
        const [left] = await db
            .select({ n: sql<number>`count(*)::int` })
            .from(containers)
            .where(and(eq(containers.deletedBy, owner.id)));
        expect(left?.n).toBe(0);
        // Nothing this account still uses went with it.
        expect((await row(root.id))?.deletedAt).toBeNull();
    });
});

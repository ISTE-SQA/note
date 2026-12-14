import { ContainerTree } from "@note/container-model";
import { eq, inArray, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import type { SecretStore } from "../src/containers/secrets.js";
import type { ContainerService } from "../src/containers/service.js";
import { forgetSecrets } from "../src/containers/service/credentials.js";
import { purgeRegion } from "../src/containers/service/demolition.js";
import { assertNotInOwnSubtree, rerootSubtree } from "../src/containers/service/placement.js";
import { restoreSubtree, trashSubtree } from "../src/containers/service/trashing.js";
import type { TreeService } from "../src/containers/tree.js";
import type { CrdtService } from "../src/crdt/service.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import { LoroDoc, type TreeID } from "loro-crdt";

/**
 * The containment tree as a CRDT (ADR 0003), against a real Postgres.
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

/**
 * Every structural write here — a create, a move, a delete — schedules a settle of the tree document
 * whose reconcile writes the columns from it. On its timer it fires in the *next* test, and on a loaded
 * machine its region query and its writes take seconds, so it ran alongside that test's own creates.
 * This lets it finish where it started instead: `settleNow` runs the pending settle and waits behind
 * one already running.
 */
afterEach(async () => {
    if (rootId) {
        await crdt.settleNow(rootId, "tree");
    }
});

describe("the document decides", () => {
    it("puts a new container in the tree document and takes its sort key from there", async () => {
        const id = await makeDirectory(rootId, "First");

        const inDocument = (await placements(rootId)).get(id);
        expect(inDocument?.parentId).toBe(rootId);
        expect((await columns(id)).sortKey).toBe(inDocument?.sortKey);
    });

    /**
     * A paste of a dozen tables is a dozen creates under one root at once (ADR 0223). They are
     * written together rather than queued behind each other, and each still ends up exactly where
     * the document says it is.
     */
    it("places a burst of creates together, each with the key the document gave it", async () => {
        const parent = await makeDirectory(rootId, "Burst");
        const logged = async (): Promise<number> => {
            const [row] = await db.execute<{ count: string }>(
                sql`select count(*) as count from crdt_update where container_id = ${rootId} and doc_kind = 'tree'`
            );
            return Number(row!.count);
        };
        const before = await logged();

        const made = await Promise.all(Array.from({ length: 12 }, (_, index) => makeDirectory(parent, `b${index}`)));

        const inDocument = await placements(rootId);
        for (const id of made) {
            expect(inDocument.get(id)?.parentId).toBe(parent);
            expect((await columns(id)).sortKey).toBe(inDocument.get(id)?.sortKey);
        }
        expect(new Set(made.map((id) => inDocument.get(id)?.sortKey)).size).toBe(12);
        expect((await order(parent)).sort()).toEqual([...made].sort());
        // The first goes alone and the rest wait for it, so twelve creates are far fewer writes.
        expect((await logged()) - before).toBeLessThan(12);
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
        // A string, not merely "not null": a node that is missing altogether answers `undefined`,
        // which `not.toBeNull()` passed, and the failure then surfaced one assertion later.
        expect(new ContainerTree(doc, rootId).placementOf(id)?.deletedAt).toEqual(expect.any(String));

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

/**
 * **The document names the subject of a delete; the columns hold its collateral.**
 *
 * `TreeDocument.setDeleted` flags one node and says why: writing the flag onto every descendant would
 * make a restore depend on nobody having touched one of them in between. `ContainerService.remove`
 * therefore marks one node in the document and a whole subtree in the columns — and the mirror used
 * to read that difference as a disagreement about every descendant.
 */
describe("what a delete swept up is not a disagreement", () => {
    it("leaves collateral in the trash when the document is mirrored back", async () => {
        /*
         * The bug this pins, end to end. The child has no flag of its own, its row is in the trash,
         * and the mirror "restored" it. `purgeSubtree` then found a live row under a trashed parent
         * and rescued it into the account root — which is what that code is for — so trashing a
         * folder put its contents back at the top level a moment later, and the sweep left them
         * there with the folder gone.
         *
         * It surfaced as `trash.integration`'s "does not treat collateral as a region of its own"
         * failing only when another suite ran first, because whether a settle lands inside the test
         * depends on how busy the machine is. This asks the question directly instead.
         */
        const folder = await makeDirectory(rootId, "SweptFolder");
        const inside = await makeDirectory(folder, "SweptPage");

        await service.remove(owner.id, folder);
        expect((await columns(inside)).deletedAt).not.toBeNull();

        // The settle the delete caused, run rather than waited for.
        await crdt.settleNow(rootId, "tree");

        expect((await columns(inside)).deletedAt).not.toBeNull();
        expect((await columns(inside)).parentId).toBe(folder);
    });

    it("leaves a link to what was deleted in the trash", async () => {
        /*
         * The other kind of collateral. `remove` trashes the links pointing into what it deletes, and
         * a link usually lives somewhere else entirely — under a parent that is not in the trash, so
         * the guard above did not cover it. The settle "restored" every one of them about a second
         * later: a mail draft thrown away left its row in the account's Drafts folder for good, a
         * link to nothing.
         */
        const drafts = await makeDirectory(rootId, "LinkHolder");
        const target = await makeDirectory(rootId, "LinkTarget");
        const link = await service.create(owner.id, {
            type: "link",
            parentId: drafts,
            title: "",
            icon: null,
            config: null,
            linkTo: target
        });

        await service.remove(owner.id, target);
        expect((await columns(link.id)).deletedAt).not.toBeNull();

        await crdt.settleNow(rootId, "tree");

        expect((await columns(link.id)).deletedAt).not.toBeNull();
    });

    it("still believes a peer that takes something out of the trash", async () => {
        // The other half, so the guard above is not simply "never restore anything". A restore's
        // subject has a live parent — `ContainerService.restore` re-homes to the root rather than
        // putting anything back inside the trash — so this is what a genuine one looks like.
        const id = await makeDirectory(rootId, "PeerRestored");
        await service.remove(owner.id, id);
        expect((await columns(id)).deletedAt).not.toBeNull();

        const snapshot = await crdt.exportFrom(rootId, "tree", undefined);
        const peer = new LoroDoc();
        peer.import(snapshot);
        const before = peer.oplogVersion();
        new ContainerTree(peer, rootId).setDeleted(id, null);
        peer.commit();
        await crdt.applyUpdate(rootId, "tree", peer.export({ mode: "update", from: before }), "a-peer");
        await crdt.settleNow(rootId, "tree");

        expect((await columns(id)).deletedAt).toBeNull();
    });
});

describe("a peer's placement is checked before it is believed (ADR 0112)", () => {
    const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test` };
    let strangerRootId: string;

    async function asPeer(mutation: (tree: ContainerTree) => void): Promise<void> {
        const snapshot = await crdt.exportFrom(rootId, "tree", undefined);
        const peer = new LoroDoc();
        peer.import(snapshot);
        const before = peer.oplogVersion();
        mutation(new ContainerTree(peer, rootId));
        peer.commit();
        await crdt.applyUpdate(rootId, "tree", peer.export({ mode: "update", from: before }), "a-peer");
        await crdt.settleNow(rootId, "tree");
        // The revert is a write of its own and publishes an update; let that settle too, so the
        // document read back below is the one after the server has had its say.
        await crdt.settleNow(rootId, "tree");
    }

    beforeAll(async () => {
        await db.insert(users).values({
            id: stranger.id,
            email: stranger.email,
            displayName: stranger.email,
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db
            .insert(identities)
            .values({ id: uuidv7(), userId: stranger.id, provider: "local", subject: stranger.id });
        strangerRootId = (await service.ensureUserRoot(stranger.id)).id;
    });

    /**
     * The attack this exists for. A collaborator with `edit` on the owner's folder may reorder and
     * re-file things *inside* it; they may not carry the owner's document into a folder of their own,
     * because they own that chain and the ACL walk would then make them `admin` on it. The REST move
     * refuses this without `admin`; the document path must refuse it too.
     */
    it("refuses to move a container under a parent outside the document's region", async () => {
        const shared = await makeDirectory(rootId, "Shared");
        const page = await makeDirectory(shared, "OwnersPage");
        const mine = (
            await service.create(stranger.id, {
                type: "directory",
                parentId: strangerRootId,
                title: "Mine",
                icon: null,
                config: null,
                linkTo: null
            })
        ).id;

        await asPeer((peerTree) => {
            // A node naming the stranger's own folder, hung under the root so the tree accepts it…
            peerTree.place(mine, rootId);
            // …and the owner's page moved beneath it.
            peerTree.place(page, mine);
        });

        // The columns never followed: the page is where it was, and the walk still says so.
        expect((await columns(page)).parentId).toBe(shared);
        expect(await app.server.aclService.resolve(stranger.id, page)).toBeUndefined();
        // And the document was talked out of it: the page is back under its folder, and the node
        // for a container that lives in another region is gone.
        const placed = await placements(rootId);
        expect(placed.get(page)?.parentId).toBe(shared);
        expect(placed.has(mine)).toBe(false);
        // The stranger's own folder is untouched by any of this.
        expect((await columns(mine)).parentId).toBe(strangerRootId);
    });

    it("refuses a parent that is in the trash", async () => {
        const bin = await makeDirectory(rootId, "Binned");
        const page = await makeDirectory(rootId, "StaysOut");
        await service.remove(owner.id, bin);

        await asPeer((peerTree) => peerTree.place(page, bin));

        expect((await columns(page)).parentId).toBe(rootId);
        expect((await placements(rootId)).get(page)?.parentId).toBe(rootId);
    });

    it("still takes a move within the region, which is what a peer is for", async () => {
        const from = await makeDirectory(rootId, "StillFrom");
        const to = await makeDirectory(rootId, "StillTo");
        const page = await makeDirectory(from, "StillPage");

        await asPeer((peerTree) => peerTree.place(page, to));

        expect((await columns(page)).parentId).toBe(to);
    });
});

/**
 * **A peer's update cannot put a cycle into `parent_id`** (14 December review, M3).
 *
 * The attack: a second, parentless node naming folder A, with a node naming folder B beneath it,
 * where the columns hold A under B. The document has no cycle, but its placements say "A is a root,
 * B is under A"; reconcile skipped the first and wrote the second, and every ACL walk on either
 * folder then never ended. The crafted ops come from two peers so that both nodes' ids sort before
 * the server's and answer for their containers (`ContainerTree.twins`).
 */
describe("a peer's placement cannot close a cycle (14 December review, M3)", () => {
    const cycler = { id: uuidv7(), email: `${prefix}-cycler@example.test` };
    let cyclerRootId: string;

    /** One peer's raw Loro edit against a root's tree document, applied as that peer's update. */
    async function fromPeer(docId: string, peerId: bigint, mutate: (doc: LoroDoc) => void): Promise<void> {
        const peer = new LoroDoc();
        peer.setPeerId(peerId);
        peer.import(await crdt.exportFrom(docId, "tree", undefined));
        peer.getTree("containers").enableFractionalIndex(2);
        const before = peer.oplogVersion();
        mutate(peer);
        peer.commit();
        await crdt.applyUpdate(docId, "tree", peer.export({ mode: "update", from: before }), "a-peer");
    }

    async function asPeer(mutation: (peerTree: ContainerTree) => void): Promise<void> {
        await fromPeer(rootId, 7n, (doc) => mutation(new ContainerTree(doc, rootId)));
        await crdt.settleNow(rootId, "tree");
        await crdt.settleNow(rootId, "tree");
    }

    beforeAll(async () => {
        await db.insert(users).values({
            id: cycler.id,
            email: cycler.email,
            displayName: cycler.email,
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({ id: uuidv7(), userId: cycler.id, provider: "local", subject: cycler.id });
        cyclerRootId = (await service.ensureUserRoot(cycler.id)).id;
    });

    it("ignores a parentless node and what hangs beneath it", async () => {
        const make = async (parentId: string, title: string): Promise<string> =>
            (
                await service.create(cycler.id, {
                    type: "directory",
                    parentId,
                    title,
                    icon: null,
                    config: null,
                    linkTo: null
                })
            ).id;
        const outer = await make(cyclerRootId, "CycleOuter");
        const inner = await make(outer, "CycleInner");
        await crdt.settleNow(cyclerRootId, "tree");

        let fakeInner: TreeID | undefined;
        await fromPeer(cyclerRootId, 1n, (doc) => {
            const node = doc.getTree("containers").createNode();
            node.data.set("containerId", inner);
            fakeInner = node.id;
        });
        await fromPeer(cyclerRootId, 2n, (doc) => {
            const node = doc.getTree("containers").getNodeByID(fakeInner!)!.createNode();
            node.data.set("containerId", outer);
        });
        await crdt.settleNow(cyclerRootId, "tree");
        await crdt.settleNow(cyclerRootId, "tree");

        // The shape the attack needs, or this test proves nothing.
        const placed = await placements(cyclerRootId);
        expect(placed.get(inner)?.parentId).toBeNull();
        expect(placed.get(outer)?.parentId).toBe(inner);
        // The columns did not follow, and the walk ends.
        expect((await columns(inner)).parentId).toBe(outer);
        expect((await columns(outer)).parentId).toBe(cyclerRootId);
        expect(await app.server.aclService.resolve(cycler.id, inner)).toBe("admin");
    });

    it("refuses a placement that only a refused one would have made safe, and reverts it", async () => {
        const upper = await makeDirectory(rootId, "SwapUpper");
        const lower = await makeDirectory(upper, "SwapLower");
        const bin = await makeDirectory(rootId, "SwapBin");
        await service.remove(owner.id, bin);

        // The lower folder into the trash (refused), and the upper one beneath it: alone, the second
        // would make each the other's parent.
        await asPeer((peerTree) => {
            peerTree.place(lower, bin);
            peerTree.place(upper, lower);
        });

        expect((await columns(upper)).parentId).toBe(rootId);
        expect((await columns(lower)).parentId).toBe(upper);
        const placed = await placements(rootId);
        expect(placed.get(upper)?.parentId).toBe(rootId);
        expect(placed.get(lower)?.parentId).toBe(upper);
    });

    it("still takes a swap of two folders' nesting, in whichever order it reaches them", async () => {
        const upper = await makeDirectory(rootId, "SwapA");
        const lower = await makeDirectory(upper, "SwapB");

        await asPeer((peerTree) => {
            peerTree.place(lower, rootId);
            peerTree.place(upper, lower);
        });

        expect((await columns(lower)).parentId).toBe(rootId);
        expect((await columns(upper)).parentId).toBe(lower);
    });

    it("stamps a peer's delete with the server's clock, and survives a stamp that is not a date", async () => {
        const backdated = await makeDirectory(rootId, "Backdated");
        const garbled = await makeDirectory(rootId, "Garbled");
        const before = Date.now();

        await asPeer((peerTree) => {
            peerTree.setDeleted(backdated, "2000-01-01T00:00:00.000Z");
            peerTree.setDeleted(garbled, "not a date");
        });

        for (const id of [backdated, garbled]) {
            const { deletedAt } = await columns(id);
            expect(deletedAt?.getTime()).toBeGreaterThanOrEqual(before - 1_000);
        }
    });

    it("ends every walk up a cycle that is already in the columns", async () => {
        const left = await makeDirectory(rootId, "LoopLeft");
        const right = await makeDirectory(rootId, "LoopRight");
        await crdt.settleNow(rootId, "tree");
        const acl = app.server.aclService;
        await db.insert(aclGrants).values({
            id: uuidv7(),
            containerId: left,
            subjectType: "user",
            subjectId: cycler.id,
            level: "view",
            createdBy: owner.id
        });
        try {
            await db.update(containers).set({ parentId: right }).where(eq(containers.id, left));
            await db.update(containers).set({ parentId: left }).where(eq(containers.id, right));

            expect(await acl.resolve(owner.id, left)).toBe("admin");
            expect(await acl.resolve(cycler.id, right)).toBe("view");
            expect((await acl.listInheritedGrants(right)).map((grant) => grant.container_id)).toEqual([left]);
            expect(await acl.subtreeMembers(left, [right])).toEqual(new Set([right]));
            expect((await acl.sharedWithUser(cycler.id)).map((shared) => shared.containerId)).toEqual([]);
        } finally {
            await db.update(containers).set({ parentId: rootId }).where(eq(containers.id, left));
            await db.update(containers).set({ parentId: rootId }).where(eq(containers.id, right));
            await db.delete(aclGrants).where(eq(aclGrants.containerId, left));
        }
    });

    /*
     * The walks in `containers/service/**` and the workflows' restore hook, which the timeout alone
     * used to end. Each would run for ever on this cycle; ten seconds is ample for all of them here.
     */
    it("ends every walk down a cycle that is already in the columns", { timeout: 10_000 }, async () => {
        const left = await makeDirectory(rootId, "DownLoopLeft");
        const right = await makeDirectory(rootId, "DownLoopRight");
        const outside = await makeDirectory(rootId, "DownLoopOutside");
        await crdt.settleNow(rootId, "tree");
        const forgotten: string[] = [];
        const store = {
            forget: async (ids: readonly string[]) => {
                forgotten.push(...ids);
                return 0;
            }
        } as unknown as SecretStore;
        const workflows = app.server.workflows as unknown as { resubscribeUnder(id: string): Promise<void> };
        try {
            await db.update(containers).set({ parentId: right }).where(eq(containers.id, left));
            await db.update(containers).set({ parentId: left }).where(eq(containers.id, right));

            await db.transaction(async (tx) => {
                await assertNotInOwnSubtree(tx, outside, left);
                await expect(assertNotInOwnSubtree(tx, right, left)).rejects.toThrow(/own subtree/);
            });
            await db.transaction((tx) => rerootSubtree(tx, left, rootId));
            await forgetSecrets(db, app.log, store, left);
            expect(new Set(forgotten)).toEqual(new Set([left, right]));
            await workflows.resubscribeUnder(left);

            await trashSubtree(db, app.log, left, new Date());
            expect((await columns(right)).deletedAt).not.toBeNull();
            const { doomed, rescued } = await purgeRegion(db, left);
            expect(new Set(doomed.map((row) => row.id))).toEqual(new Set([left, right]));
            expect(rescued).toEqual([]);
            await restoreSubtree(db, app.log, left, "own");
            expect((await columns(left)).deletedAt).toBeNull();
            expect((await columns(right)).deletedAt).toBeNull();
        } finally {
            await db
                .update(containers)
                .set({ parentId: rootId, deletedAt: null })
                .where(inArray(containers.id, [left, right]));
        }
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

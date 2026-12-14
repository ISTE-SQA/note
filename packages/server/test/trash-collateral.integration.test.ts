import { ContainerTree } from "@note/container-model";
import { eq, sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config.js";
import type { ContainerChangeEvent, ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * A trash or a restore announces its **collateral** (2026-12-14): the links elsewhere that point into
 * what was trashed, and the rows under it that carry a grant of their own. Before, only the subject
 * was announced, so a link in Favourites stayed live on every other screen, and a person shared only a
 * descendant was never told it had gone — or come back. Everything else under the subject is left to
 * the subject's own event, which is the bound: a folder of many rows is not many events.
 *
 * Against a real Postgres through the real app, because the collateral is chosen by one statement.
 */
const prefix = `collateral-${Date.now()}`;

// A dozen structural writes per case, each through the tree document: generous for a loaded machine.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let rootId = "";

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };
const guest = { id: uuidv7(), email: `${prefix}-guest@example.test` };

let events: ContainerChangeEvent[] = [];
let stopListening: (() => void) | undefined;

async function folder(parentId: string, title: string): Promise<string> {
    return (await service.create(owner.id, { type: "directory", parentId, title, icon: null, config: null })).id;
}

async function linkTo(parentId: string, target: string): Promise<string> {
    return (
        await service.create(owner.id, {
            type: "link",
            parentId,
            title: "",
            icon: null,
            config: null,
            linkTo: target
        })
    ).id;
}

/** Shares `containerId` with the guest directly, the way a share dialog's grant lands. */
async function grant(containerId: string): Promise<void> {
    await db
        .insert(aclGrants)
        .values({ id: uuidv7(), containerId, subjectType: "user", subjectId: guest.id, level: "view" });
}

/**
 * The distinct events heard for one container since the last reset, as `change@parent` strings, in
 * the order first heard. Distinct because a REST trash also flags the tree document, and on a slow
 * machine that settle can mark and announce the subject before the REST statement does — two
 * announcements of the subject, which is older than this suite and not what it is about.
 */
function heard(containerId: string): string[] {
    const said = events.filter((event) => event.containerId === containerId).map((e) => `${e.change}@${e.parentId}`);
    return [...new Set(said)];
}

async function deletedAt(id: string): Promise<Date | null> {
    const [row] = await db
        .select({ deletedAt: containers.deletedAt })
        .from(containers)
        .where(eq(containers.id, id))
        .limit(1);
    return row!.deletedAt;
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
    for (const user of [owner, guest]) {
        await db.insert(users).values({
            id: user.id,
            email: user.email,
            displayName: user.email,
            role: "member",
            passwordHash: await hashPassword("test-password-not-secret")
        });
        await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
    }
    rootId = (await service.ensureUserRoot(owner.id)).id;
});

beforeEach(() => {
    events = [];
    stopListening = service.onChange((event) => events.push(event));
});

afterEach(() => {
    stopListening?.();
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        const owned = sql`(select id from container where owner_id in ${ids})`;
        await db.execute(sql`delete from acl_grant where container_id in ${owned}`);
        await db.execute(sql`delete from crdt_update where container_id in ${owned}`);
        await db.execute(sql`delete from crdt_snapshot where container_id in ${owned}`);
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("a trash through the API", () => {
    it("announces a link elsewhere that points into the subtree, under the link's own parent", async () => {
        const doomed = await folder(rootId, "doomed");
        const target = await folder(doomed, "target");
        const shelf = await folder(rootId, "shelf");
        const link = await linkTo(shelf, target);
        events = [];

        await service.remove(owner.id, doomed);

        expect(await deletedAt(link)).not.toBeNull();
        expect(heard(doomed)).toEqual([`deleted@${rootId}`]);
        expect(heard(link)).toEqual([`deleted@${shelf}`]);
    });

    it("announces a descendant shared on its own, and nothing else under the subject", async () => {
        const doomed = await folder(rootId, "doomed with a share");
        const middle = await folder(doomed, "middle");
        const shared = await folder(middle, "shared");
        const quiet: string[] = [];
        for (let index = 0; index < 3; index += 1) {
            quiet.push(await folder(middle, `quiet ${index}`));
        }
        // A link *inside* the subtree is a descendant like any other: forgotten with the subject.
        const inner = await linkTo(middle, shared);
        await grant(shared);
        events = [];

        await service.remove(owner.id, doomed);

        expect(heard(shared)).toEqual([`deleted@${middle}`]);
        for (const id of [middle, inner, ...quiet]) {
            expect(heard(id)).toEqual([]);
        }
        expect(new Set(events.map((event) => event.containerId))).toEqual(new Set([doomed, shared]));
    });

    it("leaves alone, and does not announce, a child that was already in the trash", async () => {
        const doomed = await folder(rootId, "trashed twice");
        const earlier = await folder(doomed, "earlier");
        await grant(earlier);
        await service.remove(owner.id, earlier);
        const stamp = await deletedAt(earlier);
        events = [];

        await service.remove(owner.id, doomed);

        expect(await deletedAt(earlier)).toEqual(stamp);
        expect(heard(earlier)).toEqual([]);
    });
});

describe("a restore through the API", () => {
    it("announces the links and the shared descendants it brings back", async () => {
        const doomed = await folder(rootId, "comes back");
        const target = await folder(doomed, "target");
        const shared = await folder(doomed, "shared");
        await grant(shared);
        const shelf = await folder(rootId, "shelf for a restore");
        const link = await linkTo(shelf, target);
        await service.remove(owner.id, doomed);
        events = [];

        await service.restore(owner.id, doomed);

        expect(await deletedAt(link)).toBeNull();
        expect(heard(doomed)).toEqual([`restored@${rootId}`]);
        expect(heard(link)).toEqual([`restored@${shelf}`]);
        expect(heard(shared)).toEqual([`restored@${doomed}`]);
        expect(heard(target)).toEqual([]);
    });

    /**
     * A restore whose parent is still in the trash re-homes, through `move`. It used to say only
     * `moved`, so a listener keyed on `restored` — the workflows under it being subscribed again —
     * never heard that anything came back.
     */
    it("says `restored` as well as `moved` when it re-homes", async () => {
        const parent = await folder(rootId, "still in the trash");
        const child = await folder(parent, "restored alone");
        await service.remove(owner.id, child);
        await service.remove(owner.id, parent);
        events = [];

        await service.restore(owner.id, child);

        expect(heard(child)).toEqual([`moved@${rootId}`, `restored@${rootId}`]);
    });
});

describe("a trash and a restore by a peer, through the tree document", () => {
    async function asPeer(mutation: (tree: ContainerTree) => void): Promise<void> {
        const crdt = app.server.crdtService;
        const peer = new LoroDoc();
        peer.import(await crdt.exportFrom(rootId, "tree", undefined));
        const before = peer.oplogVersion();
        mutation(new ContainerTree(peer, rootId));
        peer.commit();
        await crdt.applyUpdate(rootId, "tree", peer.export({ mode: "update", from: before }), "a-peer");
        await crdt.settleNow(rootId, "tree");
    }

    it("announces the same collateral a REST call does", async () => {
        const doomed = await folder(rootId, "peer trash");
        const target = await folder(doomed, "target");
        const shared = await folder(doomed, "shared");
        await grant(shared);
        const shelf = await folder(rootId, "peer shelf");
        const link = await linkTo(shelf, target);
        events = [];

        await asPeer((tree) => tree.setDeleted(doomed, new Date().toISOString()));

        expect(await deletedAt(link)).not.toBeNull();
        expect(heard(doomed)).toEqual([`deleted@${rootId}`]);
        expect(heard(link)).toEqual([`deleted@${shelf}`]);
        expect(heard(shared)).toEqual([`deleted@${doomed}`]);
        events = [];

        await asPeer((tree) => tree.setDeleted(doomed, null));

        expect(await deletedAt(link)).toBeNull();
        expect(heard(doomed)).toEqual([`restored@${rootId}`]);
        expect(heard(link)).toEqual([`restored@${shelf}`]);
        expect(heard(shared)).toEqual([`restored@${doomed}`]);
    });
});

import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { AclService } from "../src/containers/acl.js";
import type { ContainerService } from "../src/containers/service.js";
import type { Container } from "@note/protocol";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * Containers, the tree, and access control against a real Postgres. The interesting behaviour here —
 * inheritance, cycle rejection, "invisible means 404 not 403" — is all database behaviour, so there
 * is nothing a mock could usefully stand in for.
 */
const prefix = `ctest-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let acl: AclService;
let service: ContainerService;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const friend = { id: uuidv7(), email: `${prefix}-friend@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };

async function createUser(user: { id: string; email: string }): Promise<void> {
    await db.insert(users).values({
        id: user.id,
        email: user.email,
        displayName: user.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
}

async function login(user: { email: string }): Promise<string> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: user.email, password }
    });
    expect(response.statusCode).toBe(200);
    return response.json().accessToken as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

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
    acl = new AclService(db);
    service = app.server.containerService;

    for (const user of [owner, friend, stranger]) {
        await createUser(user);
    }
    owner.token = await login(owner);
    friend.token = await login(friend);
    stranger.token = await login(stranger);
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db
            .delete(aclGrants)
            .where(sql`${aclGrants.containerId} in (select id from container where owner_id in ${ids})`);
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("roots", () => {
    it("creates a private root on first use and returns the same one afterwards", async () => {
        const first = await service.ensureUserRoot(owner.id);
        const second = await service.ensureUserRoot(owner.id);
        expect(second.id).toBe(first.id);
        expect(first.parentId).toBeNull();
        expect(first.permission).toBe("admin");
    });

    it("does not show one user's root to another", async () => {
        const ownerRoots = await service.roots(owner.id);
        const strangerRoots = await service.roots(stranger.id);
        expect(ownerRoots.map((root) => root.id)).not.toContain(strangerRoots[0]!.id);
    });

    /**
     * The listing's whole reason for looking past the caller's own root, and until now the one thing
     * about it with no test. `roots` was rewritten to ask the grants which roots are visible rather
     * than to resolve every root on the instance; these pin the behaviour that rewrite has to keep.
     */
    it("lists a root somebody shared, at the level they granted, after the caller's own", async () => {
        const friendRoot = await service.ensureUserRoot(friend.id);
        const ownRoot = await service.ensureUserRoot(stranger.id);
        await acl.replaceGrants(friendRoot.id, friend.id, [
            { subjectType: "user", subjectId: stranger.id, level: "view" }
        ]);

        const roots = await service.roots(stranger.id);
        expect(roots.map((root) => root.id)).toEqual([ownRoot.id, friendRoot.id]);
        expect(roots[0]!.permission).toBe("admin");
        expect(roots[1]!.permission).toBe("view");

        await acl.replaceGrants(friendRoot.id, friend.id, []);
        expect(await service.roots(stranger.id)).toHaveLength(1);
    });

    it("does not promote a shared container to a root when it is not at the top level", async () => {
        const friendRoot = await service.ensureUserRoot(friend.id);
        const nested = await service.create(friend.id, {
            type: "directory",
            parentId: friendRoot.id,
            title: "Shared but nested",
            icon: null,
            config: null
        });
        await acl.replaceGrants(nested.id, friend.id, [{ subjectType: "user", subjectId: stranger.id, level: "edit" }]);

        // Reachable directly — it is genuinely shared — but the sidebar's top level is roots only.
        expect(await acl.resolve(stranger.id, nested.id)).toBe("edit");
        expect((await service.roots(stranger.id)).map((root) => root.id)).not.toContain(nested.id);

        await acl.replaceGrants(nested.id, friend.id, []);
    });

    it("reports hasChildren for a shared root, not only for the caller's own", async () => {
        const friendRoot = await service.ensureUserRoot(friend.id);
        await service.create(friend.id, {
            type: "directory",
            parentId: friendRoot.id,
            title: "Something inside",
            icon: null,
            config: null
        });
        await acl.replaceGrants(friendRoot.id, friend.id, [
            { subjectType: "user", subjectId: stranger.id, level: "view" }
        ]);

        const shared = (await service.roots(stranger.id)).find((root) => root.id === friendRoot.id);
        expect(shared?.hasChildren).toBe(true);

        await acl.replaceGrants(friendRoot.id, friend.id, []);
    });
});

describe("the tree", () => {
    it("creates, orders, renames and pages children", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const first = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "First",
            icon: null,
            config: null
        });
        const second = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Second",
            icon: null,
            config: null
        });

        const page = await service.children(owner.id, root.id, { limit: 100, includeDeleted: false });
        const titles = page.items.map((item) => item.title);
        expect(titles).toContain("First");
        expect(titles.indexOf("First")).toBeLessThan(titles.indexOf("Second"));
        expect(first.sortKey < second.sortKey).toBe(true);

        const renamed = await service.update(owner.id, first.id, { title: "Renamed" });
        expect(renamed.title).toBe("Renamed");
    });

    it("narrows a listing by title, including links, which show a title they do not hold", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Filtered",
            icon: null,
            config: null
        });
        for (const title of ["Barometer", "Barnacle", "Kestrel", "100% cotton"]) {
            await service.create(owner.id, { type: "directory", parentId: folder.id, title, icon: null, config: null });
        }

        const bar = await service.children(owner.id, folder.id, { limit: 100, includeDeleted: false, query: "bar" });
        expect(bar.items.map((item) => item.title)).toEqual(["Barometer", "Barnacle"]);

        // Case-insensitive, and a fragment rather than a prefix — a folder is searched by the word
        // somebody remembers, which is rarely the one it starts with.
        const middle = await service.children(owner.id, folder.id, {
            limit: 100,
            includeDeleted: false,
            query: "STREL"
        });
        expect(middle.items.map((item) => item.title)).toEqual(["Kestrel"]);

        // `%` is three characters somebody typed, not "match anything".
        const percent = await service.children(owner.id, folder.id, {
            limit: 100,
            includeDeleted: false,
            query: "100%"
        });
        expect(percent.items.map((item) => item.title)).toEqual(["100% cotton"]);

        // The case that a filter on `container.title` gets wrong while looking right everywhere else:
        // a link's own title is empty and the one on screen belongs to its target, so a folder of
        // links — which is what a wiki category is — would answer "nothing matches" for every row
        // being displayed.
        const shelf = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Links",
            icon: null,
            config: null
        });
        const target = await service.create(owner.id, {
            type: "directory",
            parentId: folder.id,
            title: "Peregrine",
            icon: null,
            config: null
        });
        const link = await service.create(owner.id, {
            type: "link",
            parentId: shelf.id,
            title: "",
            icon: null,
            config: null,
            linkTo: target.id
        });

        const byTarget = await service.children(owner.id, shelf.id, {
            limit: 100,
            includeDeleted: false,
            query: "pereg"
        });
        expect(byTarget.items.map((item) => item.id)).toEqual([link.id]);
    });

    it("narrows a listing by the fields a type names in filterFields, through a link too", async (context) => {
        // The mail manifest is what declares them, and a database without the mail plugin has no
        // type that does — the same arrangement the search test uses for chat messages.
        const types = app.server.containerTypes;
        await types.filterFieldsSynced();
        const declared = (await types.knownTypes()).find((type) => type.type === "mail-message");
        if (!declared || declared.filterFields.length === 0) {
            context.skip();
            return;
        }

        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Inbox by sender",
            icon: null,
            config: null
        });
        // Written directly, as the mirror's rows are written by a service and not by a person: a
        // message is only ever created by the mail plugin.
        const mail = async (title: string, config: Record<string, unknown>, parentId = folder.id) => {
            const id = uuidv7();
            await db.insert(containers).values({
                id,
                type: "mail-message",
                pluginId: declared.pluginId,
                parentId,
                rootId: root.id,
                sortKey: `a${id}`,
                title,
                ownerId: owner.id,
                config
            });
            return id;
        };
        const fromBob = await mail("Quarterly numbers", { from: "bob@example.com", fromName: "Bob Builder", to: [] });
        const toBob = await mail("Lunch?", { from: "carol@example.com", to: ["dave@example.com", "bob@example.com"] });
        const aboutBob = await mail("Bob's birthday", { from: "dave@example.com", to: [] });
        // The opening of a mail and its cc are the row's too (`f803c6f22`), so they match as well.
        const copiedBob = await mail("Minutes", { from: "frank@example.com", to: [], cc: ["bob@example.com"] });
        const mentionsBob = await mail("Agenda", { from: "frank@example.com", to: [], preview: "ask bob first" });
        // What the row does not show does not match: the message id is not a filter field.
        await mail("Unrelated", { from: "erin@example.com", to: [], messageId: "<bob.1@mail.example.com>" });

        const filterText = async (id: string) =>
            (await db.select().from(containers).where(eq(containers.id, id)))[0]!.filterText;
        expect(await filterText(fromBob)).toBe("Quarterly numbers\nbob@example.com\nBob Builder");

        const bob = await service.children(owner.id, folder.id, { limit: 100, includeDeleted: false, query: "BOB" });
        expect(new Set(bob.items.map((item) => item.id))).toEqual(
            new Set([fromBob, toBob, aboutBob, copiedBob, mentionsBob])
        );
        // A match cannot run from the subject into the sender: they are on lines of their own.
        const across = await service.children(owner.id, folder.id, {
            limit: 100,
            includeDeleted: false,
            query: "numbers bob"
        });
        expect(across.items).toEqual([]);

        // A link in the listing is matched by its target's, as it is by its target's title — in a
        // folder that also holds a row with no filter text, which is matched by its title alone.
        const shelf = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Filed by sender",
            icon: null,
            config: null
        });
        const link = await service.create(owner.id, {
            type: "link",
            parentId: shelf.id,
            title: "",
            icon: null,
            config: null,
            linkTo: fromBob
        });
        const plain = await service.create(owner.id, {
            type: "directory",
            parentId: shelf.id,
            title: "Bob's things",
            icon: null,
            config: null
        });
        const filed = await service.children(owner.id, shelf.id, { limit: 100, includeDeleted: false, query: "bob@" });
        expect(filed.items.map((item) => item.id)).toEqual([link.id]);
        const both = await service.children(owner.id, shelf.id, { limit: 100, includeDeleted: false, query: "bob" });
        expect(new Set(both.items.map((item) => item.id))).toEqual(new Set([link.id, plain.id]));

        // The link follows its target, and taking the target's text is not a change to the link: a
        // copy that synced the link has nothing new to fetch.
        const [before] = await db.select().from(containers).where(eq(containers.id, link.id));
        await db
            .update(containers)
            .set({ config: { from: "zed@example.com", to: [] } })
            .where(eq(containers.id, fromBob));
        const [after] = await db.select().from(containers).where(eq(containers.id, link.id));
        expect(after!.filterText).toBe("Quarterly numbers\nzed@example.com");
        expect(after!.rev).toBe(before!.rev);
        expect(after!.updatedAt).toEqual(before!.updatedAt);
        expect(
            (await service.children(owner.id, shelf.id, { limit: 100, includeDeleted: false, query: "bob@" })).items
        ).toEqual([]);
    });

    it("pages a narrowed listing on the same cursor as an unnarrowed one", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Paged and filtered",
            icon: null,
            config: null
        });
        for (let index = 0; index < 6; index += 1) {
            await service.create(owner.id, {
                type: "directory",
                // Every other one matches, so a page of the filtered listing spans more of the level
                // than its own length — which is the thing a cursor taken from the *unfiltered* walk
                // would get wrong.
                title: index % 2 === 0 ? `Match ${index}` : `Other ${index}`,
                parentId: folder.id,
                icon: null,
                config: null
            });
        }

        const first = await service.children(owner.id, folder.id, {
            limit: 2,
            includeDeleted: false,
            query: "match"
        });
        expect(first.items.map((item) => item.title)).toEqual(["Match 0", "Match 2"]);
        expect(first.nextCursor).not.toBeNull();

        const second = await service.children(owner.id, folder.id, {
            limit: 2,
            includeDeleted: false,
            query: "match",
            after: first.nextCursor ?? undefined
        });
        expect(second.items.map((item) => item.title)).toEqual(["Match 4"]);
        expect(second.nextCursor).toBeNull();
    });

    it("orders a listing by name, edited or created, and pages each of them on its own cursor", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Sorted",
            icon: null,
            config: null
        });

        // Created in an order that is none of the three being asked for, so a listing that quietly
        // ignored `sort` and answered in tree order would fail every assertion below rather than
        // passing two of them by luck.
        const charlie = await service.create(owner.id, {
            type: "directory",
            parentId: folder.id,
            title: "Charlie",
            icon: null,
            config: null
        });
        const alpha = await service.create(owner.id, {
            type: "directory",
            parentId: folder.id,
            title: "Alpha",
            icon: null,
            config: null
        });
        const bravo = await service.create(owner.id, {
            type: "directory",
            parentId: folder.id,
            title: "Bravo",
            icon: null,
            config: null
        });

        // Touched in a third order, so `updated` is distinguishable from both of the others.
        await service.update(owner.id, bravo.id, { title: "Bravo" });
        await service.update(owner.id, charlie.id, { title: "Charlie" });

        const names = async (options: Parameters<typeof service.children>[2]) =>
            (await service.children(owner.id, folder.id, options)).items.map((item) => item.title);

        expect(await names({ limit: 100, includeDeleted: false, sort: "title" })).toEqual([
            "Alpha",
            "Bravo",
            "Charlie"
        ]);
        expect(await names({ limit: 100, includeDeleted: false, sort: "title", dir: "desc" })).toEqual([
            "Charlie",
            "Bravo",
            "Alpha"
        ]);
        expect(await names({ limit: 100, includeDeleted: false, sort: "created" })).toEqual([
            "Charlie",
            "Alpha",
            "Bravo"
        ]);
        expect(await names({ limit: 100, includeDeleted: false, sort: "created", dir: "desc" })).toEqual([
            "Bravo",
            "Alpha",
            "Charlie"
        ]);
        expect(await names({ limit: 100, includeDeleted: false, sort: "updated", dir: "desc" })).toEqual([
            "Charlie",
            "Bravo",
            "Alpha"
        ]);

        // Nothing said means what it always meant: the order somebody dragged the rows into.
        expect(await names({ limit: 100, includeDeleted: false })).toEqual(["Charlie", "Alpha", "Bravo"]);

        // The cursor is still an id, and it has to mean "after this row **in this order**". Taken from
        // a page of the sorted listing and handed back with the same sort, it must continue where that
        // page stopped rather than where the tree's own order would have.
        const firstByName = await service.children(owner.id, folder.id, {
            limit: 2,
            includeDeleted: false,
            sort: "title"
        });
        expect(firstByName.items.map((item) => item.title)).toEqual(["Alpha", "Bravo"]);
        expect(firstByName.nextCursor).not.toBeNull();

        const restByName = await service.children(owner.id, folder.id, {
            limit: 2,
            includeDeleted: false,
            sort: "title",
            after: firstByName.nextCursor ?? undefined
        });
        expect(restByName.items.map((item) => item.title)).toEqual(["Charlie"]);
        expect(restByName.nextCursor).toBeNull();

        // Descending pages the same way round, which is the half a `>` comparison gets wrong.
        const firstNewest = await service.children(owner.id, folder.id, {
            limit: 2,
            includeDeleted: false,
            sort: "created",
            dir: "desc"
        });
        expect(firstNewest.items.map((item) => item.title)).toEqual(["Bravo", "Alpha"]);
        const restNewest = await service.children(owner.id, folder.id, {
            limit: 2,
            includeDeleted: false,
            sort: "created",
            dir: "desc",
            after: firstNewest.nextCursor ?? undefined
        });
        expect(restNewest.items.map((item) => item.title)).toEqual(["Charlie"]);

        /**
         * **A mirrored row is ordered by the source's dates** (ADR 0184), and this is the case that
         * shows it: Alpha stands for something said in 2019 and its row was written here first of the
         * three, so every ordering the row itself can offer puts it at one end and the honest answer
         * puts it at the other.
         */
        await service.update(owner.id, alpha.id, {
            sourceCreatedAt: "2019-03-04T11:00:00.000Z",
            sourceUpdatedAt: "2019-03-04T11:00:00.000Z"
        });
        expect(await names({ limit: 100, includeDeleted: false, sort: "updated", dir: "desc" })).toEqual([
            "Charlie",
            "Bravo",
            "Alpha"
        ]);
        expect(await names({ limit: 100, includeDeleted: false, sort: "created" })).toEqual([
            "Alpha",
            "Charlie",
            "Bravo"
        ]);
        // And the keyset cursor compares the same expression it ordered by, or a page boundary skips
        // rows: the second page of "oldest first" is the two that are really from here.
        const firstOldest = await service.children(owner.id, folder.id, {
            limit: 1,
            includeDeleted: false,
            sort: "created"
        });
        expect(firstOldest.items.map((item) => item.title)).toEqual(["Alpha"]);
        const restOldest = await service.children(owner.id, folder.id, {
            limit: 5,
            includeDeleted: false,
            sort: "created",
            after: firstOldest.nextCursor ?? undefined
        });
        expect(restOldest.items.map((item) => item.title)).toEqual(["Charlie", "Bravo"]);
    });

    it("sorts a link by the title it shows rather than the empty one it holds", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const targets = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Targets for sorting",
            icon: null,
            config: null
        });
        const shelf = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Shelf of links",
            icon: null,
            config: null
        });

        // A wiki category is nothing but links, so ordering by the stored title would put every row in
        // one undifferentiated block — the same fault the title *filter* exists to avoid.
        for (const title of ["Zebra", "Marmot", "Aardvark"]) {
            const target = await service.create(owner.id, {
                type: "directory",
                parentId: targets.id,
                title,
                icon: null,
                config: null
            });
            await service.create(owner.id, {
                type: "link",
                parentId: shelf.id,
                title: "",
                icon: null,
                config: null,
                linkTo: target.id
            });
        }

        const page = await service.children(owner.id, shelf.id, {
            limit: 100,
            includeDeleted: false,
            sort: "title"
        });
        // The rows are links and hold no title of their own; the order is the targets' — which is what
        // the listing draws, because the client resolves a link to what it points at.
        const shown = await Promise.all(
            page.items.map(async (item) => (await service.get(owner.id, item.linkTo!)).title)
        );
        expect(shown).toEqual(["Aardvark", "Marmot", "Zebra"]);
    });

    it("orders a link by a target's title only for a reader who may read that target", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const unshared = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Zebra crossing plans",
            icon: null,
            config: null
        });
        const shelf = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Shared shelf",
            icon: null,
            config: null
        });
        const make = (title: string, linkTo: string | null = null): Promise<Container> =>
            service.create(owner.id, {
                type: linkTo ? "link" : "directory",
                parentId: shelf.id,
                title,
                icon: null,
                config: null,
                linkTo
            });
        const badger = await make("Badger");
        const kiwi = await make("Kiwi");
        const marmot = await make("Marmot");
        const toKiwi = await make("", kiwi.id);
        const toUnshared = await make("", unshared.id);
        await acl.replaceGrants(shelf.id, owner.id, [{ subjectType: "user", subjectId: stranger.id, level: "view" }]);

        const order = async (reader: string, limit: number): Promise<string[]> => {
            const ids: string[] = [];
            let after: string | undefined;
            do {
                const page = await service.children(reader, shelf.id, {
                    limit,
                    includeDeleted: false,
                    sort: "title",
                    after
                });
                ids.push(...page.items.map((item) => item.id));
                after = page.nextCursor ?? undefined;
            } while (after);
            return ids;
        };

        // The owner may read every target, so every link sorts by what it points at.
        expect(await order(owner.id, 100)).toEqual([badger.id, kiwi.id, toKiwi.id, marmot.id, toUnshared.id]);
        // The stranger may not read "Zebra crossing plans": that link sorts by the (empty) title it
        // holds, so its place says nothing about the title. Paged one at a time, the cursor agrees.
        const strangers = [toUnshared.id, badger.id, kiwi.id, toKiwi.id, marmot.id];
        expect(await order(stranger.id, 100)).toEqual(strangers);
        expect(await order(stranger.id, 1)).toEqual(strangers);
    });

    it("reports whether a container has children, for the sidebar's expander", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Parent",
            icon: null,
            config: null
        });
        await service.create(owner.id, {
            type: "directory",
            parentId: parent.id,
            title: "Child",
            icon: null,
            config: null
        });

        const page = await service.children(owner.id, root.id, { limit: 100, includeDeleted: false });
        expect(page.items.find((item) => item.id === parent.id)?.hasChildren).toBe(true);
    });

    it("refuses to move a container into its own subtree", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const outer = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Outer",
            icon: null,
            config: null
        });
        const inner = await service.create(owner.id, {
            type: "directory",
            parentId: outer.id,
            title: "Inner",
            icon: null,
            config: null
        });

        await expect(service.move(owner.id, outer.id, { parentId: inner.id })).rejects.toThrow(/own subtree/);
        await expect(service.move(owner.id, outer.id, { parentId: outer.id })).rejects.toThrow(/itself|own subtree/);
        // The legal direction still works, and the subtree follows.
        const moved = await service.move(owner.id, inner.id, { parentId: root.id });
        expect(moved.parentId).toBe(root.id);
    });

    it("soft-deletes a whole subtree and restores it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Doomed",
            icon: null,
            config: null
        });
        const child = await service.create(owner.id, {
            type: "directory",
            parentId: parent.id,
            title: "Also doomed",
            icon: null,
            config: null
        });

        await service.remove(owner.id, parent.id);
        const afterDelete = await service.children(owner.id, parent.id, { limit: 10, includeDeleted: false });
        expect(afterDelete.items).toHaveLength(0);
        const withDeleted = await service.children(owner.id, parent.id, { limit: 10, includeDeleted: true });
        expect(withDeleted.items.map((item) => item.id)).toContain(child.id);

        await service.restore(owner.id, parent.id);
        const afterRestore = await service.children(owner.id, parent.id, { limit: 10, includeDeleted: false });
        expect(afterRestore.items.map((item) => item.id)).toContain(child.id);
    });

    it("rejects a type that cannot be created in that parent", async () => {
        const root = await service.ensureUserRoot(owner.id);
        await expect(
            service.create(owner.id, {
                type: "nonsense",
                parentId: root.id,
                title: "",
                icon: null,
                config: null
            })
        ).rejects.toThrow(/Unknown container type/);
    });
});

describe("permissions", () => {
    it("inherits down the tree, all the way", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const shared = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Shared",
            icon: null,
            config: null
        });
        const nested = await service.create(owner.id, {
            type: "directory",
            parentId: shared.id,
            title: "Nested",
            icon: null,
            config: null
        });

        await acl.replaceGrants(shared.id, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "edit" }]);

        expect(await acl.resolve(friend.id, shared.id)).toBe("edit");
        expect(await acl.resolve(friend.id, nested.id)).toBe("edit");
        expect(await acl.resolve(stranger.id, nested.id)).toBeUndefined();
        // The owner is always admin, grant or no grant.
        expect(await acl.resolve(owner.id, nested.id)).toBe("admin");
    });

    it("takes the strongest of the applicable grants", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const outer = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Outer",
            icon: null,
            config: null
        });
        const inner = await service.create(owner.id, {
            type: "directory",
            parentId: outer.id,
            title: "Inner",
            icon: null,
            config: null
        });

        await acl.replaceGrants(outer.id, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "view" }]);
        await acl.replaceGrants(inner.id, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "admin" }]);

        expect(await acl.resolve(friend.id, inner.id)).toBe("admin");
        expect(await acl.resolve(friend.id, outer.id)).toBe("view");
    });

    it("hides an unreadable container behind 404, and refuses a too-weak permission with 403", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const secret = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Secret",
            icon: null,
            config: null
        });

        const invisible = await app.server.inject({
            method: "GET",
            url: `/api/containers/${secret.id}`,
            headers: auth(stranger.token)
        });
        expect(invisible.statusCode).toBe(404);

        await acl.replaceGrants(secret.id, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "view" }]);

        const readable = await app.server.inject({
            method: "GET",
            url: `/api/containers/${secret.id}`,
            headers: auth(friend.token)
        });
        expect(readable.statusCode).toBe(200);
        expect(readable.json().permission).toBe("view");

        const forbidden = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${secret.id}`,
            headers: auth(friend.token),
            payload: { title: "I should not be able to do this" }
        });
        expect(forbidden.statusCode).toBe(403);
    });

    it("does not let a search reach a title through a link the reader cannot follow", async () => {
        // A folder the friend may read, holding a link to something they may not. The link is what a
        // wiki category is made of, so this is the ordinary shape rather than a contrived one.
        const root = await service.ensureUserRoot(owner.id);
        const shelf = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Shelf",
            icon: null,
            config: null
        });
        const vault = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Vault",
            icon: null,
            config: null
        });
        const secret = await service.create(owner.id, {
            type: "directory",
            parentId: vault.id,
            title: "Redundancy programme",
            icon: null,
            config: null
        });
        const pointer = await service.create(owner.id, {
            type: "link",
            parentId: shelf.id,
            title: "",
            icon: null,
            config: null,
            linkTo: secret.id
        });
        await acl.replaceGrants(shelf.id, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "view" }]);

        // The owner searches it and finds it, because the row on their screen says "Redundancy
        // programme" and a filter that could not match that would be useless in a folder of links.
        const mine = await service.children(owner.id, shelf.id, {
            limit: 100,
            includeDeleted: false,
            query: "redundancy"
        });
        expect(mine.items.map((item) => item.id)).toEqual([pointer.id]);

        // The friend sees the link — it is in a folder shared with them — but its title resolves from
        // a container they cannot read, so on their screen it has no title to match. Were the filter
        // to answer from the target anyway, typing guesses at this box would read out a title nobody
        // granted them, one confirmed substring at a time.
        const theirs = await service.children(friend.id, shelf.id, {
            limit: 100,
            includeDeleted: false,
            query: "redundancy"
        });
        expect(theirs.items).toEqual([]);

        // And the row itself is still there when nothing is being searched for: this hides a match,
        // not the container.
        const unfiltered = await service.children(friend.id, shelf.id, { limit: 100, includeDeleted: false });
        expect(unfiltered.items.map((item) => item.id)).toContain(pointer.id);

        await acl.replaceGrants(shelf.id, owner.id, []);
    });

    it("requires admin to read or change the sharing settings", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const container = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Sharing",
            icon: null,
            config: null
        });
        await acl.replaceGrants(container.id, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "edit" }]);

        const asEditor = await app.server.inject({
            method: "GET",
            url: `/api/containers/${container.id}/acl`,
            headers: auth(friend.token)
        });
        expect(asEditor.statusCode).toBe(403);

        const asOwner = await app.server.inject({
            method: "GET",
            url: `/api/containers/${container.id}/acl`,
            headers: auth(owner.token)
        });
        expect(asOwner.statusCode).toBe(200);
        expect(asOwner.json().grants).toHaveLength(1);
    });
});

describe("container routes", () => {
    it("refuses everything without a token", async () => {
        for (const url of ["/api/containers/roots", "/api/container-types"]) {
            const response = await app.server.inject({ method: "GET", url });
            expect(response.statusCode).toBe(401);
        }
    });

    it("offers only the types creatable in the given parent", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: "/api/container-types?parentType=directory",
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().map((type: { type: string }) => type.type)).toContain("directory");
    });

    it("says which types are pure structure", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: "/api/container-types",
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        // The client draws the tree from this: a structural type expands on click instead of opening,
        // so the flag has to survive the trip rather than be inferred from the type's name.
        const directory = response.json().find((type: { type: string }) => type.type === "directory");
        expect(directory.structural).toBe(true);
        expect(directory.creatableIn).toContain("directory");
    });

    it("creates through the API and lists the result", async () => {
        const roots = await app.server.inject({
            method: "GET",
            url: "/api/containers/roots",
            headers: auth(owner.token)
        });
        const rootId = roots.json()[0].id as string;

        const created = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "directory", parentId: rootId, title: "Via the API" }
        });
        expect(created.statusCode).toBe(201);

        const children = await app.server.inject({
            method: "GET",
            url: `/api/containers/${rootId}/children`,
            headers: auth(owner.token)
        });
        expect(children.json().items.map((item: { title: string }) => item.title)).toContain("Via the API");
    });

    it("will not create a container without a parent", async () => {
        const response = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "directory", parentId: null, title: "Rootless" }
        });
        expect(response.statusCode).toBe(400);
    });
});

describe("query parsing", () => {
    it("treats includeDeleted=false as false", async () => {
        // `z.coerce.boolean()` would make the string "false" truthy, which silently turned the
        // sidebar into a trash view. The query flag is parsed explicitly instead.
        const root = await service.ensureUserRoot(owner.id);
        const doomed = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Query flag",
            icon: null,
            config: null
        });
        await service.remove(owner.id, doomed.id);

        const excluded = await app.server.inject({
            method: "GET",
            url: `/api/containers/${root.id}/children?includeDeleted=false`,
            headers: auth(owner.token)
        });
        expect(excluded.json().items.map((item: { id: string }) => item.id)).not.toContain(doomed.id);

        const included = await app.server.inject({
            method: "GET",
            url: `/api/containers/${root.id}/children?includeDeleted=true`,
            headers: auth(owner.token)
        });
        expect(included.json().items.map((item: { id: string }) => item.id)).toContain(doomed.id);
    });
});

describe("containment", () => {
    /**
     * The containment rules, from both ends. Only the built-in types are used: an integration app has no
     * plugins installed, and these four — directory, chats, chat, link — are the floor every instance
     * has, which is also where the interesting one-sided cases live.
     */
    it("refuses a child the parent will not take, and a parent the child will not go in", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Chats",
            icon: null,
            config: null,
            linkTo: null
        });

        // The child's half: a section is derived from a heading and is creatable nowhere at all
        // (`creatableIn: []`, ADR 0011), so even a directory that takes everything refuses it.
        await expect(
            service.create(owner.id, {
                type: "document.section",
                parentId: folder.id,
                title: "Not by hand",
                icon: null,
                config: null,
                linkTo: null
            })
        ).rejects.toThrow(/cannot be put inside/i);

        // The parent's half: a chat is a transcript and holds nothing, so it refuses a child that is
        // otherwise placeable anywhere.
        const chat = await service.create(owner.id, {
            type: "chat",
            parentId: folder.id,
            title: "A chat",
            icon: null,
            config: null,
            linkTo: null
        });
        await expect(
            service.create(owner.id, {
                type: "directory",
                parentId: chat.id,
                title: "Inside a transcript",
                icon: null,
                config: null,
                linkTo: null
            })
        ).rejects.toThrow(/cannot be put inside/i);
    });

    /**
     * A refusal that can be answered on the next try, which is what ADR 0057 asked of `write_workflow`
     * and this had never done: "A Directory cannot be put inside a Chat" is a fact with no next step
     * in it, and the assistant's turn is six rounds long. Both halves of the rule say their own half,
     * in type ids, because an id is what the caller passes back.
     */
    it("says where the thing does go, and not only that it does not go here", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Somewhere",
            icon: null,
            config: null,
            linkTo: null
        });
        const chat = await service.create(owner.id, {
            type: "chat",
            parentId: folder.id,
            title: "A chat",
            icon: null,
            config: null,
            linkTo: null
        });

        // The child's half refused: name the parents that would have taken it.
        await expect(
            service.create(owner.id, {
                type: "document.section",
                parentId: folder.id,
                title: "Not by hand",
                icon: null,
                config: null,
                linkTo: null
            })
        ).rejects.toThrow(/is made by its own plugin/i);

        // The parent's half refused: a `link` says `creatableIn: ["*"]`, so its own half is satisfied
        // and it is what this parent holds that has to be said.
        await expect(
            service.create(owner.id, {
                type: "link",
                parentId: chat.id,
                title: "Inside a transcript",
                icon: null,
                config: null,
                linkTo: folder.id
            })
        ).rejects.toThrow(/a chat holds: document/i);
    });

    it("applies the same rule to a move as to a create", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Chats",
            icon: null,
            config: null,
            linkTo: null
        });
        const chat = await service.create(owner.id, {
            type: "chat",
            parentId: folder.id,
            title: "A chat",
            icon: null,
            config: null,
            linkTo: null
        });

        // A chat goes in any folder now, so the refusal to reach for is the parent's: a transcript
        // holds nothing, and a move is checked exactly like a create. A directory of its own rather
        // than `folder`, which is the chat's ancestor and would trip the subtree guard first.
        const elsewhere = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Elsewhere",
            icon: null,
            config: null,
            linkTo: null
        });
        await expect(service.move(owner.id, elsewhere.id, { parentId: chat.id })).rejects.toThrow(
            /cannot be put inside/i
        );
    });

    it("takes a link where the container itself may not go, and collapses a link to a link", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Chats",
            icon: null,
            config: null,
            linkTo: null
        });
        const chat = await service.create(owner.id, {
            type: "chat",
            parentId: folder.id,
            title: "A chat",
            icon: null,
            config: null,
            linkTo: null
        });

        const link = await service.create(owner.id, {
            type: "link",
            parentId: root.id,
            title: "",
            icon: null,
            config: null,
            linkTo: chat.id
        });
        expect(link.linkTo).toBe(chat.id);

        // A link to a link points at what that one points at: a chain cannot grow a dangling middle.
        const second = await service.create(owner.id, {
            type: "link",
            parentId: root.id,
            title: "",
            icon: null,
            config: null,
            linkTo: link.id
        });
        expect(second.linkTo).toBe(chat.id);

        // And the parent's half still applies to links: a chat holds nothing, so it holds no link
        // either — the rule is checked against what the link points at, like anything else.
        const directory = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Somewhere",
            icon: null,
            config: null,
            linkTo: null
        });
        await expect(
            service.create(owner.id, {
                type: "link",
                parentId: chat.id,
                title: "",
                icon: null,
                config: null,
                linkTo: directory.id
            })
        ).rejects.toThrow(/cannot be put inside/i);
    });

    it("sends a link to the trash with its target, and brings it back with it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Chats",
            icon: null,
            config: null,
            linkTo: null
        });
        const chat = await service.create(owner.id, {
            type: "chat",
            parentId: folder.id,
            title: "A chat",
            icon: null,
            config: null,
            linkTo: null
        });
        const link = await service.create(owner.id, {
            type: "link",
            parentId: root.id,
            title: "",
            icon: null,
            config: null,
            linkTo: chat.id
        });

        await service.remove(owner.id, chat.id);
        expect((await service.get(owner.id, link.id)).deletedAt).not.toBeNull();

        await service.restore(owner.id, chat.id);
        expect((await service.get(owner.id, link.id)).deletedAt).toBeNull();
    });

    it("refuses to copy a type whose content is not its own to duplicate", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Chats",
            icon: null,
            config: null,
            linkTo: null
        });
        const chat = await service.create(owner.id, {
            type: "chat",
            parentId: folder.id,
            title: "A chat",
            icon: null,
            config: null,
            linkTo: null
        });

        await expect(service.copy(owner.id, chat.id, { parentId: folder.id })).rejects.toThrow(/cannot be copied/i);
    });
});

describe("hasChildren", () => {
    it("is truthful on every response that carries a container, not only on listings", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Has a child",
            icon: null,
            config: null
        });

        expect((await service.get(owner.id, parent.id)).hasChildren).toBe(false);
        await service.create(owner.id, {
            type: "directory",
            parentId: parent.id,
            title: "The child",
            icon: null,
            config: null
        });

        // Fetched directly, renamed, and listed among the roots: all three must agree.
        expect((await service.get(owner.id, parent.id)).hasChildren).toBe(true);
        expect((await service.update(owner.id, parent.id, { title: "Renamed" })).hasChildren).toBe(true);
        expect((await service.roots(owner.id))[0]!.hasChildren).toBe(true);
    });
});

describe("re-parenting", () => {
    it("stays inside one tree at edit, and never crosses into somebody else's", async () => {
        const ownerRoot = await service.ensureUserRoot(owner.id);
        const project = await service.create(owner.id, {
            type: "directory",
            parentId: ownerRoot.id,
            title: "Project",
            icon: null,
            config: null
        });
        const inbox = await service.create(owner.id, {
            type: "directory",
            parentId: project.id,
            title: "Inbox",
            icon: null,
            config: null
        });
        const archive = await service.create(owner.id, {
            type: "directory",
            parentId: project.id,
            title: "Archive",
            icon: null,
            config: null
        });
        const note = await service.create(owner.id, {
            type: "directory",
            parentId: inbox.id,
            title: "A note",
            icon: null,
            config: null
        });

        // The whole project is shared, at `edit` — a collaborator, not an owner.
        await acl.replaceGrants(project.id, owner.id, [{ subjectType: "user", subjectId: stranger.id, level: "edit" }]);
        expect(await acl.resolve(stranger.id, note.id)).toBe("edit");

        // Inside the project, both parents are governed by the same grant, so nobody's access
        // changes and `edit` is the whole requirement. This is the ordinary drag between folders.
        const moved = await service.move(stranger.id, note.id, { parentId: archive.id });
        expect(moved.parentId).toBe(archive.id);

        // Out of it is a different matter, and not a matter of level: the note would land in somebody
        // else's tree, where ownership would have to change hands to stay true (ADR 0112). Refused for
        // the collaborator…
        const strangerRoot = await service.ensureUserRoot(stranger.id);
        await expect(service.move(stranger.id, note.id, { parentId: strangerRoot.id })).rejects.toMatchObject({
            code: "forbidden"
        });
        // …and for the owner too, who is refused earlier still: they cannot see the stranger's root, and
        // a container this account cannot read answers 404 rather than admitting it is there.
        await expect(service.move(owner.id, note.id, { parentId: strangerRoot.id })).rejects.toMatchObject({
            code: "not_found"
        });

        // Anywhere in their own tree, the owner may.
        const carried = await service.move(owner.id, note.id, { parentId: ownerRoot.id });
        expect(carried.parentId).toBe(ownerRoot.id);

        await acl.replaceGrants(project.id, owner.id, []);
    });
});

describe("the children cursor", () => {
    it("refuses a cursor belonging to another listing rather than saying whether it exists", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const here = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Here",
            icon: null,
            config: null
        });
        const elsewhere = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Elsewhere",
            icon: null,
            config: null
        });
        const inside = await service.create(owner.id, {
            type: "directory",
            parentId: elsewhere.id,
            title: "Inside",
            icon: null,
            config: null
        });

        // A real container, and a made-up one, answer the same way: neither is a cursor for this
        // page. A `not_found` for one and a page for the other would tell a caller which ids exist.
        for (const cursor of [inside.id, uuidv7()]) {
            await expect(
                service.children(owner.id, here.id, { after: cursor, limit: 10, includeDeleted: false })
            ).rejects.toMatchObject({ code: "bad_request" });
        }
    });
});

/**
 * A container id the caller chose (ADR 0045).
 *
 * Two callers need one and both are the desktop app: a container made while disconnected has an id
 * the moment it is made — the tree document and every embed pointing at it are written with it — and
 * a restore into a fresh installation has to preserve ids, because every embed and reference in this
 * product *is* an id.
 */
describe("creating with an id of your own", () => {
    it("uses the id it was given", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const chosen = uuidv7();

        const created = await service.create(owner.id, {
            id: chosen,
            type: "directory",
            parentId: root.id,
            title: "Restored",
            icon: null,
            config: null,
            linkTo: null
        });

        expect(created.id).toBe(chosen);
        expect((await service.get(owner.id, chosen)).title).toBe("Restored");
    });

    it("refuses one that is already taken, rather than failing on the key", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const chosen = uuidv7();
        const make = () =>
            service.create(owner.id, {
                id: chosen,
                type: "directory",
                parentId: root.id,
                title: "Twice",
                icon: null,
                config: null,
                linkTo: null
            });

        await make();
        await expect(make()).rejects.toMatchObject({ code: "conflict" });
    });

    it("still generates one when it is not given", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const created = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Ordinary",
            icon: null,
            config: null,
            linkTo: null
        });
        expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    });
});

describe("sharing", () => {
    it("refuses to record a grant to a subject no resolver understands", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const shared = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "Shared",
            icon: null,
            config: null
        });

        // `subject_type` has had a `group` member since the first migration and no resolver has ever
        // looked at one. Storing it meant the dialog could show an arrangement that was not in
        // effect — and made implementing groups a change that would silently switch on every grant
        // written in the meantime.
        const response = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${shared.id}/acl`,
            headers: { authorization: `Bearer ${owner.token}` },
            payload: { grants: [{ subjectType: "group", subjectId: uuidv7(), level: "edit" }] }
        });
        expect(response.statusCode).toBe(400);
        expect(await acl.listGrants(shared.id)).toHaveLength(0);

        // A grant to a person is recorded as it always was.
        const allowed = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${shared.id}/acl`,
            headers: { authorization: `Bearer ${owner.token}` },
            payload: { grants: [{ subjectType: "user", subjectId: stranger.id, level: "edit" }] }
        });
        expect(allowed.statusCode).toBe(204);
        expect(await acl.resolve(stranger.id, shared.id)).toBe("edit");

        await acl.replaceGrants(shared.id, owner.id, []);
    });
});

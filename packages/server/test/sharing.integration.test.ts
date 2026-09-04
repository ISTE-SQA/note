import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { AclService } from "../src/containers/acl.js";
import type { ContainerService } from "../src/containers/service.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { aclGrants, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * Sharing (ADR 0116), end to end against a real Postgres.
 *
 * What is tested here is not "does a grant let somebody read a container" — `containers.integration`
 * owns that and has since Milestone 1. It is the **rules around** a grant, which are the ones a
 * dialog can quietly break: who may make one, who may pass one on, what a share does to ownership as
 * a subtree fills up underneath it, and what the sidebar is told so that it can draw what happened.
 */
const prefix = `shtest-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let acl: AclService;
let service: ContainerService;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, name: "Olive Owner", token: "" };
const friend = { id: uuidv7(), email: `${prefix}-friend@example.test`, name: "Fred Friend", token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, name: "Sam Stranger", token: "" };

async function createUser(user: { id: string; email: string; name: string }): Promise<void> {
    await db.insert(users).values({
        id: user.id,
        email: user.email,
        displayName: user.name,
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

/** A directory, made through the service the routes use, so the ownership rule is the real one. */
async function directory(actor: string, parentId: string, title: string): Promise<{ id: string; ownerId: string }> {
    return service.create(actor, { type: "directory", parentId, title, icon: null, config: null, linkTo: null });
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

/** Shares `containerId` with `withUser` as its owner, through the route the dialog uses. */
async function share(token: string, containerId: string, withUser: string, level: string): Promise<number> {
    const response = await app.server.inject({
        method: "PUT",
        url: `/api/containers/${containerId}/acl`,
        headers: auth(token),
        payload: { grants: [{ subjectType: "user", subjectId: withUser, level }] }
    });
    return response.statusCode;
}

describe("who may share", () => {
    it("lets the owner share and refuses everybody else, whatever they were granted", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await directory(owner.id, root.id, "Plans");

        expect(await share(owner.token, folder.id, friend.id, "edit")).toBe(204);
        expect(await acl.resolve(friend.id, folder.id)).toBe("edit");

        // The whole point of the rule: a grant is access, not authority. An `edit` collaborator
        // cannot pass the folder on to somebody the owner has never heard of.
        expect(await share(friend.token, folder.id, stranger.id, "view")).toBe(403);
        expect(await acl.resolve(stranger.id, folder.id)).toBeUndefined();

        // Not even at `admin`, which is the level that reads most like authority and is not.
        await acl.replaceGrants(folder.id, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "admin" }]);
        expect(await share(friend.token, folder.id, stranger.id, "view")).toBe(403);
        expect(await acl.resolve(stranger.id, folder.id)).toBeUndefined();

        await acl.replaceGrants(folder.id, owner.id, []);
    });

    it("refuses a level a share may not carry, and a grant naming the owner", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await directory(owner.id, root.id, "Levels");

        expect(await share(owner.token, folder.id, friend.id, "admin")).toBe(400);
        // `comment` is off the list too, for a plainer reason than `admin`: nothing in the product
        // has comments yet, so it is a level that would refuse nothing the one below it allows.
        expect(await share(owner.token, folder.id, friend.id, "comment")).toBe(400);
        expect(await share(owner.token, folder.id, owner.id, "edit")).toBe(400);
        expect(await acl.listGrants(folder.id)).toHaveLength(0);
    });

    it("hides a container the caller cannot see behind a 404 rather than a 403", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await directory(owner.id, root.id, "Private");
        expect(await share(stranger.token, folder.id, stranger.id, "view")).toBe(404);
    });
});

describe("a share travels down the tree", () => {
    it("keeps the owner the owner of whatever a collaborator makes inside it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await directory(owner.id, root.id, "Project");
        expect(await share(owner.token, folder.id, friend.id, "edit")).toBe(204);

        // The collaborator creates in the shared folder, which is exactly what `edit` is for.
        const made = await directory(friend.id, folder.id, "Fred's notes");

        // And what they made belongs to the tree, not to them. Without this the owner would not be
        // `admin` on a row inside their own folder — they could not share the folder and have this
        // follow, and could not delete the folder without leaving somebody else's row behind.
        expect(made.ownerId).toBe(owner.id);
        expect(await acl.resolve(owner.id, made.id)).toBe("admin");
        // The collaborator still reaches it, at the level the share gave them and no more.
        expect(await acl.resolve(friend.id, made.id)).toBe("edit");
        expect(await acl.resolve(stranger.id, made.id)).toBeUndefined();

        await acl.replaceGrants(folder.id, owner.id, []);
    });

    it("refuses to move anything between two people's trees, in either direction", async () => {
        const ownerRoot = await service.ensureUserRoot(owner.id);
        const friendRoot = await service.ensureUserRoot(friend.id);
        const folder = await directory(owner.id, ownerRoot.id, "Shared out");
        const page = await directory(owner.id, folder.id, "A page");
        expect(await share(owner.token, folder.id, friend.id, "edit")).toBe(204);

        // The collaborator cannot carry the page home, which is the move that would have changed who
        // owns it — and, before the rule, the move that quietly handed it to their grantees.
        const carriedOut = await app.server.inject({
            method: "POST",
            url: `/api/containers/${page.id}/move`,
            headers: auth(friend.token),
            payload: { parentId: friendRoot.id }
        });
        expect(carriedOut.statusCode).toBe(403);

        // And the owner cannot push one of theirs into the folder they were shared, either. It is not
        // a permission question in either direction: ownership simply does not move.
        const friendPage = await directory(friend.id, friendRoot.id, "Fred's own");
        const pushedIn = await app.server.inject({
            method: "POST",
            url: `/api/containers/${friendPage.id}/move`,
            headers: auth(friend.token),
            payload: { parentId: folder.id }
        });
        expect(pushedIn.statusCode).toBe(403);

        await acl.replaceGrants(folder.id, owner.id, []);
    });
});

describe("what the sidebar is told", () => {
    it("lists the topmost shared container once, with its owner", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await directory(owner.id, root.id, "Team");
        const inside = await directory(owner.id, folder.id, "Inside");

        expect(await share(owner.token, folder.id, friend.id, "edit")).toBe(204);
        // A second grant further down is the same share reached twice. Listing both would put the
        // inner folder at the top level of the Shared section as well as inside the outer one.
        expect(await share(owner.token, inside.id, friend.id, "view")).toBe(204);

        const response = await app.server.inject({
            method: "GET",
            url: "/api/containers/shares",
            headers: auth(friend.token)
        });
        expect(response.statusCode).toBe(200);
        const overview = response.json() as {
            byMe: string[];
            withMe: { id: string; title: string; ownerId: string; permission: string }[];
            users: { id: string; displayName: string }[];
        };
        const listed = overview.withMe.filter((item) => [folder.id, inside.id].includes(item.id));
        expect(listed.map((item) => item.id)).toEqual([folder.id]);
        expect(listed[0]!.permission).toBe("edit");
        expect(overview.users.find((person) => person.id === owner.id)?.displayName).toBe(owner.name);

        // The owner's own half of the same answer: what they have shared, so the tree can mark it.
        const mine = await app.server.inject({
            method: "GET",
            url: "/api/containers/shares",
            headers: auth(owner.token)
        });
        const byMe = (mine.json() as { byMe: string[] }).byMe;
        expect(byMe).toContain(folder.id);
        expect(byMe).toContain(inside.id);

        await acl.replaceGrants(inside.id, owner.id, []);
        await acl.replaceGrants(folder.id, owner.id, []);
    });

    it("tells a collaborator who else is on it, and that they may not change it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await directory(owner.id, root.id, "Visible");
        const inside = await directory(owner.id, folder.id, "Inherited");
        expect(await share(owner.token, folder.id, friend.id, "edit")).toBe(204);

        const asFriend = await app.server.inject({
            method: "GET",
            url: `/api/containers/${inside.id}/sharing`,
            headers: auth(friend.token)
        });
        expect(asFriend.statusCode).toBe(200);
        const view = asFriend.json() as {
            owner: { id: string; displayName: string };
            mayManage: boolean;
            direct: unknown[];
            inherited: { user: { id: string }; level: string; via: string | null }[];
        };
        expect(view.owner.displayName).toBe(owner.name);
        expect(view.mayManage).toBe(false);
        expect(view.direct).toHaveLength(0);
        // The grant reaches this container through the folder above it, and the dialog can say so
        // because the collaborator can read that folder too.
        expect(view.inherited.map((entry) => [entry.user.id, entry.level, entry.via])).toEqual([
            [friend.id, "edit", "Visible"]
        ]);

        const asOwner = await app.server.inject({
            method: "GET",
            url: `/api/containers/${folder.id}/sharing`,
            headers: auth(owner.token)
        });
        expect((asOwner.json() as { mayManage: boolean }).mayManage).toBe(true);

        // And somebody with no access at all is told nothing, not even that it exists.
        const asStranger = await app.server.inject({
            method: "GET",
            url: `/api/containers/${folder.id}/sharing`,
            headers: auth(stranger.token)
        });
        expect(asStranger.statusCode).toBe(404);

        await acl.replaceGrants(folder.id, owner.id, []);
    });
});

describe("giving a share back", () => {
    it("lets the recipient leave, and refuses the owner the same door", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await directory(owner.id, root.id, "Leavable");
        expect(await share(owner.token, folder.id, friend.id, "view")).toBe(204);

        const left = await app.server.inject({
            method: "DELETE",
            url: `/api/containers/${folder.id}/acl/me`,
            headers: auth(friend.token)
        });
        expect(left.statusCode).toBe(200);
        expect((left.json() as { stillShared: boolean }).stillShared).toBe(false);
        expect(await acl.resolve(friend.id, folder.id)).toBeUndefined();

        // The owner has nothing to leave; the door out of their own tree is delete, not this.
        const ownerLeaving = await app.server.inject({
            method: "DELETE",
            url: `/api/containers/${folder.id}/acl/me`,
            headers: auth(owner.token)
        });
        expect(ownerLeaving.statusCode).toBe(403);
    });

    it("says so when the share is still in force through an ancestor", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const folder = await directory(owner.id, root.id, "Outer");
        const inside = await directory(owner.id, folder.id, "Inner");
        expect(await share(owner.token, folder.id, friend.id, "view")).toBe(204);
        expect(await share(owner.token, inside.id, friend.id, "edit")).toBe(204);

        const left = await app.server.inject({
            method: "DELETE",
            url: `/api/containers/${inside.id}/acl/me`,
            headers: auth(friend.token)
        });
        expect(left.statusCode).toBe(200);
        // Dropping the inner grant does not take the outer one with it, and the answer says as much:
        // a button that reported success while the row came straight back would read as broken.
        expect((left.json() as { stillShared: boolean }).stillShared).toBe(true);
        expect(await acl.resolve(friend.id, inside.id)).toBe("view");

        await acl.replaceGrants(folder.id, owner.id, []);
    });
});

describe("the directory", () => {
    it("finds people by name or address and says nothing else about them", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/users?q=${encodeURIComponent(friend.name.split(" ")[1]!)}`,
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        const items = (response.json() as { items: Record<string, unknown>[] }).items;
        const found = items.find((item) => item.id === friend.id);
        expect(found).toBeDefined();
        expect(Object.keys(found!).sort()).toEqual(["displayName", "email", "id"]);

        // Ids are answered as well as the search, so a grant row keeps its name while somebody types.
        const resolved = await app.server.inject({
            method: "GET",
            url: `/api/users?q=zzzznobody&ids=${stranger.id}`,
            headers: auth(owner.token)
        });
        expect((resolved.json() as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([stranger.id]);
    });
});

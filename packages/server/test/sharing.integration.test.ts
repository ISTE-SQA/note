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

/**
 * The two doors a grant could still walk through after ADR 0116, closed by ADR 0117. Both were found
 * by a security audit on 2026-09-05 and both have the shape ADR 0112 describes: a credential meant as
 * access carrying the owner's authority.
 */
describe("a link is read with the reader's eyes (ADR 0117)", () => {
    it("does not hand a folder's readers the text of a target only the link-maker was granted", async () => {
        // Sam has a private page, shared with Fred alone.
        const samRoot = (await service.roots(stranger.id))[0]!.id;
        const page = await service.create(stranger.id, {
            type: "document",
            parentId: samRoot,
            title: "Sam's page",
            icon: null,
            config: null,
            linkTo: null
        });
        await app.server.contentWriter.apply(
            page.id,
            "The figure Sam wrote down and shared with Fred only.",
            "replace"
        );
        expect(await share(stranger.token, page.id, friend.id, "view")).toBe(204);

        // Olive shares a folder with Fred at edit, and Fred leaves a link to Sam's page in it.
        const oliveRoot = (await service.roots(owner.id))[0]!.id;
        const folder = await directory(owner.id, oliveRoot, "Olive and Fred");
        expect(await share(owner.token, folder.id, friend.id, "edit")).toBe(204);
        const link = await service.create(friend.id, {
            type: "link",
            parentId: folder.id,
            title: "",
            icon: null,
            config: null,
            linkTo: page.id
        });

        const text = (token: string, id: string) =>
            app.server.inject({ method: "GET", url: `/api/containers/${id}/text`, headers: auth(token) });

        // Fred may read the page, so for Fred the link is the page.
        expect((await text(friend.token, link.id)).json()).toMatchObject({ source: "document" });
        expect((await text(friend.token, link.id)).json().text).toContain("figure Sam wrote");

        // Olive was never granted it. The link is hers to see; what it points at is not.
        expect((await text(owner.token, page.id)).statusCode).toBe(404);
        const olive = await text(owner.token, link.id);
        expect(olive.statusCode).toBe(200);
        expect(olive.json()).toMatchObject({ source: "title" });
        expect(olive.json().text).not.toContain("figure Sam wrote");

        // And when Sam takes the share back, the link stops answering for Fred too.
        await app.server.inject({
            method: "PUT",
            url: `/api/containers/${page.id}/acl`,
            headers: auth(stranger.token),
            payload: { grants: [] }
        });
        const afterwards = await text(friend.token, link.id);
        expect(afterwards.json()).toMatchObject({ source: "title" });
        expect(afterwards.json().text).not.toContain("figure Sam wrote");
    });
});

describe("an account's configuration is its owner's (ADR 0117)", () => {
    /** A wiki site: a type with a `url` beside a `password`, which is the shape the rule is about. */
    async function wiki(): Promise<string> {
        const oliveRoot = (await service.roots(owner.id))[0]!.id;
        const response = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: {
                type: "mediawiki-site",
                parentId: oliveRoot,
                title: "Olive's wiki",
                icon: null,
                linkTo: null,
                config: {
                    url: "https://wiki.example.test/api.php",
                    auth: "password",
                    username: "olive",
                    password: "olive-wiki-password",
                    token: "",
                    namespace: "",
                    pages: 50,
                    categories: ""
                }
            }
        });
        expect(response.statusCode).toBe(201);
        return response.json().id as string;
    }

    it("names every type the rule reaches", async () => {
        // Written down so that a plugin gaining a credential gains the rule with it, visibly: if this
        // list changes, the ADR's reach changed and somebody should know.
        const types = await app.server.containerTypes.ready();
        const credentialed = [...types.values()]
            .filter((type) => type.secrets.length > 0)
            .map((type) => type.type)
            .sort();
        expect(credentialed).toEqual(["mail-account", "mediawiki-site", "rocketchat-server"]);
    });

    it("refuses an edit grantee the configuration and the credentials, and leaves them the title", async () => {
        const id = await wiki();
        expect(await share(owner.token, id, friend.id, "edit")).toBe(204);

        // Pointing the account at another server, with the owner's password still attached to it.
        const repoint = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${id}`,
            headers: auth(friend.token),
            payload: {
                config: {
                    url: "https://elsewhere.example.test/api.php",
                    auth: "password",
                    username: "olive",
                    namespace: "",
                    pages: 50,
                    categories: ""
                }
            }
        });
        expect(repoint.statusCode).toBe(403);

        // Replacing the credential on its own.
        const rotate = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${id}/secrets`,
            headers: auth(friend.token),
            payload: { secrets: { password: "freds-password" } }
        });
        expect(rotate.statusCode).toBe(403);

        // Everything that is content rather than configuration is still what `edit` says it is.
        const rename = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${id}`,
            headers: auth(friend.token),
            payload: { title: "Our wiki" }
        });
        expect(rename.statusCode).toBe(200);

        // The owner is untouched by the rule — and the fields they did not retype are still there.
        const owned = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${id}`,
            headers: auth(owner.token),
            payload: {
                config: {
                    url: "https://wiki.example.test/w/api.php",
                    auth: "password",
                    username: "olive",
                    namespace: "",
                    pages: 50,
                    categories: ""
                }
            }
        });
        expect(owned.statusCode).toBe(200);
        expect(owned.json().config.url).toBe("https://wiki.example.test/w/api.php");
        const names = await app.server.inject({
            method: "GET",
            url: `/api/containers/${id}/secrets/status`,
            headers: auth(owner.token)
        });
        expect(names.json().names).toEqual(["password"]);
    });

    it("leaves the plugin's own service the door, which is what the credential was given to", async () => {
        const id = await wiki();
        // The mirror writes `lastCheckedAt` back through `update`, as the mediawiki service does.
        const service_ = {
            service: { pluginId: "dev.note.mediawiki", containerTypes: ["mediawiki-site"], events: [] }
        };
        const before = (await service.get(owner.id, id)).config ?? {};
        const written = await service.update(service_, id, {
            config: { ...before, lastCheckedAt: "2026-09-05T00:00:00Z" }
        });
        expect(written.config?.lastCheckedAt).toBe("2026-09-05T00:00:00Z");
    });

    it("leaves a type with no credential to edit, which is what editing content costs", async () => {
        const oliveRoot = (await service.roots(owner.id))[0]!.id;
        const folder = await directory(owner.id, oliveRoot, "Configured by Fred");
        expect(await share(owner.token, folder.id, friend.id, "edit")).toBe(204);
        const response = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${folder.id}`,
            headers: auth(friend.token),
            payload: { config: { anything: true } }
        });
        expect(response.statusCode).toBe(200);
    });
});

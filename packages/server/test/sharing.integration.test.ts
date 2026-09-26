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
 * Sharing (ADR 0112), end to end against a real Postgres.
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
        // A level that is not in the ladder at all, which is the other way to get this wrong.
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

    /**
     * A mirrored wiki shared whole, which is the shape somebody actually shares one in.
     *
     * It is here because the arrangement is unusual enough to be worth a test of its own: a file on a
     * wiki is **not** under the page that shows it. It lives in the `File:` namespace with a page of
     * its own and any number of articles embed the same upload, so the mirror keeps one container per
     * file under the *site's* `Media` and pages embed it by id (ADR 0023). Every other mirror in the
     * product puts its files under the thing that shows them — a mail attachment, a chat upload, a
     * paper's PDF — so this is the one place where "can the reader see the picture" is not answered
     * by the same grant that let them see the text.
     *
     * Shared at the **site**, it is: one grant at the top of the wiki covers the pages, the `Media`
     * drawer and every file in it. Two halves worth pinning down, because both would break silently
     * and look like a wiki whose pictures do not load:
     *
     * - the drawer and the files are reached through the site rather than through the page, so this
     *   is inheritance doing its job across a *sibling* subtree of whatever is being read;
     * - and they are usually created **after** the share. `Media` is made lazily, the first time
     *   anything asks for a file, which on a wiki shared before anybody opened a page with a picture
     *   in it is well after the grant was written. Inheritance is resolved when the row is read, so a
     *   container that did not exist at share time is covered; a change that materialised grants
     *   instead would pass every other test in this file and fail this one.
     *
     * A share on a single **page** does not reach any of it, and that is the model working as
     * designed rather than a gap this test is asserting around: the pictures are the wiki's, not the
     * page's, so what carries them is a share of the wiki.
     */
    it("carries a wiki's files, which live beside its pages rather than inside them", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const site = await service.create(owner.id, {
            type: "mediawiki-site",
            parentId: root.id,
            title: "Olive's wiki",
            icon: null,
            config: { url: "https://wiki.example.test/api.php" },
            linkTo: null
        });
        const page = await service.create(owner.id, {
            type: "mediawiki-page",
            parentId: site.id,
            title: "Export pipeline",
            icon: null,
            config: { pageId: 1, revisionId: 7, latestRevisionId: 7, wikiTitle: "Export pipeline" },
            linkTo: null
        });

        expect(await share(owner.token, site.id, friend.id, "view")).toBe(204);

        // What the mediawiki service does the first time anybody opens a page with a picture in it —
        // after the share, as the service principal, into the owner's tree.
        const media = await service.create(owner.id, {
            type: "mediawiki-media",
            parentId: site.id,
            title: "Media",
            icon: null,
            config: null,
            linkTo: null
        });
        const file = await service.create(owner.id, {
            type: "file",
            parentId: media.id,
            title: "Diagram.png",
            icon: null,
            config: { filename: "Diagram.png", contentType: "image/png" },
            linkTo: null
        });

        for (const id of [site.id, page.id, media.id, file.id]) {
            const read = await app.server.inject({
                method: "GET",
                url: `/api/containers/${id}`,
                headers: auth(friend.token)
            });
            expect(read.statusCode).toBe(200);
        }
        // The row the file viewer reads before it will fetch a byte, which is the door the picture
        // actually arrives through.
        const blobs = await app.server.inject({
            method: "GET",
            url: `/api/containers/${file.id}/blobs`,
            headers: auth(friend.token)
        });
        expect(blobs.statusCode).toBe(200);
        expect(await acl.resolve(stranger.id, file.id)).toBeUndefined();

        await acl.replaceGrants(site.id, owner.id, []);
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
 * The two doors a grant could still walk through after the rule that only the owner shares, both now closed (ADR 0112). Both were found
 * by a security audit on 2026-09-05 and both have the shape ADR 0112 describes: a credential meant as
 * access carrying the owner's authority.
 */
describe("a link is read with the reader's eyes (ADR 0112)", () => {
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

describe("an account's configuration is its owner's (ADR 0112)", () => {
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

/**
 * `resolveMany`, which is `resolve` for a whole page at once (ADR 0103).
 *
 * It is the ACL's hottest read — every row the change feed and the container push carry has this
 * reader's own `permission` on it, so a page of a thousand rows is a thousand permission walks unless
 * they are done together — and since it stopped being a recursive CTE it is a **loop in this process**
 * rather than one statement. That is what these are for: the query could be trusted to agree with
 * `resolve` because it was the same recursion; a loop that climbs a level at a time, dedupes the
 * ancestors and stops early has to be *shown* to agree with it.
 */
describe("one walk for a whole page (ADR 0103)", () => {
    /** top → middle → bottom → leaf, all made by the owner, so ownership is a constant here. */
    async function chain(): Promise<{ top: string; middle: string; bottom: string; leaf: string }> {
        const root = await service.ensureUserRoot(owner.id);
        const top = (await directory(owner.id, root.id, "top")).id;
        const middle = (await directory(owner.id, top, "middle")).id;
        const bottom = (await directory(owner.id, middle, "bottom")).id;
        const leaf = (await directory(owner.id, bottom, "leaf")).id;
        return { top, middle, bottom, leaf };
    }

    it("gives each container the strongest grant anywhere above it, not the one that let the reader in", async () => {
        const { top, middle, bottom, leaf } = await chain();
        expect(await share(owner.token, top, friend.id, "view")).toBe(204);
        expect(await share(owner.token, bottom, friend.id, "edit")).toBe(204);

        const levels = await acl.resolveMany(friend.id, [top, middle, bottom, leaf]);
        expect(levels.get(top)).toBe("view");
        // Nothing of its own, so it inherits the only grant above it.
        expect(levels.get(middle)).toBe("view");
        expect(levels.get(bottom)).toBe("edit");
        // The deeper grant wins on the way down as well: `leaf` has none of its own and the
        // strongest thing on its chain is `bottom`'s.
        expect(levels.get(leaf)).toBe("edit");
    });

    it("stops climbing at admin, and the chain above it changes nothing", async () => {
        /*
         * The early stop is the one shortcut in the walk that could lose an answer: an origin that
         * reaches `admin` is not read past. It is safe because `admin` is the top of the ladder and
         * nothing above can add to it — this is what says so.
         *
         * The grant is written straight into the table because {@link setAclRequestSchema} refuses to
         * record one: `admin` is what the platform computes for an *owner*, so a share may not confer
         * it (ADR 0112). The column's enum still has the value and the dialog still displays it, which
         * means the resolver still has to answer for a row like this — and a resolver that skips the
         * rest of a chain on seeing one had better be right about it.
         */
        const { top, middle, leaf } = await chain();
        expect(await share(owner.token, top, friend.id, "view")).toBe(204);
        // And one of its own on the leaf, weaker than what is above it. This is what makes the test
        // sharp: a walk that stopped one rung too early would find this and answer `edit`, which is
        // a real permission for a real container and looks like nothing at all going wrong.
        expect(await share(owner.token, leaf, friend.id, "edit")).toBe(204);
        await db
            .insert(aclGrants)
            .values({ id: uuidv7(), containerId: middle, subjectType: "user", subjectId: friend.id, level: "admin" });

        const levels = await acl.resolveMany(friend.id, [top, middle, leaf]);
        expect(levels.get(top)).toBe("view");
        expect(levels.get(middle)).toBe("admin");
        expect(levels.get(leaf)).toBe("admin");
    });

    it("answers admin for anything the reader owns, however deep, with no grant anywhere", async () => {
        const { top, leaf } = await chain();
        const levels = await acl.resolveMany(owner.id, [top, leaf]);
        expect(levels.get(top)).toBe("admin");
        expect(levels.get(leaf)).toBe("admin");
    });

    it("leaves out what the reader cannot read, and an id that names nothing at all", async () => {
        const { top, leaf } = await chain();
        const missing = uuidv7();

        const levels = await acl.resolveMany(stranger.id, [top, leaf, missing]);
        expect(levels.size).toBe(0);
        // Absent rather than refused, which is the same distinction `filterReadable` draws: a reader
        // must not be able to tell "you may not" from "there is no such thing".
        expect(await acl.filterReadable(stranger.id, [top, leaf, missing])).toEqual(new Set());
    });

    it("agrees with resolve(), one id at a time, for every reader", async () => {
        /*
         * The invariant the loop replaced a query to keep. `resolveMany` is allowed to be faster than
         * `resolve` and is not allowed to be different from it — the guard is `resolve`, so anything
         * this says that the guard would not is a permission the platform never granted.
         */
        const { top, middle, bottom, leaf } = await chain();
        expect(await share(owner.token, middle, friend.id, "view")).toBe(204);
        expect(await share(owner.token, leaf, friend.id, "edit")).toBe(204);

        const ids = [top, middle, bottom, leaf];
        for (const reader of [owner, friend, stranger]) {
            const many = await acl.resolveMany(reader.id, ids);
            const one = new Map(
                (await Promise.all(ids.map(async (id) => [id, await acl.resolve(reader.id, id)] as const))).filter(
                    (entry): entry is readonly [string, "view" | "comment" | "edit" | "admin"] => entry[1] !== undefined
                )
            );
            expect(Object.fromEntries(many)).toEqual(Object.fromEntries(one));
            expect([...(await acl.filterReadable(reader.id, ids))].sort()).toEqual([...one.keys()].sort());
        }
    });

    it("climbs a shared ancestor once however many candidates are riding on it", async () => {
        /*
         * The fan-in, which is the saving a per-chain walk cannot have: a dozen ids in one folder are
         * one key from their first step upwards, and the recursive CTE this replaced climbed that
         * folder once per candidate.
         *
         * Counted as **queries** rather than as milliseconds. A timing would measure this machine;
         * what is claimed is that the walk is bounded by the tree's depth and not by the size of the
         * page, and one number against the other is the only way to say that. The count is taken
         * through a database of this test's own rather than by spying on the shared one — the writes
         * above set off indexing work that runs in this process, and its statements would otherwise
         * arrive in the middle of the measurement.
         */
        const { top, bottom } = await chain();
        // Granted at the very top, so every candidate has to climb the whole chain to find it — the
        // case the early stop cannot shorten, and therefore the honest one to count.
        expect(await share(owner.token, top, friend.id, "view")).toBe(204);
        const siblings = await Promise.all(
            Array.from({ length: 12 }, (_, index) => directory(owner.id, bottom, `sibling ${index}`))
        );
        const ids = siblings.map((sibling) => sibling.id);

        let queries = 0;
        const counted = new AclService({
            execute: (query: Parameters<Database["execute"]>[0]) => {
                queries += 1;
                return db.execute(query);
            }
        } as unknown as Database);

        const one = await counted.resolveMany(friend.id, ids.slice(0, 1));
        const forOne = queries;
        queries = 0;
        const twelve = await counted.resolveMany(friend.id, ids);

        // Five levels from a sibling to the root, so five queries — and the twelfth candidate adds
        // none of them, because it met the other eleven at their first step.
        expect(queries).toBe(forOne);
        expect(queries).toBeLessThanOrEqual(6);
        // And the answers are the same ones, which is what stops this measuring a walk that stopped
        // early for the wrong reason.
        expect(twelve.size).toBe(ids.length);
        expect(twelve.get(ids[0]!)).toBe(one.get(ids[0]!));
    });
});

describe("a grant change is on the clock (ADR 0103)", () => {
    const rev = async (containerId: string): Promise<bigint> => {
        const [row] = await db.execute<{ rev: string }>(sql`select rev from container where id = ${containerId}`);
        return BigInt(row!.rev);
    };

    it("moves the shared container when its grants change, and only then, and not what is beneath it", async () => {
        /*
         * `permission` is on every row and a grant is not a row, so a share given or narrowed moved
         * nothing a copy catching up from a watermark could hear: it kept the level it last had and
         * answered offline with it. The granted container is re-sent; the copy reads beneath it again.
         */
        const home = await service.ensureUserRoot(owner.id);
        const folder = await directory(owner.id, home.id, `Clock ${prefix}`);
        const inside = await directory(owner.id, folder.id, `Clock inside ${prefix}`);

        const beforeShare = await rev(folder.id);
        const insideBefore = await rev(inside.id);
        expect(await share(owner.token, folder.id, friend.id, "view")).toBe(204);
        const afterShare = await rev(folder.id);
        expect(afterShare).toBeGreaterThan(beforeShare);
        // One row. Touching the subtree would mark every page in a shared folder as modified.
        expect(await rev(inside.id)).toBe(insideBefore);

        // The same dialog saved again changes nobody's level, and must not move anything.
        expect(await share(owner.token, folder.id, friend.id, "view")).toBe(204);
        expect(await rev(folder.id)).toBe(afterShare);

        expect(await share(owner.token, folder.id, friend.id, "edit")).toBe(204);
        const afterWiden = await rev(folder.id);
        expect(afterWiden).toBeGreaterThan(afterShare);

        const left = await app.server.inject({
            method: "DELETE",
            url: `/api/containers/${folder.id}/acl/me`,
            headers: auth(friend.token)
        });
        expect(left.statusCode).toBe(200);
        expect(await rev(folder.id)).toBeGreaterThan(afterWiden);
    });
});
